import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../../db/types.js';
import type { ConversationMessage } from '../../types/domain.js';
import type { ArchivedMessage, MessageMetadata, SummaryBatch, ThreadMemory } from './ThreadMemory.js';
import { AccessDeniedError, type BotAccess } from '../access/BotAccess.js';

const messageSchema = z.object({ role: z.enum(['user', 'assistant']), content: z.string().min(1).max(65_535) });
export const SUMMARY_BATCH_SIZE = 10;
export const SUMMARY_MAX_LENGTH = 8_000;
export const summarySchema = z.string().trim().min(1).max(SUMMARY_MAX_LENGTH);

function mapMessage(row: {
  id: number; role: 'user' | 'assistant'; content: string; author_name: string | null;
  telegram_message_id: number | null; reply_to_message_id: number | null; created_at: string;
}): ArchivedMessage {
  return { id: Number(row.id), role: row.role, content: row.content, author: row.author_name,
    messageId: row.telegram_message_id === null ? null : Number(row.telegram_message_id),
    replyToMessageId: row.reply_to_message_id === null ? null : Number(row.reply_to_message_id), createdAt: row.created_at };
}

export class MysqlThreadMemory implements ThreadMemory {
  public constructor(private readonly database: Kysely<Database>, private readonly access?: BotAccess) {}

  public async ensure(chatId: number) {
    await this.database.insertInto('threads').values({ chat_id: chatId })
      .onDuplicateKeyUpdate({ chat_id: chatId }).execute();
    if (this.access) {
      const key = await this.access.summaryKey();
      // Invalidate the lease too: a summary generated with old membership cannot be committed.
      await this.database.updateTable('threads').set({ summary: null, summary_cursor: 0,
        summary_access_key: key, summary_version: sql<number>`summary_version + 1`,
        lock_token: null, locked_at: null, retry_at: null, last_error: null })
        .where('chat_id', '=', chatId)
        .where((eb) => eb.or([eb('summary_access_key', 'is', null), eb('summary_access_key', '!=', key)])).execute();
    }
    const row = await this.database.selectFrom('threads').selectAll().where('chat_id', '=', chatId).executeTakeFirstOrThrow();
    return { id: Number(row.id), summary: row.summary, summaryCursor: Number(row.summary_cursor), summaryVersion: Number(row.summary_version) };
  }

  public async append(threadId: number, userId: number | null, rawMessage: ConversationMessage, metadata: MessageMetadata = {}) {
    const message = messageSchema.parse(rawMessage);
    return this.database.transaction().execute(async (transaction) => {
      if (this.access && !await transaction.selectFrom('users').select('id').where('id', '=', userId ?? 0)
        .where(this.access.allowsUser(sql.ref('users.id'))).executeTakeFirst()) throw new AccessDeniedError();
      // Serialize inserts in a thread so a later commit cannot appear behind the summary cursor.
      await transaction.selectFrom('threads').select('id').where('id', '=', threadId).forUpdate().executeTakeFirstOrThrow();
      let insertion = transaction.insertInto('conversation_messages').values({
        user_id: userId, thread_id: threadId, role: message.role, content: message.content,
        telegram_message_id: metadata.messageId ?? null,
        reply_to_message_id: metadata.replyToMessageId ?? null, author_name: metadata.authorName ?? null,
      });
      if (message.role === 'assistant') insertion = insertion.onDuplicateKeyUpdate({ content: message.content });
      else insertion = insertion.ignore();
      return Number((await insertion.executeTakeFirstOrThrow()).numInsertedOrUpdatedRows) > 0;
    });
  }

  public async read(threadId: number, limit: number, beforeId?: number, excludeMessageId?: number) {
    let query = this.database.selectFrom('conversation_messages').selectAll().where('thread_id', '=', threadId);
    if (this.access) query = query.where(this.access.allowsUser(sql.ref('conversation_messages.user_id')));
    if (beforeId !== undefined) query = query.where('id', '<', beforeId);
    if (excludeMessageId !== undefined) query = query.where((eb) => eb.or([
      eb('telegram_message_id', 'is', null), eb('telegram_message_id', '!=', excludeMessageId),
    ]));
    return (await query.orderBy('id', 'desc').limit(limit).execute()).reverse().map(mapMessage);
  }

