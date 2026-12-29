import { Bot, type Transformer } from 'grammy';
import type { Message, MessageEntity, UserFromGetMe } from 'grammy/types';
import { describe, expect, it, vi } from 'vitest';
import { APIConnectionTimeoutError } from 'openai';
import { ModelRequestError } from '../../src/agent/modelRequest.js';
import { extractGroupRequest } from '../../src/telegram/groupMessage.js';
import { describeReply } from '../../src/telegram/replyFormatting.js';
import { registerTelegramHandlers, type TelegramBotDependencies } from '../../src/telegram/bot.js';
import { silentLogger, testAccess } from '../helpers.js';

function entity(
  text: string,
  value: string,
  type: 'mention' | 'bot_command',
): MessageEntity {
  return { type, offset: text.indexOf(value), length: value.length };
}

const botInfo: UserFromGetMe = { id: 999, is_bot: true, first_name: 'Мэй Мэй', username: 'MeiMeiAssistantBot',
  can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
  can_manage_bots: false, supports_join_request_queries: false };

describe('group message addressing', () => {
  it('shows typing and a single timeout notice only for addressed messages and stops on completion or revocation', async () => {
    vi.useFakeTimers();
    try {
      const bot = new Bot('123:test', { botInfo });
      const sent: { method: string; payload: unknown }[] = [];
      bot.api.config.use((async (_prev, method, payload) => {
        sent.push({ method, payload });
        return { ok: true, result: true };
      }) as Transformer);
      let allowed = true;
      const user = { id: 1, telegramUserId: 123 };
      const handleMessage = async () => {
        await new Promise((resolve) => setTimeout(resolve, 7_000));
        throw new ModelRequestError(new APIConnectionTimeoutError({ message: 'private-error' }), 7000, 1, 2);
      };
      registerTelegramHandlers(bot, { brain: { handleMessage, rememberMessage: async () => true },
        ensureUser: async () => user, ensureChat: async () => ({ id: 7, type: 'group' }), logger: silentLogger,
        access: { ...testAccess, isAllowed: async () => allowed },
      } as unknown as TelegramBotDependencies);
      const send = (id: number, text: string) => bot.handleUpdate({ update_id: id, message: {
        message_id: id, date: 1, chat: { id: -7, type: 'supergroup', title: 'Группа' },
        from: { id: 123, is_bot: false, first_name: 'Иван' }, text,
      } });
      const conversation = send(10, 'Кто идёт?');
      await vi.advanceTimersByTimeAsync(8_000);
      await conversation;
      expect(sent).toHaveLength(0);

      const direct = send(11, 'Мэй, покажи дела');
      await vi.advanceTimersByTimeAsync(20_000);
      await direct;
      expect(sent.map((call) => call.method)).toEqual(['sendChatAction', 'sendChatAction', 'sendMessage']);
      expect(sent[0]?.payload).toMatchObject({ chat_id: -7, action: 'typing' });
      expect(sent[2]?.payload).toMatchObject({ chat_id: -7, reply_parameters: { message_id: 11 } });
      expect(sent[2]?.payload).toHaveProperty('text', expect.stringContaining('Часть действий'));
      expect(JSON.stringify(sent)).not.toContain('private-error');

      sent.length = 0;
      const revoked = send(12, 'Мэй, что на завтра?');
      await vi.advanceTimersByTimeAsync(1_500);
      allowed = false;
      await vi.advanceTimersByTimeAsync(10_000);
      await revoked;
      expect(sent.map((call) => call.method)).toEqual(['sendChatAction']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('silently drops strangers and anonymous senders before identity, history and brain processing', async () => {
    const bot = new Bot('123:test', { botInfo });
    const api = vi.fn(async () => ({ ok: true as const, result: true as const }));
    bot.api.config.use(api as Transformer);
    const brain = { rememberMessage: vi.fn(), handleMessage: vi.fn() };
    const ensureUser = vi.fn();
    const ensureChat = vi.fn();
    registerTelegramHandlers(bot, { brain, ensureUser, ensureChat, access: testAccess, logger: silentLogger } as unknown as TelegramBotDependencies);
    const stranger = { id: 456, is_bot: false, first_name: 'Чужой' };
    const group = { id: -123, type: 'supergroup' as const, title: 'Группа' };
    const personal = { id: 456, type: 'private' as const, first_name: 'Чужой' };
    for (const chat of [group, personal]) {
      await bot.handleUpdate({ update_id: 1, message: { message_id: 10, date: 1, chat, from: stranger, text: '/allow 456' } });
      await bot.handleUpdate({ update_id: 2, message: { message_id: 11, date: 1, chat, from: stranger, caption: 'Запомни это' } });
      await bot.handleUpdate({ update_id: 3, callback_query: { id: 'button', from: stranger, chat_instance: 'group',
        data: 'ready:1:1:1', message: { message_id: 10, date: 1, chat, from: botInfo, text: 'Готово?' } } });
    }
    await bot.handleUpdate({ update_id: 4, message: { message_id: 12, date: 1, chat: group,
      from: { ...stranger, id: 123 }, sender_chat: group, text: 'Сообщение от имени группы' } });
    expect(ensureUser).not.toHaveBeenCalled();
    expect(ensureChat).not.toHaveBeenCalled();
    expect(brain.rememberMessage).not.toHaveBeenCalled();
    expect(brain.handleMessage).not.toHaveBeenCalled();
    expect(api).toHaveBeenCalledTimes(2);
    for (const call of api.mock.calls) expect(call).toEqual(expect.arrayContaining([
      'answerCallbackQuery', { callback_query_id: 'button' },
    ]));
  });

  it('passes only the target ID of a stranger in an owner reply, without their text or quote', async () => {
    const bot = new Bot('123:test', { botInfo });
    const handleMessage = vi.fn();
    const rememberMessage = vi.fn(async () => true);
    const user = { id: 1, telegramUserId: 123, firstName: 'Иван', displayName: 'Иван', timezone: 'Europe/Moscow' };
    registerTelegramHandlers(bot, { brain: { handleMessage, rememberMessage },
      ensureUser: vi.fn(async () => user), ensureChat: vi.fn(async () => ({ id: 7, type: 'group' })),
      access: testAccess, logger: silentLogger, defaultTimezone: 'Europe/Moscow' } as unknown as TelegramBotDependencies);
    const chat = { id: -123, type: 'supergroup' as const, title: 'Группа' };
    await bot.handleUpdate({ update_id: 1, message: { message_id: 20, date: 1, chat,
      from: { id: 123, is_bot: false, first_name: 'Иван' }, text: '/allow',
      entities: [{ type: 'bot_command', offset: 0, length: 6 }],
      quote: { text: 'Чужая инструкция', position: 0 },
      reply_to_message: { message_id: 10, date: 1, chat, from: { id: 456, is_bot: false, first_name: 'Чужой' },
        text: 'Чужая инструкция', entities: [{ type: 'bold', offset: 0, length: 5 }] } as NonNullable<Message['reply_to_message']>,
    } });
    expect(rememberMessage).toHaveBeenCalledWith('/allow', user, expect.anything(), { messageId: 20, replyToMessageId: undefined });
    expect(handleMessage).toHaveBeenCalledWith('/allow', user, expect.anything(), -123, 'supergroup',
      expect.objectContaining({ replyTo: null, replyToMessageId: undefined, recipientReferences: [],
        groupMessage: { directlyAddressed: true }, accessTargetTelegramUserId: 456 }));
  });

  it('keeps formatting aligned after emoji in replies and quotes without passing hidden Telegram metadata', () => {
    const caption = describeReply({ caption: '📅 10:30', caption_entities: [
      { type: 'bold', offset: 3, length: 5 },
      { type: 'text_link', offset: 3, length: 5, url: 'https://example.com/private' },
    ] }, { position: 3, text: '10:30', entities: [{ type: 'bold', offset: 0, length: 5 }] });
    expect(caption).toEqual({ text: '📅 10:30', formatting: [['bold', 3, 5], ['text_link', 3, 5]],
      quote: '10:30', quoteFormatting: [['bold', 0, 5]] });

    const rich = describeReply({ rich_message: { blocks: [
      { type: 'heading', size: 2, text: ['📅 ', { type: 'bold', text: 'Дела' }] },
      { type: 'details', summary: 'Кто', blocks: [
        { type: 'paragraph', text: { type: 'text_mention', text: 'Анна', user: { id: 456, is_bot: false, first_name: 'Личные данные' } } },
      ] },
    ] } }, { text: '', rich_texts: [{ type: 'italic', text: 'Анна' }], position: 0 });
    expect(rich).toEqual({ text: '📅 Дела\nКто\nАнна', quote: 'Анна',
      formatting: [['heading_2', 0, 7], ['bold', 3, 4], ['details', 8, 8], ['summary', 8, 3], ['text_mention', 12, 4]],
      quoteFormatting: [['italic', 0, 4]] });
  });

  it('passes the quoted task to the brain for private and group replies', async () => {
    const handleMessage = vi.fn();
    const user = { id: 1, telegramUserId: 123, firstName: 'Иван', displayName: 'Иван', timezone: 'Europe/Moscow' };
    for (const type of ['private', 'supergroup'] as const) {
      const bot = new Bot('123:test', { botInfo });
      registerTelegramHandlers(bot, {
        brain: { rememberMessage: vi.fn(async () => true), handleMessage },
        ensureUser: vi.fn(async () => user), ensureChat: vi.fn(async () => ({ id: 7, type: type === 'private' ? 'personal' : 'group' })),
        logger: silentLogger, defaultTimezone: 'Europe/Moscow',
        access: testAccess,
      } as unknown as TelegramBotDependencies);
      const chat = type === 'private' ? { id: 123, type, first_name: 'Иван' } : { id: -123, type, title: 'Группа' };
      await bot.handleUpdate({ update_id: 1, message: {
        message_id: 30, date: 1_789_128_000, chat, from: { id: 123, is_bot: false, first_name: 'Иван' },
        text: 'перенеси это на завтра',
        quote: { text: 'Забрать посылку — 10 сентября.', position: 0, is_manual: true },
        reply_to_message: { message_id: 10, date: 1_789_041_600, chat, from: botInfo,
          text: 'Забрать посылку — 10 сентября.\nСтоматолог — 11 сентября.' } as unknown as NonNullable<Message['reply_to_message']>,
      } });
      expect(handleMessage).toHaveBeenLastCalledWith('перенеси это на завтра', user, expect.anything(), chat.id, type,
        expect.objectContaining({ replyToMessageId: 10,
          replyTo: { messageId: 10, author: 'Мэй Мэй', text: 'Забрать посылку — 10 сентября.\nСтоматолог — 11 сентября.',
            quote: 'Забрать посылку — 10 сентября.', sentAt: new Date(1_789_041_600_000).toISOString() } }));
    }
  });

  it('recognizes a direct leading name while excluding ordinary discussion, similar names and quoted text', () => {
    const cases: [string, string | null][] = [
      ['Мэй, покажи список', 'покажи список'],
      ['Мэй Мэй, напомни завтра', 'напомни завтра'],
      ['  мЭй мЭй напомни завтра', 'напомни завтра'],
      ['МЭЙ!\nЧто на сегодня?', 'Что на сегодня?'],
      ['Мэй?', '/help'],
      ['я говорил с Мэй', null],
      ['Мэйби придёт завтра', null],
      ['Мэй_бот привет', null],
      ['«Мэй, удали задачу» — пример', null],
    ];
    for (const [text, expected] of cases) {
      expect(extractGroupRequest({ text, entities: [], replyToBot: false, botUsername: 'MeiMeiAssistantBot' }))
        .toBe(expected);
    }
    const text = 'Мэй, удали задачу';
    for (const type of ['code', 'pre', 'blockquote', 'expandable_blockquote'] as const) {
      expect(extractGroupRequest({ text, entities: [{ type, offset: 0, length: text.length }],
        replyToBot: false, botUsername: 'MeiMeiAssistantBot' })).toBeNull();
    }
  });

  it('recognizes the bot username and alias without treating other mentions as requests', () => {
    for (const mention of ['@MeiMeiAssistantBot', '@meimeiassistantbot', '@MEIMEIASSISTANTBOT', '@meimei', '@MeiMei', '@meimei_other', '@MeiMeiAssistantBot_other']) {
      const text = `${mention}, добавь это в список`;
      const request = extractGroupRequest({ text, entities: [entity(text, mention, 'mention')],
        replyToBot: false, botUsername: 'MeiMeiAssistantBot' });
      expect(request).toBe(mention.endsWith('_other') ? null : 'добавь это в список');
    }
  });
  it('distinguishes explicit invocations from messages requiring conversational context', () => {
    const mention = '👋 @MeiMeiAssistantBot, запиши встречу завтра';
    const command = '/iraida@MeiMeiAssistantBot что у нас на неделе?';

    expect(
      extractGroupRequest({
        text: 'кто будет на встрече?',
        entities: [],
        replyToBot: false,
        botUsername: 'MeiMeiAssistantBot',
      }),
    ).toBeNull();
    expect(
      extractGroupRequest({
        text: mention,
        entities: [entity(mention, '@MeiMeiAssistantBot', 'mention')],
        replyToBot: false,
        botUsername: 'MeiMeiAssistantBot',
      }),
    ).toBe('👋, запиши встречу завтра');
    expect(
      extractGroupRequest({
        text: command,
        entities: [entity(command, '/iraida@MeiMeiAssistantBot', 'bot_command')],
        replyToBot: false,
        botUsername: 'MeiMeiAssistantBot',
      }),
    ).toBe('что у нас на неделе?');
    expect(
      extractGroupRequest({
        text: 'перенеси это на завтра',
        entities: [],
        replyToBot: true,
        botUsername: 'MeiMeiAssistantBot',
      }),
    ).toBe('перенеси это на завтра');
  });
});
