import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Kysely } from 'kysely';
import { Migrator, type MigrationProvider } from 'kysely/migration';
import { loadConfig } from '../config/config.js';
import { createLogger } from '../logger.js';
import { createDatabase } from './connection.js';
import * as initialMigration from './migrations/001_initial.js';
import * as userProfileMigration from './migrations/002_user_profile.js';
import * as notificationsMigration from './migrations/003_notifications.js';
import * as eventCompletionMigration from './migrations/004_event_completion.js';
import * as userPreferencesMigration from './migrations/005_user_preferences.js';
import * as sharedCalendarsMigration from './migrations/006_shared_calendars.js';
import * as agentWorkflowsMigration from './migrations/007_agent_workflows.js';
import * as threadMemoryMigration from './migrations/008_thread_memory.js';
import * as reminderRecipientMigration from './migrations/009_reminder_recipient.js';
import * as schedulerMoodsMigration from './migrations/010_scheduler_moods.js';
import * as notesMigration from './migrations/011_notes.js';
import * as botAccessMigration from './migrations/012_bot_access.js';
import * as memorySubjectsMigration from './migrations/013_memory_subjects.js';
import * as reviewedThreadMemoryMigration from './migrations/014_reviewed_thread_memory.js';
import * as reviewedThreadMemoryCursorMigration from './migrations/015_reviewed_thread_memory_cursor.js';
import * as queryIndexesMigration from './migrations/016_query_indexes.js';
import type { Database } from './types.js';

const migrationProvider: MigrationProvider = {
  getMigrations: () =>
    Promise.resolve({
      '001_initial': initialMigration,
      '002_user_profile': userProfileMigration,
      '003_notifications': notificationsMigration,
      '004_event_completion': eventCompletionMigration,
      '005_user_preferences': userPreferencesMigration,
      '006_shared_calendars': sharedCalendarsMigration,
      '007_agent_workflows': agentWorkflowsMigration,
      '008_thread_memory': threadMemoryMigration,
      '009_reminder_recipient': reminderRecipientMigration,
      '010_scheduler_moods': schedulerMoodsMigration,
      '011_notes': notesMigration,
      '012_bot_access': botAccessMigration,
      '013_memory_subjects': memorySubjectsMigration,
      '014_reviewed_thread_memory': reviewedThreadMemoryMigration,
      '015_reviewed_thread_memory_cursor': reviewedThreadMemoryCursorMigration,
      '016_query_indexes': queryIndexesMigration,
    }),
};

export async function migrateToLatest(database: Kysely<Database>): Promise<void> {
  const migrator = new Migrator({
    db: database,
    provider: migrationProvider,
  });

  const { error, results } = await migrator.migrateToLatest();

  for (const result of results ?? []) {
    if (result.status === 'Error') {
      const causeMessage = error instanceof Error ? `: ${error.message}` : '';
      throw new Error(`Migration ${result.migrationName} failed${causeMessage}`, {
        cause: error,
      });
    }
  }

  if (error) {
    throw error instanceof Error ? error : new Error('Migration failed', { cause: error });
  }
}

async function runFromCommandLine(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const database = createDatabase(config.database);

  try {
    await migrateToLatest(database);
    logger.info('Database migrations completed');
  } finally {
    await database.destroy();
  }
}

const currentFile = fileURLToPath(import.meta.url);
const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : null;

if (entryFile === currentFile) {
  void runFromCommandLine().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
