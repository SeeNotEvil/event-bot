import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../../db/types.js';
import type { TelegramGateway, TelegramMembershipGateway, TelegramTextOptions } from '../../telegram/TelegramAdapter.js';
import { messageTextSchema, renderMessageText } from '../../telegram/messageText.js';
import { StaleAgentTask } from '../../application/StaleAgentTask.js';
import { ChatMentionError, checkChatMember } from '../../application/chats/chatMembers.js';
import { defineTool } from './Tool.js';
import { AccessDeniedError, type AccessPolicy } from '../../application/access/BotAccess.js';

export const sendMessageInputSchema = z.object({
  text: messageTextSchema,
  mentionText: z.string().min(1).max(255).nullable(),
  mentionTelegramUserId: z.number().int().positive().safe().nullable(),
});

export function createSendMessageTool(database: Kysely<Database>, telegram: TelegramGateway & TelegramMembershipGateway, access?: AccessPolicy) {
  return defineTool({
    name: 'send_message',
    description: 'Отправляет готовый текст до 4096 символов. text — строка или массив строк и фрагментов {style, text}. Они склеиваются без разделителей. Пробелы и переносы добавляй сама. Цитатам отводи полные строки. Для упоминания по просьбе в группе сначала search_chat_members, затем передай его mentionTelegramUserId и mentionText — единственный точный фрагмент итогового текста. Username не нужен. Для фонового напоминания получатель задан сервером, mentionTelegramUserId=null, mentionText — обращение к нему. Без упоминания оба поля null. Кнопки Да/Нет добавляются только при completion_check. Это terminal tool. Сначала выполни все действия, в readiness_response сначала record_readiness, при Нет попроси новый срок через Reply.',
    input: sendMessageInputSchema,
    output: z.object({ success: z.literal(true), transcript: z.string() }),
    terminal: true,
    execute: async (context, input) => {
      await context.beforeStep?.();
      const options: TelegramTextOptions = {};
      const { text, entities } = renderMessageText(input.text);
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
      if (recipient) {
        const span = input.mentionText;
        const offset = span === null ? -1 : text.indexOf(span);
        if (span === null || offset < 0 || text.lastIndexOf(span) !== offset) {
          throw new ChatMentionError('mentionText должен точно совпадать с единственным фрагментом text, который станет упоминанием.');
        }
        const end = offset + span.length;
        for (const entity of entities) {
          const entityEnd = entity.offset + entity.length;
          if (entityEnd <= offset || entity.offset >= end) continue;
          const nested = (entity.offset <= offset && entityEnd >= end) || (offset <= entity.offset && end >= entityEnd);
          if (!nested || ['code', 'pre', 'blockquote', 'expandable_blockquote'].includes(entity.type)) {
            throw new ChatMentionError('Передай кликабельное имя целиком в обычной строке вне кода и цитат.');
          }
        }
        entities.push({ type: 'text_mention', offset, length: span.length,
          user: { id: recipient.id, is_bot: false, first_name: recipient.firstName } });
        entities.sort((a, b) => a.offset - b.offset || b.length - a.length);
      } else if (input.mentionText !== null) {
        throw new ChatMentionError('Для упоминания найди участника через search_chat_members и передай mentionTelegramUserId; без упоминания оба поля должны быть null.');
      }
      if (entities.length) options.entities = entities;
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
      const messageId = await telegram.sendText(context.telegramChatId, text, options);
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
