import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../../db/types.js';
import type { AgentContext } from '../../types/domain.js';
import { renderRichMessage, richBlocksSchema, type VerifiedMention } from '../../telegram/richMessage.js';
import type { TelegramGateway, TelegramMembershipGateway, TelegramReplyOptions, TelegramRichGateway } from '../../telegram/TelegramAdapter.js';
import { messageTextSchema, renderMessageText } from '../../telegram/messageText.js';
import { StaleAgentTask } from '../../application/StaleAgentTask.js';
import { ChatMentionError, checkChatMember } from '../../application/chats/chatMembers.js';
import { defineTool } from './Tool.js';
import { AccessDeniedError, type AccessPolicy } from '../../application/access/BotAccess.js';

const mentionFields = {
  mentionText: z.string().min(1).max(255).nullable(),
  mentionTelegramUserId: z.number().int().positive().safe().nullable(),
};

export const sendMessageInputSchema = z.object({ text: messageTextSchema, ...mentionFields });
const sendRichMessageInputSchema = z.strictObject({ blocks: richBlocksSchema, ...mentionFields });

export function createSendMessageTool(database: Kysely<Database>, telegram: TelegramGateway & TelegramMembershipGateway, access?: AccessPolicy) {
  return defineMessageTool(database, telegram, access, {
    name: 'send_message',
    description: 'Отправляет готовый текст до 4096 символов. text — строка или массив строк и фрагментов {style, text}. Они склеиваются без разделителей. Пробелы и переносы добавляй сама. Цитатам отводи полные строки. Для упоминания по просьбе в группе сначала search_chat_members, затем передай его mentionTelegramUserId и mentionText — единственный точный фрагмент итогового текста. Username не нужен. Для фонового напоминания получатель задан сервером, mentionTelegramUserId=null, mentionText — обращение к нему. Без упоминания оба поля null. Кнопки Да/Нет добавляются только при completion_check. Это terminal tool. Сначала выполни все действия, в readiness_response сначала record_readiness, при Нет попроси новый срок через Reply.',
    input: sendMessageInputSchema,
    prepare: (context, input, mention) => {
      const { text, entities } = renderMessageText(input.text);
      if (mention) {
        const span = mention.text;
        const offset = text.indexOf(span);
        const end = offset + span.length;
        for (const entity of entities) {
          const entityEnd = entity.offset + entity.length;
          if (entityEnd <= offset || entity.offset >= end) continue;
          const nested = (entity.offset <= offset && entityEnd >= end) || (offset <= entity.offset && end >= entityEnd);
          if (!nested || ['code', 'pre', 'blockquote', 'expandable_blockquote'].includes(entity.type)) {
            throw new ChatMentionError('Передай кликабельное имя целиком в обычной строке вне кода и цитат.');
          }
        }
        entities.push({ type: 'text_mention', offset, length: span.length, user: mention.user });
        entities.sort((a, b) => a.offset - b.offset || b.length - a.length);
      }
      return { text, send: (options) => telegram.sendText(context.telegramChatId, text,
        entities.length ? { ...options, entities } : options) };
    },
  });
}

export function createSendRichMessageTool(database: Kysely<Database>, telegram: TelegramRichGateway & TelegramMembershipGateway, access?: AccessPolicy) {
  return defineMessageTool(database, telegram, access, {
    name: 'send_rich_message',
    description: 'Отправляет одно структурированное сообщение Telegram и завершает запуск. Используй blocks для заголовков, списков, таблиц и раскрываемых деталей. Текст — строка или массив строк и фрагментов со style. date_time.at — местное время чата YYYY-MM-DDTHH:mm. Упоминания и кнопки работают как в send_message. Имя помести в обычный видимый текст абзаца, заголовка или списка.',
    input: sendRichMessageInputSchema,
    prepare: (context, input, mention) => {
      const { message, text } = renderRichMessage(input.blocks, context.timezone, mention);
      return { text, send: (options) => telegram.sendRichMessage(context.telegramChatId, message, options) };
    },
  });
}

type MentionInput = Pick<z.infer<typeof sendMessageInputSchema>, 'mentionText' | 'mentionTelegramUserId'>;

