import { SqliteDatabase } from './sqliteDriver';

export interface Migration {
  version: number;
  name: string;
  upSql: string;
}

/**
 * Versioned SQLite schema migrations.
 * All sensitive JSON blobs are stored encrypted (`*_enc`) via LocalPayloadCrypto (AES-256-GCM).
 * All user data rows strictly include `owner_uid` for multi-user isolation.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial_hybrid_offline_schema',
    upSql: `
      CREATE TABLE IF NOT EXISTS local_tasks (
        id TEXT PRIMARY KEY,
        owner_uid TEXT NOT NULL,
        month_year TEXT NOT NULL,
        task_number INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'Draft Ready',
        sync_status TEXT NOT NULL DEFAULT 'synced',
        local_revision INTEGER NOT NULL DEFAULT 1,
        base_revision INTEGER NOT NULL DEFAULT 0,
        server_revision INTEGER NOT NULL DEFAULT 0,
        base_updated_at_ms INTEGER NOT NULL DEFAULT 0,
        server_updated_at_ms INTEGER NOT NULL DEFAULT 0,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        payload_enc TEXT NOT NULL,
        base_payload_enc TEXT,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_local_tasks_owner_month
        ON local_tasks (owner_uid, month_year, is_deleted, task_number);

      CREATE INDEX IF NOT EXISTS idx_local_tasks_owner_sync
        ON local_tasks (owner_uid, sync_status);

      CREATE TABLE IF NOT EXISTS local_accounts (
        id TEXT PRIMARY KEY,
        owner_uid TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'synced',
        is_deleted INTEGER NOT NULL DEFAULT 0,
        payload_enc TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_local_accounts_owner
        ON local_accounts (owner_uid, is_deleted);

      CREATE TABLE IF NOT EXISTS local_statuses (
        id TEXT PRIMARY KEY,
        owner_uid TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'synced',
        is_deleted INTEGER NOT NULL DEFAULT 0,
        payload_enc TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_local_statuses_owner
        ON local_statuses (owner_uid, is_deleted);

      CREATE TABLE IF NOT EXISTS local_categories (
        id TEXT PRIMARY KEY,
        owner_uid TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'synced',
        is_deleted INTEGER NOT NULL DEFAULT 0,
        payload_enc TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_local_categories_owner
        ON local_categories (owner_uid, is_deleted);

      CREATE TABLE IF NOT EXISTS sync_queue (
        op_id TEXT PRIMARY KEY,
        owner_uid TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        op_type TEXT NOT NULL,
        payload_enc TEXT NOT NULL,
        base_revision INTEGER NOT NULL DEFAULT 0,
        base_updated_at_ms INTEGER NOT NULL DEFAULT 0,
        base_payload_enc TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at_ms INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        lease_token TEXT,
        lease_expires_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sync_queue_owner_status_order
        ON sync_queue (owner_uid, status, next_retry_at_ms, created_at_ms);

      CREATE INDEX IF NOT EXISTS idx_sync_queue_entity
        ON sync_queue (owner_uid, entity_type, entity_id, status);

      CREATE TABLE IF NOT EXISTS sync_metadata (
        owner_uid TEXT NOT NULL,
        meta_key TEXT NOT NULL,
        meta_value TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (owner_uid, meta_key)
      );

      CREATE TABLE IF NOT EXISTS conflict_records (
        conflict_id TEXT PRIMARY KEY,
        owner_uid TEXT NOT NULL,
        entity_type TEXT NOT NULL DEFAULT 'task',
        entity_id TEXT NOT NULL,
        op_id TEXT NOT NULL,
        conflict_type TEXT NOT NULL DEFAULT 'edit_edit',
        base_revision INTEGER NOT NULL DEFAULT 0,
        local_revision INTEGER NOT NULL DEFAULT 0,
        server_revision INTEGER NOT NULL DEFAULT 0,
        base_payload_enc TEXT,
        local_payload_enc TEXT NOT NULL,
        server_payload_enc TEXT,
        changed_fields_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'open',
        resolution_strategy TEXT,
        created_at_ms INTEGER NOT NULL,
        resolved_at_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_conflict_records_owner_status
        ON conflict_records (owner_uid, status, created_at_ms);

      CREATE TABLE IF NOT EXISTS local_user_profiles (
        uid TEXT PRIMARY KEY,
        profile_enc TEXT NOT NULL,
        last_online_auth_at_ms INTEGER NOT NULL,
        offline_expires_at_ms INTEGER NOT NULL,
        has_synced_data INTEGER NOT NULL DEFAULT 0,
        offline_enabled INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
    `,
  },
];

export function runMigrations(db: SqliteDatabase): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at_ms INTEGER NOT NULL
    );
  `);

  const appliedRows = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
    .all<{ version: number }>();
  const appliedVersions = new Set(appliedRows.map((r) => Number(r.version)));

  let latestVersion = 0;
  for (const migration of MIGRATIONS) {
    if (appliedVersions.has(migration.version)) {
      latestVersion = Math.max(latestVersion, migration.version);
      continue;
    }

    db.transaction(() => {
      db.exec(migration.upSql);
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?)'
      ).run(migration.version, migration.name, Date.now());
    });

    latestVersion = Math.max(latestVersion, migration.version);
  }

  return latestVersion;
}
