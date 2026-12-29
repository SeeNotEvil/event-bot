import type {
  Response,
  ResponseCreateParamsNonStreaming,
  ResponseFunctionToolCall,
} from 'openai/resources/responses/responses';
import pino from 'pino';
import type { Kysely } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AgentRuntime,
  AgentStepLimitExceeded,
  type ResponsesClient,
} from '../../src/agent/AgentRuntime.js';
import { defineTool } from '../../src/agent/tools/Tool.js';
import { ToolRegistry } from '../../src/agent/tools/ToolRegistry.js';
import { ToolRuntime } from '../../src/agent/tools/ToolRuntime.js';
import { createSkipReplyTool } from '../../src/agent/tools/skipReply.tool.js';
import { createModelClient } from '../../src/agent/modelRequest.js';
import { createSendRichMessageTool } from '../../src/agent/tools/sendMessage.tool.js';
import type { Database } from '../../src/db/types.js';
import type { TelegramRichGateway } from '../../src/telegram/TelegramAdapter.js';
import type { AgentContext } from '../../src/types/domain.js';
import { silentLogger, testAccess } from '../helpers.js';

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

function toolCall(name: string, callId: string, args: unknown): ResponseFunctionToolCall {
  return {
    type: 'function_call',
    name,
    call_id: callId,
    arguments: JSON.stringify(args),
  };
}

function response(...output: ResponseFunctionToolCall[]): Response {
  return { output } as unknown as Response;
}

class ScriptedClient implements ResponsesClient {
  public readonly requests: ResponseCreateParamsNonStreaming[] = [];

  public constructor(private readonly responses: Response[]) {}

  public async create(parameters: ResponseCreateParamsNonStreaming): Promise<Response> {
    this.requests.push(structuredClone(parameters));
    const next = this.responses.shift();
    if (!next) {
      throw new Error('Script exhausted');
    }
    return next;
  }
}

