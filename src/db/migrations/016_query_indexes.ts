import { sql, type Kysely } from 'kysely';

// MySQL commits each ALTER independently of the Kysely migration record.
async function hasIndex(database: Kysely<unknown>, table: string, index: string) {
  const result = await sql`select 1 from information_schema.statistics
    where table_schema = database() and table_name = ${table} and index_name = ${index}
    limit 1`.execute(database);
  return result.rows.length > 0;
}

export async function up(database: Kysely<unknown>): Promise<void> {
  // Keep the notification changes in one atomic ALTER. The dispatch order is
  // (remind_at_utc, id) even when multiple jobs share the same timestamp.
  if (!await hasIndex(database, 'notifications', 'notifications_chat_status_id_idx')) {
    await sql`alter table notifications
      drop index notifications_dispatch_idx,
      add index notifications_dispatch_idx (status, remind_at_utc, id, locked_at),
      add index notifications_chat_status_id_idx (chat_id, status, id),
      add index notifications_chat_message_idx (chat_id, telegram_message_id),
      add index notifications_schedule_status_idx (schedule_id, status, schedule_version, remind_at_utc)
    `.execute(database);
  }
  if (!await hasIndex(database, 'threads', 'threads_summary_order_idx')) {
    await sql`alter table threads add index threads_summary_order_idx (updated_at, id)`.execute(database);
  }
}

export async function down(database: Kysely<unknown>): Promise<void> {
  if (await hasIndex(database, 'threads', 'threads_summary_order_idx')) {
    await sql`alter table threads drop index threads_summary_order_idx`.execute(database);
  }
  if (await hasIndex(database, 'notifications', 'notifications_chat_status_id_idx')) {
    await sql`alter table notifications
      drop index notifications_schedule_status_idx,
      drop index notifications_chat_message_idx,
      drop index notifications_chat_status_id_idx,
      drop index notifications_dispatch_idx,
      add index notifications_dispatch_idx (status, remind_at_utc, locked_at)
    `.execute(database);
  }
}
