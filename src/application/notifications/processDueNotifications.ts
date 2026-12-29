import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import { ModelRequestError } from '../../agent/modelRequest.js';
import type { Database } from '../../db/types.js';
import { startTimer } from '../../logger.js';
import { formatDateForDatabase } from './time.js';
import { StaleAgentTask } from '../StaleAgentTask.js';
import { AccessDeniedError } from '../access/BotAccess.js';
import { DateTime } from 'luxon';
import { agentTaskPayloadSchema, decodeJson } from '../scheduler/schemas.js';

type DueBase = {
  notificationId: number;
  chatId: number;
  createdByUserId: number;
  version: number;
  scheduleId: number | null;
  scheduleVersion: number | null;
  scheduledFor: string;
  answer: boolean | null;
  eventTitle: string | null;
  eventDateFrom: string | null;
  eventDateTo: string | null;
  eventTime: string | null;
  telegramChatId: number;
  createdByName: string;
  createdByTelegramId: number;
  reminderRecipientTelegramId: number;
  reminderRecipientName: string;
  recipientVersion: number;
  timezone: string;
  chatType: 'personal' | 'group';
  chatTitle: string | null;
  recipientFirstName: string | null;
  recipientPreferences: string | null;
};

export type DueNotification = DueBase & (
  | { kind: 'reminder' | 'completion_check' | 'readiness_response'; eventId: number; deadlineVersion: number }
  | { kind: 'agent_task'; eventId: number | null; deadlineVersion: number; instruction: string }
);

type ClaimedNotification = DueNotification & {
  claimToken: string;
};

type NotificationOutcome = void | 'skipped' | { sentAtMs: number };

export type ProcessDueNotificationsOptions = {
  now: Date;
  batchSize: number;
  lockTimeoutMs: number;
  notificationIds?: number[];
  includeAgentTasks?: boolean;
  signal?: AbortSignal;
  logger?: Pick<Logger, 'error'> & Partial<Pick<Logger, 'info'>>;
  run: (notification: DueNotification, guard: () => Promise<void>) => Promise<NotificationOutcome>;
};

export type ProcessDueNotificationsResult = {
  claimed: number;
  sent: number;
  failed: number;
  skipped: number;
};