// Both transports must pass the same recipient, readiness, lease and access checks before a terminal send.
function defineMessageTool<Input extends MentionInput>(
  database: Kysely<Database>, telegram: TelegramMembershipGateway, access: AccessPolicy | undefined,
  tool: {
    name: string;
    description: string;
    input: z.ZodType<Input>;
    prepare: (context: AgentContext, input: Input, mention?: VerifiedMention) => {
      text: string; send: (options: TelegramReplyOptions) => Promise<number>;
    };
  },
) {
  return defineTool({
    name: tool.name, description: tool.description, input: tool.input,
    output: z.object({ success: z.literal(true), transcript: z.string() }),
    terminal: true,
    execute: async (context, input) => {
      await context.beforeStep?.();
      const options: TelegramReplyOptions = {};
      let recipient = context.mentionRecipient;
      if (input.mentionTelegramUserId !== null) {
        if (context.chatType !== 'group') throw new ChatMentionError('Упоминание участника доступно только в группе. Для обычного ответа передай оба поля упоминания null.');
        if (recipient && recipient.id !== input.mentionTelegramUserId) {
          throw new ChatMentionError('Получатель фонового напоминания уже задан. Используй mentionTelegramUserId=null и обращение к mention_recipient.');
        }
        if (!recipient) {
          const candidate = context.resolvedChatMembers?.find((member) => member.telegramUserId === input.mentionTelegramUserId);
          if (!candidate) throw new ChatMentionError('Сначала найди этого участника через search_chat_members в текущем запуске. Не угадывай Telegram ID.');
          const checked = await checkChatMember(telegram, context.telegramChatId, candidate.telegramUserId);
          if (!checked.success) throw new ChatMentionError(checked.reason === 'MEMBERSHIP_UNVERIFIED'
            ? 'Telegram не позволил проверить участника. Упоминание не отправлено; сообщи об этом без тега.'
            : 'Этот человек больше не является допустимым участником чата. Упоминание не отправлено; сообщи об этом без тега.');
          recipient = { id: checked.member.telegramUserId, firstName: checked.member.firstName };
        }
      }
      if (recipient && !input.mentionText) throw new ChatMentionError('Укажи обращение в mentionText.');
      if (!recipient && input.mentionText !== null) {
        throw new ChatMentionError('Для упоминания найди участника через search_chat_members и передай mentionTelegramUserId; без упоминания оба поля должны быть null.');
      }
      const mention = recipient && input.mentionText ? { text: input.mentionText,
        user: { id: recipient.id, is_bot: false, first_name: recipient.firstName } } : undefined;
      const { text, send } = tool.prepare(context, input, mention);
      if (mention && (text.indexOf(mention.text) < 0 || text.indexOf(mention.text) !== text.lastIndexOf(mention.text))) {
        throw new ChatMentionError('mentionText должен точно совпадать с единственным фрагментом text, который станет упоминанием.');
      }
      const trigger = context.trigger;
      if (trigger?.kind === 'notification') {
        if (trigger.notificationKind === 'completion_check') {
          options.reply_markup = { inline_keyboard: [[
            { text: 'Да', callback_data: `ready:${trigger.notificationId}:${trigger.deadlineVersion}:1` },
            { text: 'Нет', callback_data: `ready:${trigger.notificationId}:${trigger.deadlineVersion}:0` },
          ]] };
        } else if (trigger.notificationKind === 'readiness_response') {
          const response = await database.selectFrom('notifications').select('action_applied')
            .where('id', '=', trigger.notificationId).executeTakeFirst();
          if (!response?.action_applied) throw new Error('Call record_readiness before replying');
        }
      }
      await context.beforeSend?.();
      await context.beforeStep?.();
      if (access && (!await access.isAllowed(context.telegramUserId)
        || (recipient && !await access.isAllowed(recipient.id)))) throw new AccessDeniedError();
      const messageId = await send(options);
      context.outgoingMessageId = messageId;
      context.outgoingMessageSentAtMs = Date.now();
      if (trigger?.kind === 'notification' || trigger?.kind === 'agent_task') {
        const updated = await database.updateTable('notifications').set({ telegram_message_id: messageId })
          .where('id', '=', trigger.notificationId).where('status', '=', 'pending').executeTakeFirstOrThrow();
        if (Number(updated.numUpdatedRows) !== 1) throw new StaleAgentTask();
      }
      return { success: true as const, transcript: text };
    },
    transcript: (_input, output) => output.transcript,
  });
}
