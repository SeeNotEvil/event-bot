import type { Bot, Context } from 'grammy';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import type { Database } from '../db/types.js';
import type { EnsureChatInput } from '../application/chats/ensureChat.js';
import type { EnsureUserInput } from '../application/users/ensureUser.js';
import { enqueueReadinessAnswer } from '../application/notifications/readiness.js';
import type { BotBrain } from '../agent/BotBrain.js';
import { ModelRequestError } from '../agent/modelRequest.js';
import type { Chat, User } from '../types/domain.js';
import { extractGroupRequest } from './groupMessage.js';
import { describeReply } from './replyFormatting.js';
import { KeyedSerialQueue } from './KeyedSerialQueue.js';
import type { TelegramGateway } from './TelegramAdapter.js';
import { AccessDeniedError, type BotAccess } from '../application/access/BotAccess.js';

export type EnsureUserAction = (input: EnsureUserInput) => Promise<User>;
export type EnsureChatAction = (input: EnsureChatInput) => Promise<Chat>;
export type TelegramBotDependencies = {
  database: Kysely<Database>; brain: BotBrain; ensureUser: EnsureUserAction; ensureChat: EnsureChatAction;
  telegram: TelegramGateway; defaultTimezone: string; logger: Logger; queue?: KeyedSerialQueue;
  access: Pick<BotAccess, 'isAllowed' | 'isOwner' | 'requireAllowed'>;
};

function startTyping(context: Context, access: TelegramBotDependencies['access']) {
  const controller = new AbortController();
  const { signal } = controller;
  // Let fast replies finish without a Telegram request. Typing expires after five seconds.
  let timer = setTimeout(() => void refresh(), 800).unref();
  async function refresh() {
    try {
      if (!context.from || !await access.isAllowed(context.from.id) || signal.aborted) return;
      // grammY declares its older AbortSignal polyfill but accepts the native signal at runtime.
      await context.replyWithChatAction('typing', {}, signal as Parameters<Context['replyWithChatAction']>[2]);
      if (!signal.aborted) timer = setTimeout(() => void refresh(), 4_000).unref();
    } catch {
      // Cancellation, rate limits and chat action failures must never interrupt the answer.
    }
  }
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}

function failureNotice(error: unknown) {
  const reason = error instanceof ModelRequestError ? error.metrics.reason : undefined;
  const message = reason === 'timeout' ? 'Не успела ответить вовремя.'
    : reason === 'rate_limit' ? 'Сейчас слишком много запросов.' : 'Не смогла подготовить ответ.';
  // A later model step can fail after tools have already committed changes.
  return error instanceof ModelRequestError && error.step === 1
    ? message + ' Попробуй ещё раз чуть позже.'
    : message + ' Часть действий могла выполниться. Перед повтором проверь результат.';
}