async function claimDueNotification(
  database: Kysely<Database>,
  dueBefore: Date,
  lockTimeoutMs: number,
  processedIds: number[],
  onlyNotificationIds?: number[],
  includeAgentTasks = true,
): Promise<ClaimedNotification | undefined> {
  if (onlyNotificationIds?.length === 0) {
    return undefined;
  }

  const claimToken = randomUUID();
  const staleBefore = new Date(Date.now() - lockTimeoutMs);
  const dueBeforeForDatabase = formatDateForDatabase(dueBefore);
  const staleBeforeForDatabase = formatDateForDatabase(staleBefore);

  return database.transaction().execute(async (transaction) => {
    let query = transaction
      .selectFrom('notifications')
      .leftJoin('events', 'events.id', 'notifications.event_id')
      .innerJoin('chats', 'chats.id', 'notifications.chat_id')
      .innerJoin('users as task_owner', 'task_owner.id', 'notifications.created_by_user_id')
      .leftJoin('users as event_creator', 'event_creator.id', 'events.user_id')
      .leftJoin('users as reminder_recipient', 'reminder_recipient.id', 'events.reminder_recipient_user_id')
      .leftJoin('users as personal_owner', (join) =>
        join.onRef('personal_owner.id', '=', 'chats.user_id').on('chats.type', '=', 'personal'),
      )
      .leftJoin('memories as profile', (join) => join.onRef('profile.user_id', '=', 'personal_owner.id')
        .onRef('profile.subject_scope_id', '=', 'personal_owner.id')
        .on('profile.namespace', '=', 'user').on('profile.memory_key', '=', 'profile'))
      .select([
        'notifications.id as notification_id',
        'notifications.event_id',
        'notifications.kind',
        'notifications.deadline_version',
        'notifications.answer',
        'notifications.timezone',
        'notifications.created_by_user_id', 'notifications.version', 'notifications.schedule_id',
        'notifications.schedule_version', 'notifications.payload', 'notifications.remind_at_utc',
        'task_owner.first_name as task_owner_name', 'task_owner.telegram_user_id as task_owner_telegram_id',
        'events.title as event_title',
        'events.date_from',
        'events.date_to',
        'events.time as event_time',
        'events.recipient_version',
        'reminder_recipient.first_name as reminder_recipient_name',
        'reminder_recipient.telegram_user_id as reminder_recipient_telegram_id',
        'chats.type as chat_type',
        'chats.id as chat_id',
        'chats.title as chat_title',
        'personal_owner.first_name as recipient_first_name',
        'profile.content as recipient_preferences',
        sql<number | null>`case
          when chats.type = 'group' then chats.telegram_chat_id
          else personal_owner.telegram_chat_id
        end`.as('destination_chat_id'),
        'event_creator.first_name as creator_first_name',
        'event_creator.telegram_user_id as creator_telegram_id',
      ])
      .where('notifications.status', '=', 'pending')
      .where('notifications.remind_at_utc', '<=', dueBeforeForDatabase)
      .where((eb) => eb.or([
        eb.and([eb('notifications.kind', '=', 'agent_task'), eb('notifications.event_id', 'is', null)]),
        eb.and([eb('events.deadline_version', '=', eb.ref('notifications.deadline_version')), eb.or([
          eb('events.status', '=', 'active'),
          eb.and([eb('events.status', '=', 'completed'), eb('notifications.kind', '=', 'readiness_response'), eb('notifications.action_applied', '=', 1)]),
        ])]),
      ]))
      .where((eb) => eb.or([eb('notifications.schedule_id', 'is', null), eb.exists(
        eb.selectFrom('schedules').select('id').whereRef('schedules.id', '=', 'notifications.schedule_id')
          .whereRef('schedules.version', '=', 'notifications.schedule_version').where('schedules.enabled', '=', 1),
      )]))
      .where((eb) => eb.or([eb('notifications.retry_at', 'is', null), eb('notifications.retry_at', '<=', formatDateForDatabase(new Date()))]))
      .where((expression) =>
        expression.or([
          expression.and([
            expression('chats.type', '=', 'group'),
            expression('chats.telegram_chat_id', 'is not', null),
          ]),
          expression.and([
            expression('chats.type', '=', 'personal'),
            expression('personal_owner.telegram_chat_id', 'is not', null),
          ]),
        ]),
      )
      .where((expression) =>
        expression.or([
          expression('notifications.locked_at', 'is', null),
          expression('notifications.locked_at', '<', staleBeforeForDatabase),
        ]),
      )
      .orderBy('notifications.remind_at_utc', 'asc')
      .orderBy('notifications.id', 'asc')
      .limit(1)
      .forUpdate()
      .skipLocked();

    if (!includeAgentTasks) {
      query = query.where('notifications.kind', '!=', 'agent_task');
    }
    if (onlyNotificationIds) {
      query = query.where('notifications.id', 'in', onlyNotificationIds);
    }
    if (processedIds.length > 0) {
      query = query.where('notifications.id', 'not in', processedIds);
    }

    const row = await query.executeTakeFirst();
    if (!row) {
      return undefined;
    }

    // The due cutoff belongs to the cycle; start this lease after acquiring the row.
    const now = new Date();
    const update = await transaction
      .updateTable('notifications')
      .set({
        attempts: sql<number>`attempts + 1`,
        lock_token: claimToken,
        locked_at: now,
        updated_at: now,
      })
      .where('id', '=', row.notification_id)
      .where('status', '=', 'pending')
      .executeTakeFirstOrThrow();

    if (Number(update.numUpdatedRows) !== 1) {
      throw new Error('Notification claim updated an unexpected number of rows');
    }

    if (row.destination_chat_id === null) {
      throw new Error('Claimed notification has no Telegram destination');
    }

    const common = {
      claimToken,
      notificationId: Number(row.notification_id),
      chatId: Number(row.chat_id),
      createdByUserId: Number(row.created_by_user_id), version: Number(row.version),
      scheduleId: row.schedule_id === null ? null : Number(row.schedule_id),
      scheduleVersion: row.schedule_version === null ? null : Number(row.schedule_version),
      scheduledFor: DateTime.fromSQL(row.remind_at_utc, { zone: 'utc' }).toISO()!,
      answer: row.answer === null ? null : Boolean(row.answer),
      eventTitle: row.event_title,
      eventDateFrom: row.date_from,
      eventDateTo: row.date_to,
      eventTime: row.event_time === null ? null : row.event_time.slice(0, 5),
      telegramChatId: Number(row.destination_chat_id),
      createdByName: row.task_owner_name ?? 'Пользователь',
      createdByTelegramId: Number(row.task_owner_telegram_id),
      reminderRecipientTelegramId: Number(row.kind === 'agent_task' ? row.task_owner_telegram_id : row.reminder_recipient_telegram_id ?? row.creator_telegram_id),
      reminderRecipientName: (row.kind === 'agent_task' ? row.task_owner_name : row.reminder_recipient_name ?? row.creator_first_name) ?? 'Пользователь',
      recipientVersion: Number(row.recipient_version),
      timezone: row.timezone,
      chatType: row.chat_type,
      chatTitle: row.chat_title,
      recipientFirstName: row.recipient_first_name,
      recipientPreferences: row.recipient_preferences,
    };
    if (row.kind === 'agent_task') return { ...common, kind: 'agent_task' as const,
      eventId: row.event_id === null ? null : Number(row.event_id), deadlineVersion: Number(row.deadline_version),
      instruction: agentTaskPayloadSchema.parse(decodeJson(row.payload)).instruction };
    return { ...common, kind: row.kind, eventId: Number(row.event_id), deadlineVersion: Number(row.deadline_version) };
  });
}