  public async claimSummary(recentLimit: number, leaseMs: number): Promise<SummaryBatch | null> {
    return this.database.transaction().setIsolationLevel('repeatable read').execute(async (transaction) => {
      // Membership, eligibility and the batch must come from the same snapshot.
      const accessKey = await this.access?.summaryKey(transaction);
      const currentAccess = accessKey === undefined ? sql<boolean>`true`
        : sql<boolean>`coalesce(threads.summary_access_key = ${accessKey}, false)`;
      const now = Date.now();
      const expired = new Date(now - leaseMs).toISOString().slice(0, 23).replace('T', ' ');
      const due = new Date(now).toISOString().slice(0, 23).replace('T', ' ');
      const available = transaction.selectFrom('threads')
        .where((eb) => eb.or([eb.not(currentAccess), eb('locked_at', 'is', null), eb('locked_at', '<', expired)]))
        .where((eb) => eb.or([eb.not(currentAccess), eb('retry_at', 'is', null), eb('retry_at', '<=', due)]));
      const candidates = available.select(['id', 'summary_version', 'summary_cursor'])
        .where(sql<boolean>`exists (select 1 from conversation_messages m
          where m.thread_id = threads.id and m.id > (case when ${currentAccess} then threads.summary_cursor else 0 end)
          and ${this.access ? this.access.allowsUser(sql.ref('m.user_id')) : sql<boolean>`true`}
          order by m.id limit 1 offset ${recentLimit + SUMMARY_BATCH_SIZE - 1})`)
        .orderBy('updated_at').orderBy('id').limit(1);

      // A locking scan would also lock every idle thread. Recheck the lease and
      // cursor by primary key, skipping candidates taken since the snapshot.
      let row;
      for (let offset = 0; !row; offset++) {
        const candidate = await candidates.offset(offset).executeTakeFirst();
        if (!candidate) return null;
        row = await available.selectAll().where('id', '=', candidate.id)
          .where('summary_version', '=', candidate.summary_version)
          .where('summary_cursor', '=', candidate.summary_cursor)
          .forUpdate().skipLocked().executeTakeFirst();
      }
      const token = randomUUID();
      const sameAccess = accessKey === undefined || row.summary_access_key === accessKey;
      const summary = sameAccess ? row.summary : null;
      const summaryCursor = sameAccess ? Number(row.summary_cursor) : 0;
      const summaryVersion = Number(row.summary_version) + (sameAccess ? 0 : 1);
      let query = transaction.selectFrom('conversation_messages').selectAll()
        .where('thread_id', '=', row.id).where('id', '>', summaryCursor)
        .orderBy('id').limit(SUMMARY_BATCH_SIZE);
      if (this.access) query = query.where(this.access.allowsUser(sql.ref('conversation_messages.user_id')));
      const messages = await query.execute();
      await transaction.updateTable('threads').set({ lock_token: token, locked_at: new Date(),
        summary, summary_cursor: summaryCursor, summary_version: summaryVersion,
        summary_access_key: accessKey ?? row.summary_access_key, retry_at: null, last_error: null })
        .where('id', '=', row.id).execute();
      return { id: Number(row.id), summary, summaryCursor,
        summaryVersion, token, messages: messages.map(mapMessage), accessKey };
    });
  }

  public async completeSummary(batch: SummaryBatch, rawSummary: string) {
    if (this.access && batch.accessKey !== await this.access.summaryKey()) return false;
    const summary = summarySchema.parse(rawSummary);
    const cursor = batch.messages.at(-1)?.id;
    if (!cursor) throw new Error('Cannot summarize an empty batch');
    const result = await this.database.updateTable('threads').set({
      summary, summary_cursor: cursor, summary_version: batch.summaryVersion + 1,
      lock_token: null, locked_at: null, retry_at: null, last_error: null, updated_at: new Date(),
    }).where('id', '=', batch.id).where('lock_token', '=', batch.token)
      .where('summary_version', '=', batch.summaryVersion).where('summary_cursor', '=', batch.summaryCursor).executeTakeFirstOrThrow();
    return Number(result.numUpdatedRows) === 1;
  }

  public async failSummary(batch: SummaryBatch) {
    await this.database.updateTable('threads').set({ lock_token: null, locked_at: null,
      retry_at: new Date(Date.now() + 15 * 60_000), last_error: 'Summary generation failed', updated_at: new Date(),
    }).where('id', '=', batch.id).where('lock_token', '=', batch.token).execute();
  }
}