export function registerTelegramHandlers(bot: Bot, dependencies: TelegramBotDependencies): void {
  const queue = dependencies.queue ?? new KeyedSerialQueue();
  bot.use(async (context, next) => {
    if (!context.from || context.from.is_bot || context.message?.sender_chat) return;
    if (!await dependencies.access.isAllowed(context.from.id)) {
      // Acknowledge the button without a notification or any application side effects.
      if (context.callbackQuery) await context.answerCallbackQuery();
      return;
    }
    await next();
  });
  async function identify(context: Context) {
    if (!context.from || !context.chat) throw new Error('Telegram update has no user/chat');
    const isPrivate = context.chat.type === 'private';
    const user = await dependencies.ensureUser({
      telegramUserId: context.from.id, telegramChatId: isPrivate ? context.chat.id : null,
      telegramUsername: context.from.username ?? null, firstName: context.from.first_name,
      lastName: context.from.last_name ?? null, defaultTimezone: dependencies.defaultTimezone,
    });
    const chat = await dependencies.ensureChat(isPrivate
      ? { type: 'personal', userId: user.id, timezone: user.timezone }
      : { type: 'group', telegramChatId: context.chat.id, title: context.chat.title, timezone: dependencies.defaultTimezone });
    return { user, chat };
  }

  bot.on('message', async (context) => {
    if (!context.from || context.from.is_bot) return;
    const chatId = context.chat.id;
    const isPrivate = context.chat.type === 'private';
    const text = context.message.text ?? context.message.caption;
    if (!text && !isPrivate) return;
    const request = isPrivate || !text ? text : extractGroupRequest({ text,
      entities: context.message.entities ?? context.message.caption_entities ?? [],
      replyToBot: context.message.reply_to_message?.from?.id === context.me.id,
      botUsername: context.me.username,
    });
    const addressed = isPrivate || request !== null;
    await queue.run(`chat:${chatId}`, async () => {
      let stopTyping: (() => void) | undefined;
      try {
        await dependencies.access.requireAllowed(context.from.id);
        const { user, chat } = await identify(context);
        const reply = context.message.reply_to_message;
        const replyAllowed = Boolean(reply && !reply.sender_chat && reply.from
          && (reply.from.id === context.me.id || (!reply.from.is_bot && await dependencies.access.isAllowed(reply.from.id))));
        const metadata = { messageId: context.message.message_id,
          replyToMessageId: replyAllowed ? reply?.message_id : undefined };
        if (text && !await dependencies.brain.rememberMessage(text, user, chat, metadata)) return;
        if (addressed) stopTyping = startTyping(context, dependencies.access);
        if (!text) {
          await dependencies.brain.handleMessage(JSON.stringify({ received: 'non_text_message' }), user, chat,
            chatId, context.chat.type, { ...metadata, serviceReason: 'Only text input is currently supported. Explain this to the user.' });
          return;
        }
        const groupMessage = isPrivate ? undefined : {
          directlyAddressed: addressed,
        };
        const replyTo = reply && replyAllowed ? {
          messageId: reply.message_id,
          author: reply.from?.id === context.me.id ? 'Мэй Мэй'
            : reply.from ? [reply.from.first_name, reply.from.last_name].filter(Boolean).join(' ')
            : reply.sender_chat?.title ?? 'Участник',
          ...describeReply(reply, context.message.quote),
          sentAt: new Date(reply.date * 1000).toISOString(),
        } : null;
        const referencedUsers = [
          context.message.reply_to_message?.from,
          ...(context.message.entities ?? context.message.caption_entities ?? [])
            .flatMap((entity) => entity.type === 'text_mention' ? [entity.user] : []),
        ].filter((person) => person !== undefined).filter((person) => !person.is_bot);
        const allowedReferences = [];
        for (const person of referencedUsers) {
          if (await dependencies.access.isAllowed(person.id)) allowedReferences.push(person);
        }
        const recipientReferences = allowedReferences.map((person) => ({
          telegramUserId: person.id, firstName: person.first_name,
          lastName: person.last_name ?? null, username: person.username ?? null,
        }));
        await dependencies.brain.handleMessage(request ?? text, user, chat, chatId, context.chat.type,
          { ...metadata, stored: true, recipientReferences, groupMessage, replyTo,
            accessTargetTelegramUserId: dependencies.access.isOwner(context.from.id) && reply?.from
              && !reply.from.is_bot && !reply.sender_chat ? reply.from.id : null });
      } catch (error) {
        if (error instanceof AccessDeniedError) return;
        // AgentRuntime already logged the model failure without the original request or response body.
        if (!(error instanceof ModelRequestError)) {
          dependencies.logger.error({ errorType: error instanceof Error ? error.constructor.name : 'unknown',
            telegramChatId: chatId }, 'Telegram message processing failed');
        }
        if (!addressed) return;
        try {
          if (!await dependencies.access.isAllowed(context.from.id)) return;
          await context.reply(failureNotice(error), { reply_parameters: { message_id: context.message.message_id } });
        } catch (noticeError) {
          dependencies.logger.warn({ telegramChatId: chatId,
            errorType: noticeError instanceof Error ? noticeError.constructor.name : 'unknown' }, 'Telegram failure notice unavailable');
        }
      } finally {
        stopTyping?.();
      }
    });
  });

  bot.on('callback_query:data', async (context) => {
    await context.answerCallbackQuery();
    if (!context.chat || !context.callbackQuery.message || context.from.is_bot) return;
    const messageId = context.callbackQuery.message.message_id;
    const chatId = context.chat.id;
    const data = context.callbackQuery.data;
    await queue.run(`chat:${chatId}`, async () => {
      try {
        await dependencies.access.requireAllowed(context.from.id);
        const { chat } = await identify(context);
        const readiness = /^ready:(\d+):(\d+):([01])$/.exec(data);
        if (readiness) {
          const id = Number(readiness[1]);
          const version = Number(readiness[2]);
          if (!Number.isSafeInteger(id) || !Number.isSafeInteger(version)) return;
          const accepted = await enqueueReadinessAnswer(dependencies.database, chat.id, messageId, id, version, readiness[3] === '1');
          if (accepted) await dependencies.telegram.clearButtons(chatId, messageId);
          return;
        }
      } catch (error) {
        if (error instanceof AccessDeniedError) return;
        dependencies.logger.error({ error, telegramChatId: chatId }, 'Telegram callback processing failed');
      }
    });
  });

  bot.catch((error) => {
    dependencies.logger.error({ error: error.error, updateId: error.ctx.update.update_id }, 'Unhandled grammY error');
  });
}