async function refreshNotificationClaim(
  database: Kysely<Database>,
  notification: ClaimedNotification,
): Promise<boolean> {
  const now = new Date();
  // Check cancellation and ownership atomically, and reserve time for Telegram.
  let query = database
    .updateTable('notifications')
    .set({ locked_at: now, updated_at: now })
    .where('id', '=', notification.notificationId)
    .where('status', '=', 'pending')
    .where('lock_token', '=', notification.claimToken)
    .where('version', '=', notification.version)
    .where((eb) => eb.or([eb('notifications.schedule_id', 'is', null), eb.exists(
      eb.selectFrom('schedules').select('id').whereRef('schedules.id', '=', 'notifications.schedule_id')
        .whereRef('schedules.version', '=', 'notifications.schedule_version').where('enabled', '=', 1),
    )]));
  if (notification.eventId !== null) query = query.where((expression) =>
      expression.exists(
        expression.selectFrom('events')
          .select('events.id')
          .whereRef('events.id', '=', 'notifications.event_id')
          .whereRef('events.deadline_version', '=', 'notifications.deadline_version')
          .where((eb) => notification.kind === 'agent_task'
            ? eb.val(true) : eb('events.recipient_version', '=', notification.recipientVersion))
          .where((eb) => eb.or([
            eb('events.status', '=', 'active'),
            eb.and([eb('events.status', '=', 'completed'), eb('notifications.kind', '=', 'readiness_response'), eb('notifications.action_applied', '=', 1)]),
          ])),
      ),
    );
  const result = await query.executeTakeFirstOrThrow();

  return Number(result.numUpdatedRows) === 1;
}

