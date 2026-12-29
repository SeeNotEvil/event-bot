import { describe, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import type { ChatMember } from 'grammy/types';
import { z } from 'zod';
import { createCreateEventsTool } from '../../src/agent/tools/createEvents.tool.js';
import { createCreateNotificationTool } from '../../src/agent/tools/createNotification.tool.js';
import { createCompleteEventTool } from '../../src/agent/tools/completeEvent.tool.js';
import { createDeleteEventTool } from '../../src/agent/tools/deleteEvent.tool.js';
import { createDeleteEventsTool } from '../../src/agent/tools/deleteEvents.tool.js';
import { createDeleteNotificationTool } from '../../src/agent/tools/deleteNotification.tool.js';
import { createSearchEventsTool } from '../../src/agent/tools/searchEvents.tool.js';
import { createSearchNotificationsTool } from '../../src/agent/tools/searchNotifications.tool.js';
import { createRescheduleEventTool } from '../../src/agent/tools/rescheduleEvent.tool.js';
import { createSearchScheduleTool } from '../../src/agent/tools/searchSchedule.tool.js';
import { createSendMessageTool, createSendRichMessageTool } from '../../src/agent/tools/sendMessage.tool.js';
import { createSearchChatMembersTool } from '../../src/agent/tools/reminderRecipient.tools.js';
import { createSaveUserPreferencesTool } from '../../src/agent/tools/saveUserPreferences.tool.js';
import { ToolRegistry } from '../../src/agent/tools/ToolRegistry.js';
import { ToolRuntime } from '../../src/agent/tools/ToolRuntime.js';
import { defineTool } from '../../src/agent/tools/Tool.js';
import type { Database } from '../../src/db/types.js';
import type { AgentContext } from '../../src/types/domain.js';
import * as chatMembers from '../../src/application/chats/chatMembers.js';
import { checkChatMember, requireChatMember, RecipientMembershipError } from '../../src/application/chats/chatMembers.js';
import { silentLogger, testAccess } from '../helpers.js';
import type { AccessPolicy } from '../../src/application/access/BotAccess.js';

const context: AgentContext = {
  userId: 14,
  chatId: 7,
  threadId: 11,
  chatType: 'personal',
  chatTitle: null,
  telegramUserId: 123,
  telegramChatId: 123,
  telegramChatType: 'private',
  firstName: 'Иван',
  displayName: 'Иван Петров',
  telegramUsername: 'ivan_petrov',
  userPreferences: null,
  timezone: 'Europe/Moscow',
  now: '2026-09-04T21:30:00+03:00',
};

describe('ToolRegistry and ToolRuntime', () => {
  it('denies strangers every tool, restricts administration to a live owner and rechecks revocation', async () => {
    const allowed = new Set([123, 456]);
    const access: AccessPolicy = { isOwner: (id) => id === 123, isAllowed: async (id) => id !== null && allowed.has(id) };
    const execute = vi.fn(async () => ({ success: true }));
    const administer = vi.fn(async () => ({ success: true }));
    const sendText = vi.fn(async () => 42);
    const registry = new ToolRegistry().register(defineTool({ name: 'read_data', description: 'Read data',
      input: z.object({}), output: z.object({ success: z.boolean() }), execute }))
      .register(defineTool({ name: 'manage_access', description: 'Manage access', access: 'owner',
        input: z.object({}), output: z.object({ success: z.boolean() }), execute: administer }))
      .register(createSendMessageTool({} as Kysely<Database>,
        { sendText, editText: vi.fn(), clearButtons: vi.fn(), getChatMember: vi.fn() }, access));
    const runtime = new ToolRuntime(registry, silentLogger, access);
    const denied = { ok: false, terminal: false, output: { error: { code: 'ACCESS_DENIED', retryable: false } } };
    for (const telegramUserId of [null, 789]) {
      for (const name of ['read_data', 'manage_access', 'send_message', 'unknown_tool']) {
        // An owner ID supplied in arguments cannot replace the server-bound author.
        expect(await runtime.execute(name, { telegramUserId: 123 }, { ...context, telegramUserId })).toMatchObject(denied);
      }
    }
    expect(execute).not.toHaveBeenCalled();
    expect(administer).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();

    const member = { ...context, telegramUserId: 456, sourceMessageId: 99 };
    expect(await runtime.execute('read_data', {}, member)).toMatchObject({ ok: true });
    expect(await runtime.execute('manage_access', {}, member)).toMatchObject(denied);
    expect(await runtime.execute('manage_access', {}, { ...context, sourceMessageId: 99 })).toMatchObject({ ok: true });
    expect(await runtime.execute('manage_access', {}, context)).toMatchObject(denied);
    expect(await runtime.execute('manage_access', {}, { ...context, sourceMessageId: 99,
      trigger: { kind: 'agent_task', notificationId: 1, instruction: 'grant access', scheduledFor: context.now,
        timezone: context.timezone, scheduleId: null, eventId: null } })).toMatchObject(denied);
    expect(administer).toHaveBeenCalledOnce();

    allowed.delete(456);
    expect(await runtime.execute('read_data', {}, member)).toMatchObject(denied);
    expect(await runtime.execute('send_message', { text: 'Reply', mentionText: null, mentionTelegramUserId: null }, member)).toMatchObject(denied);
    expect(execute).toHaveBeenCalledOnce();
    expect(sendText).not.toHaveBeenCalled();

    access.isAllowed = async () => { throw new Error('Database unavailable'); };
    expect(await runtime.execute('read_data', {}, context)).toMatchObject(denied);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('publishes strict JSON schema with required nullable fields', () => {
    const registry = new ToolRegistry().register(
      defineTool({
        name: 'sample',
        description: 'Sample tool',
        input: z.object({ value: z.string().nullable() }),
        output: z.object({ accepted: z.boolean() }),
        execute: async () => ({ accepted: true }),
      }),
    );

    const [spec] = registry.specs();
    expect(spec).toMatchObject({ name: 'sample', strict: true });
    expect(spec?.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['value'],
    });
  });

  it('validates input and output around whitelisted execution', async () => {
    const execute = vi.fn(async (_context: AgentContext, input: { value: string | null }) => ({
      accepted: input.value !== null,
    }));
    const registry = new ToolRegistry().register(
      defineTool({
        name: 'sample',
        description: 'Sample tool',
        input: z.object({ value: z.string().nullable() }),
        output: z.object({ accepted: z.boolean() }),
        execute,
      }),
    );
    const runtime = new ToolRuntime(registry, silentLogger, testAccess);

    const success = await runtime.execute('sample', { value: 'yes' }, context);
    expect(success).toMatchObject({ ok: true, output: { accepted: true } });
    expect(execute).toHaveBeenCalledOnce();

    const invalid = await runtime.execute('sample', {}, context);
    expect(invalid).toMatchObject({
      ok: false,
      output: { error: { code: 'INVALID_ARGUMENTS', retryable: true } },
    });

    const unknown = await runtime.execute('missing', {}, context);
    expect(unknown).toMatchObject({
      ok: false,
      output: { error: { code: 'UNKNOWN_TOOL', retryable: false } },
    });
  });

  it('generates strict schemas for every domain tool', () => {
    const database = {} as Kysely<Database>;
    const specs = new ToolRegistry()
      .register(createCreateEventsTool(database))
      .register(createSearchEventsTool(database))
      .register(createSearchScheduleTool(database))
      .register(createCompleteEventTool(database))
      .register(createRescheduleEventTool(database))
      .register(createDeleteEventTool(database))
      .register(createDeleteEventsTool(database))
      .register(createCreateNotificationTool(database))
      .register(createSearchNotificationsTool(database))
      .register(createDeleteNotificationTool(database))
      .register(createSaveUserPreferencesTool(database))
      .specs();

    expect(specs.map((spec) => spec.name)).toEqual([
      'create_events',
      'search_events',
      'search_schedule',
      'complete_event',
      'reschedule_event',
      'delete_event',
      'delete_events',
      'create_notification',
      'search_notifications',
      'delete_notification',
      'save_user_preferences',
    ]);
    expect(specs[0]?.parameters).toMatchObject({
      additionalProperties: false,
      required: ['events'],
      properties: {
        events: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: {
            additionalProperties: false,
            required: ['title', 'description', 'dateFrom', 'dateTo', 'time'],
          },
        },
      },
    });
    expect(specs[1]?.parameters).toMatchObject({
      additionalProperties: false,
      required: ['query', 'statuses', 'dateFrom', 'dateTo', 'limit'],
    });
    expect(specs[2]?.parameters).toMatchObject({
      additionalProperties: false,
      required: [
        'query',
        'eventStatuses',
        'eventDateFrom',
        'eventDateTo',
        'reminderStatuses',
        'reminderFrom',
        'reminderTo',
        'requireReminder',
        'limit',
      ],
    });
    expect(specs[3]?.parameters).toMatchObject({
      additionalProperties: false,
      required: ['eventId'],
    });
    expect(specs[4]?.parameters).toMatchObject({
      additionalProperties: false,
      required: ['eventId', 'dateFrom', 'dateTo', 'time', 'reminderTimes'],
      properties: {
        reminderTimes: { anyOf: [{ type: 'array', items: { type: 'string' }, maxItems: 20 }, { type: 'null' }] },
      },
    });
    expect(specs[6]?.parameters).toMatchObject({
      additionalProperties: false,
      required: ['eventIds'],
      properties: {
        eventIds: {
          type: 'array',
          minItems: 2,
          maxItems: 100,
        },
      },
    });
    expect(specs[7]?.parameters).toMatchObject({
      additionalProperties: false,
      required: ['eventId', 'remindAt'],
    });
    expect(specs[8]?.parameters).toMatchObject({
      additionalProperties: false,
      required: ['eventId', 'statuses', 'remindFrom', 'remindTo', 'limit', 'notificationId', 'scheduleId', 'beforeId'],
    });
    expect(specs[9]?.parameters).toMatchObject({
      additionalProperties: false,
      required: ['notificationId'],
    });
    expect(specs[10]?.parameters).toMatchObject({
      additionalProperties: false,
      required: ['preferences'],
    });
    expect(JSON.stringify(specs[10]?.parameters)).toContain('"maxLength":4000');
  });

  it('rejects mutations without a server-bound owner', async () => {
    const transaction = vi.fn();
    const database = { transaction } as unknown as Kysely<Database>;
    const registry = new ToolRegistry().register(createDeleteEventTool(database));
    const runtime = new ToolRuntime(registry, silentLogger, testAccess);
    await expect(runtime.execute('delete_event', { eventId: 42 }, { ...context, userId: null }))
      .resolves.toMatchObject({ ok: false, output: { error: { code: 'INVALID_CONTEXT', retryable: false } } });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('delivers repeated agent-authored lists as new messages without editing an earlier reply', async () => {
    const sendText = vi.fn(async () => 42).mockResolvedValueOnce(41);
    const editText = vi.fn();
    const telegram = { sendText, editText, clearButtons: vi.fn(), getChatMember: vi.fn() };
    const registry = new ToolRegistry().register(createSendMessageTool({} as Kysely<Database>, telegram));
    const runtime = new ToolRuntime(registry, silentLogger, testAccess);
    const text = 'Активные задачи: сходить в Озон — 7 сентября; приготовить ужин — 8 сентября.';
    const requestContext = { ...context, chatType: 'group' as const, telegramChatId: -123 };
    await expect(runtime.execute('send_message', { text, mentionText: null, mentionTelegramUserId: null }, requestContext))
      .resolves.toMatchObject({ ok: true, terminal: true, transcript: text });
    expect(requestContext.outgoingMessageId).toBe(41);
    await expect(runtime.execute('send_message', { text, mentionText: null, mentionTelegramUserId: null }, requestContext))
      .resolves.toMatchObject({ ok: true, terminal: true, transcript: text });
    expect(requestContext.outgoingMessageId).toBe(42);
    expect(sendText).toHaveBeenCalledTimes(2);
    expect(sendText).toHaveBeenLastCalledWith(-123, text, {});
    expect(editText).not.toHaveBeenCalled();
  });

  it('keeps literal titles and positions Telegram formatting and the verified mention after an emoji', async () => {
    const telegram = { sendText: vi.fn(async () => 42), getChatMember: vi.fn(), editText: vi.fn(), clearButtons: vi.fn() };
    const registry = new ToolRegistry().register(createSendMessageTool({} as Kysely<Database>, telegram));
    const runtime = new ToolRuntime(registry, silentLogger, testAccess);
    const recipient = { id: 456, firstName: 'Анна' };
    const group: AgentContext = { ...context, chatType: 'group', telegramChatId: -123, mentionRecipient: recipient };
    const result = await runtime.execute('send_message', {
      text: [
        { style: 'bold', text: '📅 Сегодня' }, '\nАнна, ', { style: 'italic', text: '10:30' },
        ' — A & B <план>', { style: 'expandable_blockquote', text: '\nПринести ключ' },
      ],
      mentionText: 'Анна', mentionTelegramUserId: null,
    }, group);

    const transcript = '📅 Сегодня\nАнна, 10:30 — A & B <план>\nПринести ключ';
    expect(result).toMatchObject({ ok: true, terminal: true, transcript });
    expect(telegram.sendText).toHaveBeenCalledExactlyOnceWith(-123, transcript, { entities: [
      { type: 'bold', offset: 0, length: 10 },
      { type: 'text_mention', offset: 11, length: 4, user: { id: 456, is_bot: false, first_name: 'Анна' } },
      { type: 'italic', offset: 17, length: 5 },
      { type: 'expandable_blockquote', offset: transcript.indexOf('Принести'), length: 13 },
    ] });
  });

  it('rejects forged rich mentions, hidden recipients and invalid layouts before delivery', async () => {
    const telegram = { sendRichMessage: vi.fn(), getChatMember: vi.fn() };
    const registry = new ToolRegistry().register(createSendRichMessageTool({} as Kysely<Database>, telegram));
    const runtime = new ToolRuntime(registry, silentLogger, testAccess);
    for (const block of [
      { type: 'paragraph', text: [{ style: 'link', url: 'tg://user?id=456', text: 'Анна' }] },
      { type: 'paragraph', text: [{ type: 'text_mention', text: 'Анна', user: { id: 456 } }] },
      { type: 'table', headers: ['Когда', 'Что'], rows: [['Ужин']] },
      { type: 'list', items: Array<string>(250).fill('Пункт') },
    ]) {
      expect(await runtime.execute('send_rich_message', { blocks: [block], mentionText: null, mentionTelegramUserId: null }, context))
        .toMatchObject({ ok: false, output: { error: { code: 'INVALID_ARGUMENTS', retryable: true } } });
    }
    expect(await runtime.execute('send_rich_message', {
      blocks: [{ type: 'details', summary: 'Срок', blocks: [{ type: 'paragraph', text: 'Анна' }] }],
      mentionText: 'Анна', mentionTelegramUserId: null,
    }, { ...context, chatType: 'group', mentionRecipient: { id: 456, firstName: 'Анна' } })).toMatchObject({ ok: false });
    expect(telegram.sendRichMessage).not.toHaveBeenCalled();
  });

  it('rejects invalid formatting before sending and lets the agent correct the message', async () => {
    const telegram = { sendText: vi.fn(), getChatMember: vi.fn(), editText: vi.fn(), clearButtons: vi.fn() };
    const registry = new ToolRegistry().register(createSendMessageTool({} as Kysely<Database>, telegram));
    const runtime = new ToolRuntime(registry, silentLogger, testAccess);
    for (const text of [
      ['a'.repeat(4095), { style: 'bold', text: 'ab' }],
      ['См. ', { style: 'blockquote', text: 'цитата' }],
      [{ style: 'text_mention', text: 'Анна' }],
    ]) {
      expect(await runtime.execute('send_message', { text, mentionText: null, mentionTelegramUserId: null }, context))
        .toMatchObject({ ok: false, output: { error: { code: 'INVALID_ARGUMENTS', retryable: true } } });
    }
    const group: AgentContext = { ...context, chatType: 'group', mentionRecipient: { id: 456, firstName: 'Анна' } };
    expect(await runtime.execute('send_message', {
      text: [{ style: 'code', text: 'Анна' }, ', привет!'], mentionText: 'Анна', mentionTelegramUserId: null,
    }, group)).toMatchObject({ ok: false, output: { error: { retryable: true } } });
    expect(telegram.sendText).not.toHaveBeenCalled();
  });

  it('mentions a searched group member without a username and refuses guessed or departed recipients', async () => {
    const person = { telegramUserId: 456, firstName: 'Анна', lastName: null, username: null };
    const search = vi.spyOn(chatMembers, 'searchChatMembers').mockResolvedValue({
      members: [person], knownMembersOnly: true, hasMore: false, verificationFailed: false,
    });
    const getChatMember = vi.fn<() => Promise<ChatMember>>().mockResolvedValue({
      status: 'member', user: { id: person.telegramUserId, is_bot: false, first_name: person.firstName },
    });
    const sendText = vi.fn(async () => 42);
    const telegram = { getChatMember, sendText, editText: vi.fn(), clearButtons: vi.fn() };
    const database = {} as Kysely<Database>;
    const registry = new ToolRegistry().register(createSearchChatMembersTool(database, telegram))
      .register(createSendMessageTool(database, telegram));
    const runtime = new ToolRuntime(registry, silentLogger, testAccess);
    const runContext: AgentContext = { ...context, chatType: 'group', telegramChatId: -123 };
    const input = { text: '👋 Анна, тебя зовут.', mentionText: 'Анна', mentionTelegramUserId: person.telegramUserId };
    try {
      expect(await runtime.execute('send_message', input, runContext)).toMatchObject({ ok: false, terminal: false });
      expect(getChatMember).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
      expect(await runtime.execute('search_chat_members', { query: 'Анна' }, runContext)).toMatchObject({ ok: true });
      expect(await runtime.execute('send_message', input, runContext)).toMatchObject({ ok: true, terminal: true });
      expect(getChatMember).toHaveBeenCalledWith(-123, person.telegramUserId);
      expect(sendText).toHaveBeenCalledWith(-123, input.text, { entities: [{
        type: 'text_mention', offset: 3, length: 4,
        user: { id: person.telegramUserId, is_bot: false, first_name: 'Анна' },
      }] });

      sendText.mockClear();
      const boundContext = { ...runContext, mentionRecipient: { id: 789, firstName: 'Иван' } };
      expect(await runtime.execute('send_message', input, boundContext)).toMatchObject({ ok: false });
      getChatMember.mockResolvedValue({ status: 'left', user: { id: person.telegramUserId, is_bot: false, first_name: 'Анна' } });
      expect(await runtime.execute('send_message', input, runContext)).toMatchObject({ ok: false });
      getChatMember.mockRejectedValue(new Error('Telegram unavailable'));
      expect(await runtime.execute('send_message', input, runContext)).toMatchObject({ ok: false });
      expect(sendText).not.toHaveBeenCalled();
      expect(await runtime.execute('send_message', { text: 'Не удалось проверить участника.',
        mentionText: null, mentionTelegramUserId: null }, runContext)).toMatchObject({ ok: true, terminal: true });
    } finally {
      search.mockRestore();
    }
  });

  it('blocks delivery when the recipient leaves during generation or membership cannot be verified', async () => {
    const person = { id: 456, is_bot: false, first_name: 'Анна' };
    const getChatMember = vi.fn<() => Promise<ChatMember>>().mockResolvedValue({ status: 'member', user: person });
    const sendText = vi.fn(async () => 42);
    const telegram = { getChatMember, sendText, editText: vi.fn(), clearButtons: vi.fn() };
    const runtime = new ToolRuntime(new ToolRegistry().register(createSendMessageTool({} as Kysely<Database>, telegram)), silentLogger, testAccess);
    const runContext: AgentContext = { ...context, telegramChatId: -123, chatType: 'group',
      mentionRecipient: { id: person.id, firstName: person.first_name },
      beforeSend: () => requireChatMember(telegram, -123, person.id) };
    expect(await checkChatMember(telegram, -123, person.id)).toMatchObject({ success: true });

    // Telegram can report a restricted user with either membership state.
    const restricted: Extract<ChatMember, { status: 'restricted' }> = { status: 'restricted', user: person, is_member: true,
      can_send_messages: false, can_send_audios: false, can_send_documents: false, can_send_photos: false,
      can_send_videos: false, can_send_video_notes: false, can_send_voice_notes: false, can_send_polls: false,
      can_send_other_messages: false, can_add_web_page_previews: false, can_change_info: false,
      can_invite_users: false, can_pin_messages: false, can_manage_topics: false,
      can_react_to_messages: false, can_edit_tag: false, until_date: 0 };
    getChatMember.mockResolvedValue(restricted);
    expect(await checkChatMember(telegram, -123, person.id)).toMatchObject({ success: true });
    const rejected: ChatMember[] = [
      { status: 'left', user: person }, { status: 'kicked', user: person, until_date: 0 },
      { ...restricted, is_member: false }, { status: 'member', user: { ...person, is_bot: true } },
    ];
    for (const member of rejected) {
      getChatMember.mockResolvedValue(member);
      await expect(runtime.execute('send_message', { text: 'Анна, задача готова?', mentionText: 'Анна', mentionTelegramUserId: null }, runContext))
        .rejects.toBeInstanceOf(RecipientMembershipError);
    }
    const telegramError = new Error('Telegram unavailable');
    getChatMember.mockRejectedValue(telegramError);
    await expect(runtime.execute('send_message', { text: 'Анна, задача готова?', mentionText: 'Анна', mentionTelegramUserId: null }, runContext))
      .rejects.toMatchObject({ reason: 'MEMBERSHIP_UNVERIFIED', cause: telegramError });
    expect(sendText).not.toHaveBeenCalled();
  });
});