describe('AgentRuntime', () => {
  it('warns once while a request is stuck and stops at the configured timeout without replaying the generation', async () => {
    vi.useFakeTimers();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('private-transport-detail', 'AbortError')));
    }));
    try {
      const lines: string[] = [];
      const logger = pino({}, { write(line) { lines.push(line); } });
      const registry = new ToolRegistry().register(createSkipReplyTool());
      const { responses } = createModelClient({ model: 'gpt-6.1-sol', timeoutMs: 30_000, cacheDiagnostics: true,
        apiKey: 'private-key', maxOutputTokens: 4096 });
      const runtime = new AgentRuntime(responses, registry, new ToolRuntime(registry, logger, testAccess),
        'gpt-6.1-sol', 4096, 2, logger);
      const failure = expect(runtime.run('private-message', [], { ...context, sourceMessageId: 77 })).rejects.toMatchObject({
        metrics: { reason: 'timeout', openaiAttempts: 1 }, step: 1,
      });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(lines).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(lines).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(lines).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
      expect(fetch).toHaveBeenCalledOnce();
      expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
        { level: 40, sourceMessageId: 77, step: 1, openaiAttempts: 1 },
        { level: 50, sourceMessageId: 77, step: 1, reason: 'timeout', openaiAttempts: 1 },
      ]);
      expect(lines.join('')).not.toContain('private-');
    } finally {
      fetch.mockRestore();
      vi.useRealTimers();
    }
  });

  it('ends a run after one rich delivery and retains nested tasks and absolute times in plain history', async () => {
    const sendRichMessage = vi.fn<TelegramRichGateway['sendRichMessage']>().mockResolvedValue(71);
    const registry = new ToolRegistry().register(createSendRichMessageTool({} as Kysely<Database>,
      { sendRichMessage, getChatMember: vi.fn() }));
    const client = new ScriptedClient([response(toolCall('send_rich_message', 'deliver', {
      blocks: [
        { type: 'heading', size: 2, text: '📅 Анна, планы' },
        { type: 'list', items: [{ text: [{ style: 'bold', text: 'A & B <план>' }], children: ['Взять ключ'] }] },
        { type: 'details', summary: 'Начало', blocks: [
          { type: 'paragraph', text: [{ style: 'date_time', at: '2026-09-05T10:30', format: 'r' }] },
        ] },
      ], mentionText: 'Анна', mentionTelegramUserId: null,
    }))]);
    const runtime = new AgentRuntime(client, registry, new ToolRuntime(registry, silentLogger, testAccess),
      'gpt-6.1-sol', 4096, 2, silentLogger);
    const group: AgentContext = { ...context, chatType: 'group', telegramChatId: -7, mentionRecipient: { id: 456, firstName: 'Анна' } };
    await expect(runtime.run('Покажи планы', [], group)).resolves.toEqual({
      terminalTool: 'send_rich_message', steps: 1,
      transcript: '📅 Анна, планы\n• A & B <план>\n  • Взять ключ\nНачало\n05.09.2026 10:30',
    });
    expect(group.outgoingMessageId).toBe(71);
    expect(sendRichMessage).toHaveBeenCalledExactlyOnceWith(-7, expect.objectContaining({ blocks: [
      { type: 'heading', size: 2, text: ['📅 ', { type: 'text_mention', text: 'Анна',
        user: { id: 456, first_name: 'Анна', is_bot: false } }, ', планы'] },
      expect.objectContaining({ type: 'list' }),
      { type: 'details', summary: 'Начало', blocks: [{ type: 'paragraph', text: [
        { type: 'date_time', unix_time: Date.UTC(2026, 8, 5, 7, 30) / 1000, date_time_format: 'r', text: '05.09.2026 10:30' },
      ] }] },
    ] }), {});
  });

  it('compares first steps across messages in the same thread without logging response IDs or diagnostic payloads', async () => {
    const lines: string[] = [];
    const logger = pino({}, { write(line) { lines.push(line); } });
    const registry = new ToolRegistry().register(createSkipReplyTool());
    const completed = (id: string, tool = 'skip_reply') => ({
      ...response(toolCall(tool, id, {})), id, status: 'completed' as const,
    });
    const first = completed('private-first', 'unknown');
    const miss = {
      ...completed('private-next'),
      prompt_cache_diagnostics: {
        type: 'cache_miss', reason: 'tools_changed', comparison_reusable_tokens: 6400, cache_missed_tokens: 4200,
        details: 'private-extra-data',
      },
    };
    const client = new ScriptedClient([first, completed('private-second-step'), completed('private-other-thread'),
      miss, completed('private-last')]);
    const runtime = new AgentRuntime(client, registry, new ToolRuntime(registry, logger, testAccess),
      'gpt-6.1-sol', 16_384, 2, logger);
    const run = (threadId: number, sourceMessageId: number) => runtime.run('private-request', [], {
      ...context, threadId, sourceMessageId, chatType: 'group', groupMessage: { directlyAddressed: false },
    });
    await run(11, 101);
    await run(12, 102);
    await run(11, 103);
    await run(11, 104);

    for (const request of client.requests.slice(0, 3)) {
      expect(request.prompt_cache_options).not.toHaveProperty('comparison_response_id');
    }
    expect(client.requests[3]?.prompt_cache_options).toHaveProperty('comparison_response_id', first.id);
    expect(client.requests[4]?.prompt_cache_options).toHaveProperty('comparison_response_id', miss.id);
    expect(lines.join('')).not.toContain('private-');
    const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries[3]).toMatchObject({
      sourceMessageId: 103, cacheComparedSourceMessageId: 101, cacheDiagnostic: 'cache_miss',
      cacheMissReason: 'tools_changed', cacheReusableTokens: 6400, cacheMissedTokens: 4200,
    });
    expect(entries[4]).toMatchObject({ cacheDiagnostic: 'not_reported', cacheComparedSourceMessageId: 103 });
  });

  it('logs per-step usage without copying private input or model output into the log', async () => {
    const lines: string[] = [];
    const logger = pino({}, { write(line) { lines.push(line); } });
    const registry = new ToolRegistry().register(createSkipReplyTool());
    const client = new ScriptedClient([
      response(toolCall('private-unknown-tool', 'first', { text: 'private-argument' })),
      {
        ...response(toolCall('skip_reply', 'second', {})),
        usage: {
          input_tokens: 120, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 65 },
          output_tokens: 9, output_tokens_details: { reasoning_tokens: 2 }, total_tokens: 129,
        },
      },
    ]);
    const runtime = new AgentRuntime(client, registry, new ToolRuntime(registry, logger, testAccess),
      'gpt-6.1-sol', 16_384, 2, logger);
    const empty = { memories: [], nextBeforeId: null };
    const summary = 'private-summary';
    await runtime.run('private-request', [{ role: 'user', content: 'private-history' }], {
      ...context, chatType: 'group', groupMessage: { directlyAddressed: false },
      memory: { namespace: { kind: 'chat', id: context.chatId }, profile: null, rules: empty, relevant: empty,
        summary, summaryCursor: 1 },
    });

    expect(lines).toHaveLength(2);
    expect(lines.join('')).not.toContain('private-');
    const [first, second] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(first).not.toHaveProperty('inputTokens');
    expect(first).not.toHaveProperty('cacheWriteTokens');
    expect(first?.toolOk).toBe(false);
    for (const step of [first, second]) {
      expect(step?.openaiMs).toBeGreaterThanOrEqual(0);
      expect(step?.toolMs).toBeGreaterThanOrEqual(0);
    }
    expect(second).toMatchObject({
      step: 2, toolOk: true, threadId: context.threadId, historyCount: 1, summaryChars: summary.length,
      inputTokens: 120, cachedTokens: 40, cacheWriteTokens: 65, outputTokens: 9, reasoningTokens: 2, totalTokens: 129,
    });
  });

  it('feeds tool results back and stops only at an interaction tool', async () => {
    const search = vi.fn(async () => ({ events: [] as unknown[] }));
    const send = vi.fn(async (_context: AgentContext, input: { text: string }) => ({
      success: true as const,
      transcript: input.text,
    }));
    const registry = new ToolRegistry()
      .register(
        defineTool({
          name: 'search_events',
          description: 'Search',
          input: z.object({ query: z.string().nullable() }),
          output: z.object({ events: z.array(z.unknown()) }),
          execute: search,
        }),
      )
      .register(
        defineTool({
          name: 'send_message',
          description: 'Send',
          input: z.object({ text: z.string() }),
          output: z.object({ success: z.literal(true), transcript: z.string() }),
          terminal: true,
          execute: send,
          transcript: (_input, output) => output.transcript,
        }),
      );
    const client = new ScriptedClient([
      response(toolCall('search_events', 'call-search', { query: null })),
      response(toolCall('send_message', 'call-send', { text: 'Событий нет.' })),
    ]);
    const runtime = new AgentRuntime(
      client,
      registry,
      new ToolRuntime(registry, silentLogger, testAccess),
      'gpt-5.4-mini',
      16_384,
      10,
      silentLogger,
    );

    const result = await runtime.run('что у меня есть?', [], context);

    expect(result).toEqual({
      terminalTool: 'send_message',
      transcript: 'Событий нет.',
      steps: 2,
    });
    expect(search).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(client.requests[0]).toMatchObject({
      tool_choice: 'required',
      parallel_tool_calls: false,
      store: false,
      max_output_tokens: 16_384,
    });
    expect(client.requests[1]?.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'function_call_output',
          call_id: 'call-search',
          output: '{"events":[]}',
        }),
      ]),
    );
  });

  it('allows a silent terminal result only for group messages without a direct address', async () => {
    const registry = new ToolRegistry().register(createSkipReplyTool());
    const toolRuntime = new ToolRuntime(registry, silentLogger, testAccess);
    const groupContext: AgentContext = { ...context, chatType: 'group',
      groupMessage: { directlyAddressed: false } };
    for (const deniedContext of [context,
      { ...groupContext, groupMessage: { directlyAddressed: true } },
      { ...groupContext, trigger: { kind: 'notification' as const, notificationId: 1, eventId: 2,
        deadlineVersion: 1, notificationKind: 'reminder' as const, answer: null } },
    ]) {
      await expect(toolRuntime.execute('skip_reply', {}, deniedContext))
        .resolves.toMatchObject({ ok: false, terminal: false, output: { error: { code: 'INVALID_CONTEXT' } } });
    }
    const client = new ScriptedClient([response(toolCall('skip_reply', 'skip', {}))]);
    const runtime = new AgentRuntime(client, registry, toolRuntime, 'gpt-5.4-mini', 16_384, 3, silentLogger);
    await expect(runtime.run('Разговор участников', [], groupContext))
      .resolves.toEqual({ terminalTool: 'skip_reply', transcript: null, steps: 1 });
    expect(client.requests).toHaveLength(1);
  });

  it('returns validation failures to the model so it can recover', async () => {
    const registry = new ToolRegistry()
      .register(
        defineTool({
          name: 'action',
          description: 'Action',
          input: z.object({ requiredValue: z.string() }),
          output: z.object({ success: z.boolean() }),
          execute: async () => ({ success: true }),
        }),
      )
      .register(
        defineTool({
          name: 'send_message',
          description: 'Send',
          input: z.object({ text: z.string() }),
          output: z.object({ success: z.literal(true), transcript: z.string() }),
          terminal: true,
          execute: async (_context, input) => ({ success: true, transcript: input.text }),
          transcript: (_input, output) => output.transcript,
        }),
      );
    const client = new ScriptedClient([
      response(toolCall('action', 'bad-call', {})),
      response(toolCall('send_message', 'send-call', { text: 'Уточните значение.' })),
    ]);
    const runtime = new AgentRuntime(
      client,
      registry,
      new ToolRuntime(registry, silentLogger, testAccess),
      'gpt-5.4-mini',
      16_384,
      3,
      silentLogger,
    );

    await expect(runtime.run('сделай', [], context)).resolves.toMatchObject({ steps: 2 });
    const secondInput = client.requests[1]?.input;
    expect(JSON.stringify(secondInput)).toContain('INVALID_ARGUMENTS');
  });

  it('feeds a fresh event search into one idempotent completion and confirmation', async () => {
    const event = {
      id: 17,
      title: 'Стоматолог',
      status: 'active',
      completedAt: null,
    };
    const search = vi.fn(async () => ({ events: [event] }));
    const complete = vi.fn(async () => ({
      success: true as const,
      changed: true,
      event: {
        ...event,
        status: 'completed' as const,
        completedAt: '2026-09-04T18:31:00.000Z',
      },
      cancelledNotificationCount: 1,
    }));
    const send = vi.fn(async (_context: AgentContext, input: { text: string }) => ({
      success: true as const,
      transcript: input.text,
    }));
    const registry = new ToolRegistry()
      .register(
        defineTool({
          name: 'search_events',
          description: 'Search events',
          input: z.object({ query: z.string(), statuses: z.array(z.string()) }),
          output: z.object({ events: z.array(z.unknown()) }),
          execute: search,
        }),
      )
      .register(
        defineTool({
          name: 'complete_event',
          description: 'Complete event',
          input: z.object({ eventId: z.number() }),
          output: z.object({
            success: z.literal(true),
            changed: z.boolean(),
            event: z.unknown(),
            cancelledNotificationCount: z.number(),
          }),
          execute: complete,
        }),
      )
      .register(
        defineTool({
          name: 'send_message',
          description: 'Send',
          input: z.object({ text: z.string() }),
          output: z.object({ success: z.literal(true), transcript: z.string() }),
          terminal: true,
          execute: send,
          transcript: (_input, output) => output.transcript,
        }),
      );
    const client = new ScriptedClient([
      response(
        toolCall('search_events', 'search-completable', {
          query: 'стоматолог',
          statuses: ['active', 'completed'],
        }),
      ),
      response(toolCall('complete_event', 'complete', { eventId: 17 })),
      response(
        toolCall('send_message', 'confirm-completion', {
          text: 'Отметил «Стоматолог» выполненным.',
        }),
      ),
    ]);
    const runtime = new AgentRuntime(
      client,
      registry,
      new ToolRuntime(registry, silentLogger, testAccess),
      'gpt-5.4-mini',
      16_384,
      4,
      silentLogger,
    );

    await expect(runtime.run('стоматолога сделал', [], context)).resolves.toEqual({
      terminalTool: 'send_message',
      transcript: 'Отметил «Стоматолог» выполненным.',
      steps: 3,
    });
    expect(search).toHaveBeenCalledWith(context, {
      query: 'стоматолог',
      statuses: ['active', 'completed'],
    });
    expect(complete).toHaveBeenCalledWith(context, { eventId: 17 });
  });

  it('passes a clarification exchange into the turn that creates the complete batch', async () => {
    const create = vi.fn(
      async (
        _context: AgentContext,
        input: {
          events: Array<{
            title: string;
            description: string | null;
            dateFrom: string;
            dateTo: string | null;
            time: string | null;
          }>;
        },
      ) => ({
        createdCount: input.events.length,
        dateRange: { from: '2026-09-05', to: '2026-09-05' },
        events: input.events.map((event, index) => ({
          id: 17 + index,
          ...event,
          status: 'active' as const,
          completedAt: null,
        })),
      }),
    );
    const registry = new ToolRegistry()
      .register(
        defineTool({
          name: 'create_events',
          description: 'Create the complete event batch only after every date is known',
          input: z.object({
            events: z.array(
              z.object({
                title: z.string(),
                description: z.string().nullable(),
                dateFrom: z.string(),
                dateTo: z.string().nullable(),
                time: z.string().nullable(),
              }),
            ),
          }),
          output: z.object({
            createdCount: z.number(),
            dateRange: z.object({ from: z.string(), to: z.string() }),
            events: z.array(z.unknown()),
          }),
          execute: create,
        }),
      )
      .register(
        defineTool({
          name: 'send_message',
          description: 'Send',
          input: z.object({ text: z.string() }),
          output: z.object({ success: z.literal(true), transcript: z.string() }),
          terminal: true,
          execute: async (_context, input) => ({ success: true, transcript: input.text }),
          transcript: (_input, output) => output.transcript,
        }),
      );
    const eventInput = {
      title: 'Стоматолог',
      description: null,
      dateFrom: '2026-09-05',
      dateTo: null,
      time: '13:00',
    };
    const client = new ScriptedClient([
      response(toolCall('create_events', 'create-call', { events: [eventInput] })),
      response(
        toolCall('send_message', 'send-call', {
          text: 'Добавил «Стоматолог» на 5 сентября в 13:00.',
        }),
      ),
    ]);
    const runtime = new AgentRuntime(
      client,
      registry,
      new ToolRuntime(registry, silentLogger, testAccess),
      'gpt-5.4-mini',
      16_384,
      3,
      silentLogger,
    );
    const history = [
      { role: 'user' as const, content: 'добавь стоматолога' },
      {
        role: 'assistant' as const,
        content: 'На какую дату добавить «Стоматолог»?',
      },
    ];

    await runtime.run('завтра в 13 00', history, context);

    expect(client.requests[0]?.input).toEqual([
      { type: 'message', role: 'user', content: 'добавь стоматолога' },
      {
        type: 'message',
        role: 'assistant',
        content: 'На какую дату добавить «Стоматолог»?',
      },
      { type: 'message', role: 'user', content: 'завтра в 13 00' },
    ]);
    expect(create).toHaveBeenCalledWith(context, { events: [eventInput] });
  });

  it('rechecks state and reschedules after the user answers about reminders', async () => {
    const searchEvents = vi.fn(async () => ({
      events: [
        {
          id: 17,
          title: 'Стоматолог',
          dateFrom: '2026-09-12',
          dateTo: null,
          time: '18:00',
        },
      ],
    }));
    const searchNotifications = vi.fn(async () => ({
      notifications: [
        {
          id: 31,
          eventId: 17,
          remindAt: '2026-09-12T17:00',
          status: 'pending',
        },
      ],
    }));
    const reschedule = vi.fn(async () => ({ success: true as const, changed: true }));
    const send = vi.fn(async (_context: AgentContext, input: { text: string }) => ({
      success: true as const,
      transcript: input.text,
    }));
    const registry = new ToolRegistry()
      .register(
        defineTool({
          name: 'search_events',
          description: 'Search events',
          input: z.object({ query: z.string() }),
          output: z.object({ events: z.array(z.unknown()) }),
          execute: searchEvents,
        }),
      )
      .register(
        defineTool({
          name: 'search_notifications',
          description: 'Search notifications',
          input: z.object({ eventId: z.number() }),
          output: z.object({ notifications: z.array(z.unknown()) }),
          execute: searchNotifications,
        }),
      )
      .register(
        defineTool({
          name: 'reschedule_event',
          description: 'Reschedule event',
          input: z.object({
            eventId: z.number(),
            dateFrom: z.string(),
            dateTo: z.string().nullable(),
            time: z.string().nullable(),
            reminderTimes: z.array(z.string()),
          }),
          output: z.object({ success: z.literal(true), changed: z.boolean() }),
          execute: reschedule,
        }),
      )
      .register(
        defineTool({
          name: 'send_message',
          description: 'Send',
          input: z.object({ text: z.string() }),
          output: z.object({ success: z.literal(true), transcript: z.string() }),
          terminal: true,
          execute: send,
          transcript: (_input, output) => output.transcript,
        }),
      );
    const rescheduleInput = {
      eventId: 17,
      dateFrom: '2026-09-05',
      dateTo: null,
      time: '13:00',
      reminderTimes: ['2026-09-05T12:00'],
    };
    const client = new ScriptedClient([
      response(toolCall('search_events', 'search-event', { query: 'стоматолог' })),
      response(toolCall('search_notifications', 'search-reminders', { eventId: 17 })),
      response(toolCall('reschedule_event', 'reschedule', rescheduleInput)),
      response(
        toolCall('send_message', 'send-confirmation', {
          text: 'Перенёс «Стоматолог» на завтра в 13:00 и напомню в 12:00.',
        }),
      ),
    ]);
    const runtime = new AgentRuntime(
      client,
      registry,
      new ToolRuntime(registry, silentLogger, testAccess),
      'gpt-5.4-mini',
      16_384,
      5,
      silentLogger,
    );
    const history = [
      { role: 'user' as const, content: 'перенеси стоматолога на завтра в 13 00' },
      {
        role: 'assistant' as const,
        content: 'Сейчас есть напоминание. Когда напомнить теперь?',
      },
    ];

    await expect(runtime.run('за час', history, context)).resolves.toMatchObject({
      terminalTool: 'send_message',
      steps: 4,
    });

    expect(client.requests[0]?.input).toEqual([
      { type: 'message', role: 'user', content: history[0]?.content },
      { type: 'message', role: 'assistant', content: history[1]?.content },
      { type: 'message', role: 'user', content: 'за час' },
    ]);
    expect(searchEvents).toHaveBeenCalledOnce();
    expect(searchNotifications).toHaveBeenCalledOnce();
    expect(reschedule).toHaveBeenCalledWith(context, rescheduleInput);
  });

  it('enforces the configured step limit', async () => {
    const registry = new ToolRegistry().register(
      defineTool({
        name: 'loop',
        description: 'Loop',
        input: z.object({}),
        output: z.object({ ok: z.literal(true) }),
        execute: async () => ({ ok: true as const }),
      }),
    );
    const client = new ScriptedClient([
      response(toolCall('loop', 'one', {})),
      response(toolCall('loop', 'two', {})),
    ]);
    const runtime = new AgentRuntime(
      client,
      registry,
      new ToolRuntime(registry, silentLogger, testAccess),
      'gpt-5.4-mini',
      16_384,
      2,
      silentLogger,
    );

    await expect(runtime.run('зациклись', [], context)).rejects.toBeInstanceOf(
      AgentStepLimitExceeded,
    );
  });
});