async function markNotificationSent(
  database: Kysely<Database>,
  notification: ClaimedNotification,
  now: Date,
  status: 'sent' | 'skipped',
): Promise<boolean> {
  const result = await database
    .updateTable('notifications')
    .set({
      status,
      lock_token: null,
      locked_at: null,
      sent_at: status === 'sent' ? now : null,
      last_error: null,
      updated_at: now,
    })
    .where('id', '=', notification.notificationId)
    .where('status', '=', 'pending')
    .where('lock_token', '=', notification.claimToken)
    .executeTakeFirstOrThrow();

  return Number(result.numUpdatedRows) === 1;
}

async function releaseFailedNotification(
  database: Kysely<Database>,
  notification: ClaimedNotification,
  now: Date,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : 'Unknown notification delivery error';

  await database
    .updateTable('notifications')
    .set({
      lock_token: null,
      locked_at: null,
      last_error: message.slice(0, 4_000),
      retry_at: new Date(Date.now() + 15 * 60_000),
      updated_at: now,
    })
    .where('id', '=', notification.notificationId)
    .where('status', '=', 'pending')
    .where('lock_token', '=', notification.claimToken)
    .executeTakeFirstOrThrow();
}

export async function processDueNotifications(
  database: Kysely<Database>,
  options: ProcessDueNotificationsOptions,
): Promise<ProcessDueNotificationsResult> {
  const processedIds: number[] = [];
  const result: ProcessDueNotificationsResult = {
    claimed: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
  };

  while (result.claimed < options.batchSize && !options.signal?.aborted) {
    const notification = await claimDueNotification(
      database,
      options.now,
      options.lockTimeoutMs,
      processedIds,
      options.notificationIds,
      options.includeAgentTasks,
    );
    if (!notification) {
      break;
    }
    processedIds.push(notification.notificationId);
    result.claimed += 1;

    const notificationElapsed = startTimer();
    const scheduledAt = Date.parse(notification.scheduledFor);
    // The batch cutoff can be much earlier than this individual claim.
    const queueDelayMs = Math.max(0, Date.now() - scheduledAt);
    const metrics = () => ({
      notificationId: notification.notificationId,
      kind: notification.kind,
      chatId: notification.chatId,
      eventId: notification.eventId,
      scheduleId: notification.scheduleId,
      queueDelayMs,
      notificationMs: notificationElapsed(),
    });
    const logSkipped = () => options.logger?.info?.({ ...metrics(), status: 'skipped' }, 'Notification processed');
    let outcome: NotificationOutcome;
    try {
      const guard = async () => {
        if (options.signal?.aborted) throw new Error('Worker is stopping');
        if (!await refreshNotificationClaim(database, notification)) throw new StaleAgentTask();
      };
      await guard();
      outcome = await options.run(notification, guard);
    } catch (error) {
      if (error instanceof StaleAgentTask || error instanceof AccessDeniedError) {
        await database.updateTable('notifications').set({ status: 'cancelled', lock_token: null, locked_at: null })
          .where('id', '=', notification.notificationId).where('lock_token', '=', notification.claimToken).execute();
        result.skipped += 1;
        logSkipped();
        continue;
      }
      options.logger?.error(
        {
          ...metrics(),
          status: 'failed',
          ...(error instanceof ModelRequestError ? { reason: error.metrics.reason } : { error }),
          telegramChatId: notification.telegramChatId,
        },
        'Notification processing failed',
      );
      await releaseFailedNotification(database, notification, new Date(), error);
      result.failed += 1;
      continue;
    }

    const finishedAt = new Date();
    const markedSent = await markNotificationSent(database, notification, finishedAt, outcome === 'skipped' ? 'skipped' : 'sent');
    if (markedSent && outcome !== 'skipped') {
      result.sent += 1;
      const sentAtMs = outcome?.sentAtMs ?? finishedAt.getTime();
      options.logger?.info?.({
        ...metrics(), status: 'sent', deliveryDelayMs: Math.max(0, sentAtMs - scheduledAt),
      }, 'Notification processed');
    } else {
      result.skipped += 1;
      logSkipped();
    }
  }

  return result;
}
