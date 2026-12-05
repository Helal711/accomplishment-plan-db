import crypto from 'node:crypto';
import path from 'node:path';
import { openSqliteDatabase, SqliteDatabase } from './sqliteDriver';
import { runMigrations } from './migrations';
import { LocalPayloadCrypto, SafeStorageLike } from '../security/localCrypto';
import {
  ConflictRecord,
  LocalMasterRecord,
  LocalSyncState,
  LocalTaskRecord,
  LogoutCheckResult,
  OfflineUserProfile,
  SessionUnlockResult,
  SyncQueueItem,
  SyncQueueOpType,
  SyncStatusSummary,
} from '../types';

export const DEFAULT_OFFLINE_ACCESS_MAX_AGE_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface RawTaskRow {
  id: string;
  owner_uid: string;
  month_year: string;
  task_number: number;
  status: string;
  sync_status: LocalSyncState;
  local_revision: number;
  base_revision: number;
  server_revision: number;
  base_updated_at_ms: number;
  server_updated_at_ms: number;
  is_deleted: number;
  payload_enc: string;
  base_payload_enc: string | null;
  updated_at_ms: number;
}

interface RawMasterRow {
  id: string;
  owner_uid: string;
  sync_status: LocalSyncState;
  is_deleted: number;
  payload_enc: string;
  updated_at_ms: number;
}

interface RawQueueRow {
  op_id: string;
  owner_uid: string;
  entity_type: 'task' | 'account' | 'status' | 'category';
  entity_id: string;
  op_type: SyncQueueOpType;
  payload_enc: string;
  base_revision: number;
  base_updated_at_ms: number;
  base_payload_enc: string | null;
  status: 'pending' | 'processing' | 'synced' | 'failed' | 'conflict';
  attempts: number;
  next_retry_at_ms: number;
  last_error: string | null;
  lease_token: string | null;
  lease_expires_at_ms: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface RawConflictRow {
  conflict_id: string;
  owner_uid: string;
  entity_type: 'task';
  entity_id: string;
  op_id: string;
  conflict_type: 'edit_edit' | 'delete_modify';
  base_revision: number;
  local_revision: number;
  server_revision: number;
  base_payload_enc: string | null;
  local_payload_enc: string;
  server_payload_enc: string | null;
  changed_fields_json: string;
  status: 'open' | 'resolved';
  resolution_strategy: 'keep_local' | 'keep_server' | 'keep_both' | null;
  created_at_ms: number;
  resolved_at_ms: number | null;
}

interface RawProfileRow {
  uid: string;
  profile_enc: string;
  last_online_auth_at_ms: number;
  offline_expires_at_ms: number;
  has_synced_data: number;
  offline_enabled: number;
  updated_at_ms: number;
}

export function generateFirestoreLikeId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(20);
  let id = '';
  for (let i = 0; i < 20; i += 1) {
    id += chars[bytes[i] % chars.length];
  }
  return id;
}

export class DesktopLocalStore {
  public readonly dbPath: string;
  public readonly schemaVersion: number;
  private readonly db: SqliteDatabase;
  private readonly crypto: LocalPayloadCrypto;
  private readonly offlineMaxAgeDays: number;

  constructor(options: {
    userDataDir: string;
    dbFileName?: string;
    safeStorage?: SafeStorageLike;
    allowTestFallback?: boolean;
    testKeyMaterial?: Buffer;
    offlineMaxAgeDays?: number;
  }) {
    const fileName = options.dbFileName || 'accomplishment-plan-db.sqlite';
    const resolvedBase = path.resolve(options.userDataDir);
    const resolvedDbPath = path.resolve(resolvedBase, fileName);
    if (!resolvedDbPath.startsWith(resolvedBase + path.sep)) {
      throw new Error('Invalid database path outside userData directory.');
    }

    this.offlineMaxAgeDays =
      options.offlineMaxAgeDays && options.offlineMaxAgeDays > 0
        ? options.offlineMaxAgeDays
        : DEFAULT_OFFLINE_ACCESS_MAX_AGE_DAYS;

    this.crypto = LocalPayloadCrypto.initialize({
      userDataDir: resolvedBase,
      safeStorage: options.safeStorage,
      allowTestFallback: options.allowTestFallback,
      testKeyMaterial: options.testKeyMaterial,
    });

    this.dbPath = resolvedDbPath;
    this.db = openSqliteDatabase(this.dbPath);
    this.schemaVersion = runMigrations(this.db);

    // Recover any sync operations interrupted by a prior application crash
    this.recoverStaleLeases(Date.now(), true);
  }

  get driverName(): string {
    return this.db.driverName;
  }

  get encryptionBackend(): 'electron_safe_storage_dpapi' | 'ephemeral_test_key' {
    return this.crypto.backend;
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------------------
  // Crash Recovery & Sync Queue Leasing
  // ---------------------------------------------------------------------------

  recoverStaleLeases(nowMs: number = Date.now(), forceAllOnStartup: boolean = false): number {
    return this.db.transaction(() => {
      const result = forceAllOnStartup
        ? this.db
            .prepare(
              `UPDATE sync_queue
               SET status = 'pending', lease_token = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
               WHERE status = 'processing'`
            )
            .run(nowMs)
        : this.db
            .prepare(
              `UPDATE sync_queue
               SET status = 'pending', lease_token = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
               WHERE status = 'processing' AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?)`
            )
            .run(nowMs, nowMs);

      if (forceAllOnStartup) {
        this.db
          .prepare(
            `UPDATE local_tasks SET sync_status = 'pending', updated_at_ms = ? WHERE sync_status = 'syncing'`
          )
          .run(nowMs);
      }

      return Number(result.changes || 0);
    });
  }

  // ---------------------------------------------------------------------------
  // Offline Authentication & User Isolation Policy
  // ---------------------------------------------------------------------------

  recordOnlineLogin(
    profile: { uid: string; email: string | null; displayName: string | null; photoURL: string | null },
    nowMs: number = Date.now()
  ): OfflineUserProfile {
    const expiresAt = nowMs + this.offlineMaxAgeDays * MS_PER_DAY;
    const existing = this.db
      .prepare('SELECT * FROM local_user_profiles WHERE uid = ?')
      .get<RawProfileRow>(profile.uid);

    const hasSyncedData = existing ? existing.has_synced_data === 1 : false;
    const enc = this.crypto.encryptJson({
      uid: profile.uid,
      email: profile.email,
      displayName: profile.displayName,
      photoURL: profile.photoURL,
    });

    this.db
      .prepare(
        `INSERT INTO local_user_profiles
           (uid, profile_enc, last_online_auth_at_ms, offline_expires_at_ms, has_synced_data, offline_enabled, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(uid) DO UPDATE SET
           profile_enc = excluded.profile_enc,
           last_online_auth_at_ms = excluded.last_online_auth_at_ms,
           offline_expires_at_ms = excluded.offline_expires_at_ms,
           offline_enabled = 1,
           updated_at_ms = excluded.updated_at_ms`
      )
      .run(profile.uid, enc, nowMs, expiresAt, hasSyncedData ? 1 : 0, nowMs);

    return {
      uid: profile.uid,
      email: profile.email,
      displayName: profile.displayName,
      photoURL: profile.photoURL,
      lastOnlineAuthAtMs: nowMs,
      offlineExpiresAtMs: expiresAt,
      hasSyncedData,
      offlineEnabled: true,
    };
  }

  markUserHasSyncedData(uid: string, nowMs: number = Date.now()): void {
    this.db
      .prepare(
        `UPDATE local_user_profiles SET has_synced_data = 1, updated_at_ms = ? WHERE uid = ?`
      )
      .run(nowMs, uid);
    this.setSyncMetadata(uid, 'last_synced_at_ms', String(nowMs), nowMs);
  }

  getOfflineUnlockEligibility(nowMs: number = Date.now()): SessionUnlockResult {
    const row = this.db
      .prepare(
        `SELECT * FROM local_user_profiles
         WHERE offline_enabled = 1
         ORDER BY last_online_auth_at_ms DESC
         LIMIT 1`
      )
      .get<RawProfileRow>();

    if (!row) {
      return {
        allowed: false,
        reason: 'No previously authenticated desktop session is available for offline access. Please sign in online first.',
      };
    }

    if (row.has_synced_data !== 1) {
      return {
        allowed: false,
        reason: 'Offline access requires at least one completed online synchronization before disconnecting.',
      };
    }

    if (nowMs > row.offline_expires_at_ms) {
      return {
        allowed: false,
        reason: `Offline access window (${this.offlineMaxAgeDays} days) has expired. Please reconnect and sign in online to re-verify your account.`,
      };
    }

    const decoded = this.crypto.decryptJson<{
      uid: string;
      email: string | null;
      displayName: string | null;
      photoURL: string | null;
    }>(row.profile_enc);

    if (!decoded || decoded.uid !== row.uid) {
      return {
        allowed: false,
        reason: 'Cached offline profile failed integrity verification. Please sign in online.',
      };
    }

    return {
      allowed: true,
      profile: {
        uid: decoded.uid,
        email: decoded.email,
        displayName: decoded.displayName,
        photoURL: decoded.photoURL,
        lastOnlineAuthAtMs: row.last_online_auth_at_ms,
        offlineExpiresAtMs: row.offline_expires_at_ms,
        hasSyncedData: true,
        offlineEnabled: true,
      },
    };
  }

  checkLogoutStatus(ownerUid: string): LogoutCheckResult {
    const counts = this.getQueueAndConflictCounts(ownerUid);
    return {
      pendingCount: counts.pendingCount,
      failedCount: counts.failedCount,
      conflictCount: counts.conflictCount,
    };
  }

  /**
   * Protects user-specific data on sign-out:
   * - Always disables offline auto-unlock so the next user must authenticate online.
   * - If `purgeLocalCache` is true, removes all local records for this ownerUid.
   * - If `purgeLocalCache` is false, keeps encrypted records strictly scoped to `ownerUid`
   *   so unacknowledged offline edits are never lost and cannot be viewed by any other user.
   */
  handleUserLogout(ownerUid: string, purgeLocalCache: boolean, nowMs: number = Date.now()): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE local_user_profiles SET offline_enabled = 0, updated_at_ms = ? WHERE uid = ?`
        )
        .run(nowMs, ownerUid);

      if (purgeLocalCache) {
        this.db.prepare('DELETE FROM local_tasks WHERE owner_uid = ?').run(ownerUid);
        this.db.prepare('DELETE FROM local_accounts WHERE owner_uid = ?').run(ownerUid);
        this.db.prepare('DELETE FROM local_statuses WHERE owner_uid = ?').run(ownerUid);
        this.db.prepare('DELETE FROM local_categories WHERE owner_uid = ?').run(ownerUid);
        this.db.prepare('DELETE FROM sync_queue WHERE owner_uid = ?').run(ownerUid);
        this.db.prepare('DELETE FROM sync_metadata WHERE owner_uid = ?').run(ownerUid);
        this.db.prepare('DELETE FROM conflict_records WHERE owner_uid = ?').run(ownerUid);
        this.db.prepare('DELETE FROM local_user_profiles WHERE uid = ?').run(ownerUid);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Local-First Tasks CRUD (ownerUid isolated, preserves unknown fields)
  // ---------------------------------------------------------------------------

  listTasks(ownerUid: string, monthYear: string): LocalTaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM local_tasks
         WHERE owner_uid = ? AND month_year = ? AND is_deleted = 0
         ORDER BY task_number ASC, updated_at_ms ASC, id ASC`
      )
      .all<RawTaskRow>(ownerUid, monthYear);

    return rows.map((row) => this.mapTaskRow(row));
  }

  getTaskById(ownerUid: string, taskId: string): LocalTaskRecord | null {
    const row = this.db
      .prepare('SELECT * FROM local_tasks WHERE id = ? AND owner_uid = ? AND is_deleted = 0')
      .get<RawTaskRow>(taskId, ownerUid);
    return row ? this.mapTaskRow(row) : null;
  }

  getNextLocalTaskNumber(ownerUid: string, monthYear: string): number {
    const row = this.db
      .prepare(
        `SELECT MAX(task_number) as max_num
         FROM local_tasks
         WHERE owner_uid = ? AND month_year = ? AND is_deleted = 0`
      )
      .get<{ max_num: number | null }>(ownerUid, monthYear);
    const maxNum = row && typeof row.max_num === 'number' ? row.max_num : 0;
    return maxNum + 1;
  }

  createTaskLocal(
    ownerUid: string,
    taskPayload: Record<string, unknown>,
    nowMs: number = Date.now()
  ): { task: LocalTaskRecord; opId: string } {
    return this.db.transaction(() => {
      const monthYear = String(taskPayload.monthYear || '').trim();
      if (!monthYear) {
        throw new Error('monthYear is required to create a task.');
      }

      const taskId =
        typeof taskPayload.id === 'string' && taskPayload.id.trim().length > 0
          ? taskPayload.id.trim()
          : generateFirestoreLikeId();

      const nextNum = this.getNextLocalTaskNumber(ownerUid, monthYear);
      const taskNumber =
        typeof taskPayload.taskNumber === 'number' &&
        Number.isInteger(taskPayload.taskNumber) &&
        taskPayload.taskNumber >= nextNum
          ? taskPayload.taskNumber
          : nextNum;

      const status = String(taskPayload.status || 'Draft Ready');
      const fullPayload: Record<string, unknown> = {
        ...taskPayload,
        id: taskId,
        ownerUid,
        monthYear,
        taskNumber,
        status,
        syncRevision: 1,
      };

      const opId = crypto.randomUUID();
      const payloadEnc = this.crypto.encryptJson(fullPayload);

      this.db
        .prepare(
          `INSERT INTO local_tasks
            (id, owner_uid, month_year, task_number, status, sync_status,
             local_revision, base_revision, server_revision,
             base_updated_at_ms, server_updated_at_ms,
             is_deleted, payload_enc, base_payload_enc, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, 'pending', 1, 0, 0, 0, 0, 0, ?, NULL, ?)`
        )
        .run(taskId, ownerUid, monthYear, taskNumber, status, payloadEnc, nowMs);

      this.db
        .prepare(
          `INSERT INTO sync_queue
            (op_id, owner_uid, entity_type, entity_id, op_type, payload_enc,
             base_revision, base_updated_at_ms, base_payload_enc,
             status, attempts, next_retry_at_ms, last_error,
             lease_token, lease_expires_at_ms, created_at_ms, updated_at_ms)
           VALUES (?, ?, 'task', ?, 'task_create', ?, 0, 0, NULL, 'pending', 0, 0, NULL, NULL, NULL, ?, ?)`
        )
        .run(opId, ownerUid, taskId, payloadEnc, nowMs, nowMs);

      const saved = this.getTaskById(ownerUid, taskId);
      if (!saved) {
        throw new Error('Failed to load newly created local task.');
      }
      return { task: saved, opId };
    });
  }

  updateTaskLocal(
    ownerUid: string,
    taskId: string,
    updates: Record<string, unknown>,
    opType: 'task_update' | 'task_quick_status' = 'task_update',
    nowMs: number = Date.now()
  ): { task: LocalTaskRecord; opId: string } {
    return this.db.transaction(() => {
      const existingRow = this.db
        .prepare('SELECT * FROM local_tasks WHERE id = ? AND owner_uid = ? AND is_deleted = 0')
        .get<RawTaskRow>(taskId, ownerUid);

      if (!existingRow) {
        throw new Error('Task not found in local database for current user.');
      }

      const existingPayload = this.crypto.decryptJson<Record<string, unknown>>(existingRow.payload_enc) || {};
      const { id: _id, ownerUid: _owner, ...safeUpdates } = updates;
      const mergedPayload: Record<string, unknown> = {
        ...existingPayload,
        ...safeUpdates,
        id: taskId,
        ownerUid,
      };

      const nextLocalRev = existingRow.local_revision + 1;
      mergedPayload.syncRevision = nextLocalRev;

      const monthYear = String(mergedPayload.monthYear || existingRow.month_year);
      const taskNumber =
        typeof mergedPayload.taskNumber === 'number' && Number.isFinite(mergedPayload.taskNumber)
          ? mergedPayload.taskNumber
          : existingRow.task_number;
      const status = String(mergedPayload.status || existingRow.status);

      const payloadEnc = this.crypto.encryptJson(mergedPayload);
      const opId = crypto.randomUUID();

      // Update local task state immediately (local-first); never mark Synced yet
      this.db
        .prepare(
          `UPDATE local_tasks
           SET month_year = ?, task_number = ?, status = ?, sync_status = 'pending',
               local_revision = ?, payload_enc = ?, updated_at_ms = ?
           WHERE id = ? AND owner_uid = ?`
        )
        .run(monthYear, taskNumber, status, nextLocalRev, payloadEnc, nowMs, taskId, ownerUid);

      // Enqueue sync operation referencing the original synced base revision/payload for conflict detection
      this.db
        .prepare(
          `INSERT INTO sync_queue
            (op_id, owner_uid, entity_type, entity_id, op_type, payload_enc,
             base_revision, base_updated_at_ms, base_payload_enc,
             status, attempts, next_retry_at_ms, last_error,
             lease_token, lease_expires_at_ms, created_at_ms, updated_at_ms)
           VALUES (?, ?, 'task', ?, ?, ?, ?, ?, ?, 'pending', 0, 0, NULL, NULL, NULL, ?, ?)`
        )
        .run(
          opId,
          ownerUid,
          taskId,
          opType,
          payloadEnc,
          existingRow.base_revision,
          existingRow.base_updated_at_ms,
          existingRow.base_payload_enc,
          nowMs,
          nowMs
        );

      const saved = this.getTaskById(ownerUid, taskId);
      if (!saved) {
        throw new Error('Failed to load updated local task.');
      }
      return { task: saved, opId };
    });
  }

  deleteTaskLocal(
    ownerUid: string,
    taskId: string,
    monthYearHint?: string,
    nowMs: number = Date.now()
  ): { opId: string | null } {
    return this.db.transaction(() => {
      const existingRow = this.db
        .prepare('SELECT * FROM local_tasks WHERE id = ? AND owner_uid = ?')
        .get<RawTaskRow>(taskId, ownerUid);

      if (!existingRow) {
        return { opId: null };
      }

      const monthYear = monthYearHint || existingRow.month_year;

      // Soft-delete locally and renumber remaining local tasks in the same month sequentially
      this.db
        .prepare(
          `UPDATE local_tasks SET is_deleted = 1, sync_status = 'pending', updated_at_ms = ?
           WHERE id = ? AND owner_uid = ?`
        )
        .run(nowMs, taskId, ownerUid);

      const remaining = this.db
        .prepare(
          `SELECT id, payload_enc, task_number FROM local_tasks
           WHERE owner_uid = ? AND month_year = ? AND is_deleted = 0
           ORDER BY task_number ASC, updated_at_ms ASC, id ASC`
        )
        .all<{ id: string; payload_enc: string; task_number: number }>(ownerUid, monthYear);

      remaining.forEach((row, idx) => {
        const expectedNum = idx + 1;
        if (row.task_number !== expectedNum) {
          const decoded = this.crypto.decryptJson<Record<string, unknown>>(row.payload_enc) || {};
          decoded.taskNumber = expectedNum;
          const reEnc = this.crypto.encryptJson(decoded);
          this.db
            .prepare(
              `UPDATE local_tasks SET task_number = ?, payload_enc = ?, updated_at_ms = ?
               WHERE id = ? AND owner_uid = ?`
            )
            .run(expectedNum, reEnc, nowMs, row.id, ownerUid);
        }
      });

      // If this task was created offline and NEVER synced to Firestore yet, we can cancel its pending local ops cleanly
      const neverSynced = existingRow.server_revision === 0 && existingRow.base_revision === 0;
      if (neverSynced) {
        this.db
          .prepare(
            `DELETE FROM sync_queue
             WHERE owner_uid = ? AND entity_type = 'task' AND entity_id = ? AND status IN ('pending', 'failed')`
          )
          .run(ownerUid, taskId);
        this.db
          .prepare('DELETE FROM local_tasks WHERE id = ? AND owner_uid = ?')
          .run(taskId, ownerUid);
        return { opId: null };
      }

      const opId = crypto.randomUUID();
      const deletePayloadEnc = this.crypto.encryptJson({
        id: taskId,
        ownerUid,
        monthYear,
      });

      this.db
        .prepare(
          `INSERT INTO sync_queue
            (op_id, owner_uid, entity_type, entity_id, op_type, payload_enc,
             base_revision, base_updated_at_ms, base_payload_enc,
             status, attempts, next_retry_at_ms, last_error,
             lease_token, lease_expires_at_ms, created_at_ms, updated_at_ms)
           VALUES (?, ?, 'task', ?, 'task_delete', ?, ?, ?, ?, 'pending', 0, 0, NULL, NULL, NULL, ?, ?)`
        )
        .run(
          opId,
          ownerUid,
          taskId,
          deletePayloadEnc,
          existingRow.base_revision,
          existingRow.base_updated_at_ms,
          existingRow.base_payload_enc,
          nowMs,
          nowMs
        );

      return { opId };
    });
  }

  /**
   * Reconciles a live Firestore snapshot for (ownerUid, monthYear) into local_tasks.
   * NEVER overwrites rows that have local pending/syncing/failed/conflict changes.
   * Preserves all unknown/future fields stored inside each server document payload.
   */
  upsertRemoteTasksSnapshot(
    ownerUid: string,
    monthYear: string,
    remoteTasks: Array<{
      id: string;
      taskNumber: number;
      status: string;
      serverRevision: number;
      serverUpdatedAtMs: number;
      payload: Record<string, unknown>;
    }>,
    nowMs: number = Date.now()
  ): void {
    this.db.transaction(() => {
      const existingRows = this.db
        .prepare('SELECT * FROM local_tasks WHERE owner_uid = ? AND month_year = ?')
        .all<RawTaskRow>(ownerUid, monthYear);

      const existingMap = new Map<string, RawTaskRow>();
      for (const row of existingRows) {
        existingMap.set(row.id, row);
      }

      const remoteIds = new Set<string>();

      for (const remote of remoteTasks) {
        remoteIds.add(remote.id);
        const existing = existingMap.get(remote.id);

        // Protect unacknowledged local edits or open conflicts from silent overwrite!
        if (
          existing &&
          (existing.sync_status === 'pending' ||
            existing.sync_status === 'syncing' ||
            existing.sync_status === 'failed' ||
            existing.sync_status === 'conflict')
        ) {
          this.db
            .prepare(
              `UPDATE local_tasks SET server_revision = ?, server_updated_at_ms = ?
               WHERE id = ? AND owner_uid = ?`
            )
            .run(remote.serverRevision, remote.serverUpdatedAtMs, remote.id, ownerUid);
          continue;
        }

        const payloadEnc = this.crypto.encryptJson(remote.payload);
        this.db
          .prepare(
            `INSERT INTO local_tasks
              (id, owner_uid, month_year, task_number, status, sync_status,
               local_revision, base_revision, server_revision,
               base_updated_at_ms, server_updated_at_ms,
               is_deleted, payload_enc, base_payload_enc, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, 'synced', ?, ?, ?, ?, ?, 0, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               month_year = excluded.month_year,
               task_number = excluded.task_number,
               status = excluded.status,
               sync_status = 'synced',
               local_revision = excluded.local_revision,
               base_revision = excluded.base_revision,
               server_revision = excluded.server_revision,
               base_updated_at_ms = excluded.base_updated_at_ms,
               server_updated_at_ms = excluded.server_updated_at_ms,
               is_deleted = 0,
               payload_enc = excluded.payload_enc,
               base_payload_enc = excluded.base_payload_enc,
               updated_at_ms = excluded.updated_at_ms`
          )
          .run(
            remote.id,
            ownerUid,
            monthYear,
            remote.taskNumber,
            remote.status,
            remote.serverRevision,
            remote.serverRevision,
            remote.serverRevision,
            remote.serverUpdatedAtMs,
            remote.serverUpdatedAtMs,
            payloadEnc,
            payloadEnc,
            nowMs
          );
      }

      // Remove clean locally-synced tasks that no longer exist on the server for this month
      for (const existing of existingRows) {
        if (!remoteIds.has(existing.id) && existing.sync_status === 'synced') {
          this.db
            .prepare('DELETE FROM local_tasks WHERE id = ? AND owner_uid = ?')
            .run(existing.id, ownerUid);
        }
      }

      this.markUserHasSyncedData(ownerUid, nowMs);
    });
  }

  // ---------------------------------------------------------------------------
  // Master Lists (Accounts, Statuses, Categories) — ownerUid isolated
  // ---------------------------------------------------------------------------

  private getMasterTable(entity: 'account' | 'status' | 'category'): string {
    switch (entity) {
      case 'account':
        return 'local_accounts';
      case 'status':
        return 'local_statuses';
      case 'category':
        return 'local_categories';
    }
  }

  listMasterRecords(
    ownerUid: string,
    entity: 'account' | 'status' | 'category'
  ): LocalMasterRecord[] {
    const table = this.getMasterTable(entity);
    const rows = this.db
      .prepare(`SELECT * FROM ${table} WHERE owner_uid = ? AND is_deleted = 0 ORDER BY updated_at_ms ASC`)
      .all<RawMasterRow>(ownerUid);

    return rows.map((row) => ({
      id: row.id,
      ownerUid: row.owner_uid,
      syncStatus: row.sync_status,
      isDeleted: row.is_deleted === 1,
      payload: this.crypto.decryptJson<Record<string, unknown>>(row.payload_enc) || {},
      updatedAtMs: row.updated_at_ms,
    }));
  }

  upsertRemoteMasterSnapshot(
    ownerUid: string,
    entity: 'account' | 'status' | 'category',
    records: Array<{ id: string; payload: Record<string, unknown> }>,
    nowMs: number = Date.now()
  ): void {
    const table = this.getMasterTable(entity);
    this.db.transaction(() => {
      const existingRows = this.db
        .prepare(`SELECT * FROM ${table} WHERE owner_uid = ?`)
        .all<RawMasterRow>(ownerUid);
      const existingMap = new Map(existingRows.map((r) => [r.id, r]));
      const remoteIds = new Set<string>();

      for (const rec of records) {
        remoteIds.add(rec.id);
        const existing = existingMap.get(rec.id);
        if (existing && existing.sync_status !== 'synced') {
          continue;
        }
        const payloadEnc = this.crypto.encryptJson(rec.payload);
        this.db
          .prepare(
            `INSERT INTO ${table} (id, owner_uid, sync_status, is_deleted, payload_enc, updated_at_ms)
             VALUES (?, ?, 'synced', 0, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               sync_status = 'synced',
               is_deleted = 0,
               payload_enc = excluded.payload_enc,
               updated_at_ms = excluded.updated_at_ms`
          )
          .run(rec.id, ownerUid, payloadEnc, nowMs);
      }

      for (const existing of existingRows) {
        if (!remoteIds.has(existing.id) && existing.sync_status === 'synced') {
          this.db
            .prepare(`DELETE FROM ${table} WHERE id = ? AND owner_uid = ?`)
            .run(existing.id, ownerUid);
        }
      }
    });
  }

  mutateMasterLocal(
    ownerUid: string,
    entity: 'account' | 'status' | 'category',
    action: 'create' | 'update' | 'delete',
    idOrEmpty: string,
    payload: Record<string, unknown>,
    nowMs: number = Date.now()
  ): { id: string; opId: string | null } {
    const table = this.getMasterTable(entity);
    const opType = `${entity}_${action}` as SyncQueueOpType;

    return this.db.transaction(() => {
      const id = action === 'create' ? idOrEmpty || generateFirestoreLikeId() : idOrEmpty;
      if (!id) throw new Error(`Missing ${entity} ID.`);

      if (action === 'delete') {
        const existing = this.db
          .prepare(`SELECT * FROM ${table} WHERE id = ? AND owner_uid = ?`)
          .get<RawMasterRow>(id, ownerUid);
        if (!existing) return { id, opId: null };

        this.db
          .prepare(`UPDATE ${table} SET is_deleted = 1, sync_status = 'pending', updated_at_ms = ? WHERE id = ? AND owner_uid = ?`)
          .run(nowMs, id, ownerUid);

        const opId = crypto.randomUUID();
        const enc = this.crypto.encryptJson({ id, ownerUid });
        this.db
          .prepare(
            `INSERT INTO sync_queue
              (op_id, owner_uid, entity_type, entity_id, op_type, payload_enc,
               base_revision, base_updated_at_ms, base_payload_enc,
               status, attempts, next_retry_at_ms, last_error,
               lease_token, lease_expires_at_ms, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, 0, 0, NULL, 'pending', 0, 0, NULL, NULL, NULL, ?, ?)`
          )
          .run(opId, ownerUid, entity, id, opType, enc, nowMs, nowMs);
        return { id, opId };
      }

      let merged: Record<string, unknown> = { ...payload, id, ownerUid };
      if (action === 'update') {
        const existing = this.db
          .prepare(`SELECT * FROM ${table} WHERE id = ? AND owner_uid = ?`)
          .get<RawMasterRow>(id, ownerUid);
        const existingPayload = existing
          ? this.crypto.decryptJson<Record<string, unknown>>(existing.payload_enc) || {}
          : {};
        merged = { ...existingPayload, ...payload, id, ownerUid };
      }

      const enc = this.crypto.encryptJson(merged);
      this.db
        .prepare(
          `INSERT INTO ${table} (id, owner_uid, sync_status, is_deleted, payload_enc, updated_at_ms)
           VALUES (?, ?, 'pending', 0, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             sync_status = 'pending',
             is_deleted = 0,
             payload_enc = excluded.payload_enc,
             updated_at_ms = excluded.updated_at_ms`
        )
        .run(id, ownerUid, enc, nowMs);

      const opId = crypto.randomUUID();
      this.db
        .prepare(
          `INSERT INTO sync_queue
            (op_id, owner_uid, entity_type, entity_id, op_type, payload_enc,
             base_revision, base_updated_at_ms, base_payload_enc,
             status, attempts, next_retry_at_ms, last_error,
             lease_token, lease_expires_at_ms, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, NULL, 'pending', 0, 0, NULL, NULL, NULL, ?, ?)`
        )
        .run(opId, ownerUid, entity, id, opType, enc, nowMs, nowMs);

      return { id, opId };
    });
  }

  // ---------------------------------------------------------------------------
  // Sync Queue Operations (Single-Flight Leasing, Backoff, Ack, Deduplication)
  // ---------------------------------------------------------------------------

  listQueueItems(ownerUid: string): SyncQueueItem[] {
    const rows = this.db
      .prepare('SELECT * FROM sync_queue WHERE owner_uid = ? ORDER BY created_at_ms ASC')
      .all<RawQueueRow>(ownerUid);
    return rows.map((row) => this.mapQueueRow(row));
  }

  /**
   * Atomically claims the next eligible pending/failed queue operation for `ownerUid`.
   * - Enforces FIFO dependency ordering per entity (never processes a newer op if an earlier op
   *   for the same entity is processing or in conflict).
   * - Respects exponential backoff `next_retry_at_ms` unless `ignoreBackoff` is true (manual Sync Now).
   */
  claimNextQueueOp(
    ownerUid: string,
    leaseToken: string,
    leaseTtlMs: number = 30_000,
    ignoreBackoff: boolean = false,
    nowMs: number = Date.now()
  ): SyncQueueItem | null {
    return this.db.transaction(() => {
      // First release any expired leases
      this.recoverStaleLeases(nowMs, false);

      const candidates = this.db
        .prepare(
          `SELECT * FROM sync_queue
           WHERE owner_uid = ?
             AND status IN ('pending', 'failed')
             AND (? = 1 OR next_retry_at_ms <= ?)
           ORDER BY created_at_ms ASC`
        )
        .all<RawQueueRow>(ownerUid, ignoreBackoff ? 1 : 0, nowMs);

      for (const candidate of candidates) {
        // Ensure no earlier unresolved/processing/conflict op exists for this exact entity
        const blocker = this.db
          .prepare(
            `SELECT op_id FROM sync_queue
             WHERE owner_uid = ? AND entity_type = ? AND entity_id = ?
               AND (
                 status IN ('processing', 'conflict')
                 OR (status IN ('pending', 'failed') AND created_at_ms < ?)
               )
             LIMIT 1`
          )
          .get<{ op_id: string }>(
            ownerUid,
            candidate.entity_type,
            candidate.entity_id,
            candidate.created_at_ms
          );

        if (blocker) {
          continue;
        }

        const leaseExpires = nowMs + leaseTtlMs;
        const updated = this.db
          .prepare(
            `UPDATE sync_queue
             SET status = 'processing', lease_token = ?, lease_expires_at_ms = ?, updated_at_ms = ?
             WHERE op_id = ? AND owner_uid = ? AND status IN ('pending', 'failed')`
          )
          .run(leaseToken, leaseExpires, nowMs, candidate.op_id, ownerUid);

        if (Number(updated.changes || 0) === 1) {
          if (candidate.entity_type === 'task') {
            this.db
              .prepare(
                `UPDATE local_tasks SET sync_status = 'syncing', updated_at_ms = ?
                 WHERE id = ? AND owner_uid = ? AND sync_status != 'conflict'`
              )
              .run(nowMs, candidate.entity_id, ownerUid);
          }

          const claimed = this.db
            .prepare('SELECT * FROM sync_queue WHERE op_id = ? AND owner_uid = ?')
            .get<RawQueueRow>(candidate.op_id, ownerUid);
          return claimed ? this.mapQueueRow(claimed) : null;
        }
      }

      return null;
    });
  }

  /**
   * Marks an operation as Synced ONLY after verified Firestore server acknowledgement.
   * Updates local task revision/baseline metadata if no newer pending local edits remain.
   */
  markQueueOpSynced(
    ownerUid: string,
    opId: string,
    leaseToken: string,
    ack: {
      serverRevision?: number;
      serverUpdatedAtMs?: number;
      serverTaskNumber?: number;
      serverPayload?: Record<string, unknown> | null;
      deletedOnServer?: boolean;
    },
    nowMs: number = Date.now()
  ): void {
    this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM sync_queue WHERE op_id = ? AND owner_uid = ?')
        .get<RawQueueRow>(opId, ownerUid);

      if (!row) return;
      if (row.lease_token && row.lease_token !== leaseToken) {
        throw new Error('Lease token mismatch while acknowledging sync operation.');
      }

      this.db
        .prepare(
          `UPDATE sync_queue
           SET status = 'synced', last_error = NULL, lease_token = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
           WHERE op_id = ? AND owner_uid = ?`
        )
        .run(nowMs, opId, ownerUid);

      const remainingOps = this.db
        .prepare(
          `SELECT COUNT(*) as cnt FROM sync_queue
           WHERE owner_uid = ? AND entity_type = ? AND entity_id = ?
             AND status IN ('pending', 'processing', 'failed', 'conflict')`
        )
        .get<{ cnt: number }>(ownerUid, row.entity_type, row.entity_id);
      const hasMoreOps = (remainingOps?.cnt || 0) > 0;

      if (row.entity_type === 'task') {
        if (ack.deletedOnServer) {
          this.db
            .prepare('DELETE FROM local_tasks WHERE id = ? AND owner_uid = ?')
            .run(row.entity_id, ownerUid);
        } else {
          const serverRev = ack.serverRevision ?? Math.max(row.base_revision + 1, 1);
          const serverUpdatedMs = ack.serverUpdatedAtMs ?? nowMs;
          const serverEnc = ack.serverPayload ? this.crypto.encryptJson(ack.serverPayload) : row.payload_enc;

          if (hasMoreOps) {
            // Another newer local edit is queued behind this one: advance base revision/payload so the next op diffs cleanly
            this.db
              .prepare(
                `UPDATE local_tasks
                 SET base_revision = ?, server_revision = ?,
                     base_updated_at_ms = ?, server_updated_at_ms = ?,
                     base_payload_enc = ?, sync_status = 'pending', updated_at_ms = ?
                 WHERE id = ? AND owner_uid = ?`
              )
              .run(serverRev, serverRev, serverUpdatedMs, serverUpdatedMs, serverEnc, nowMs, row.entity_id, ownerUid);

            this.db
              .prepare(
                `UPDATE sync_queue
                 SET base_revision = ?, base_updated_at_ms = ?, base_payload_enc = ?
                 WHERE owner_uid = ? AND entity_type = 'task' AND entity_id = ? AND status IN ('pending', 'failed')`
              )
              .run(serverRev, serverUpdatedMs, serverEnc, ownerUid, row.entity_id);
          } else {
            const taskNumUpdate =
              typeof ack.serverTaskNumber === 'number' && ack.serverTaskNumber > 0
                ? ack.serverTaskNumber
                : null;
            this.db
              .prepare(
                `UPDATE local_tasks
                 SET sync_status = 'synced',
                     task_number = COALESCE(?, task_number),
                     local_revision = ?, base_revision = ?, server_revision = ?,
                     base_updated_at_ms = ?, server_updated_at_ms = ?,
                     payload_enc = ?, base_payload_enc = ?, updated_at_ms = ?
                 WHERE id = ? AND owner_uid = ?`
              )
              .run(
                taskNumUpdate,
                serverRev,
                serverRev,
                serverRev,
                serverUpdatedMs,
                serverUpdatedMs,
                serverEnc,
                serverEnc,
                nowMs,
                row.entity_id,
                ownerUid
              );
          }
        }
      } else {
        const table = this.getMasterTable(row.entity_type);
        if (ack.deletedOnServer) {
          this.db
            .prepare(`DELETE FROM ${table} WHERE id = ? AND owner_uid = ?`)
            .run(row.entity_id, ownerUid);
        } else if (!hasMoreOps) {
          this.db
            .prepare(`UPDATE ${table} SET sync_status = 'synced', updated_at_ms = ? WHERE id = ? AND owner_uid = ?`)
            .run(nowMs, row.entity_id, ownerUid);
        }
      }

      this.markUserHasSyncedData(ownerUid, nowMs);
      this.setSyncMetadata(ownerUid, 'last_error', '', nowMs);
    });
  }

  /**
   * Marks an operation as failed with exponential backoff while strictly preserving the local change.
   */
  markQueueOpFailed(
    ownerUid: string,
    opId: string,
    leaseToken: string,
    errorMessage: string,
    backoffMs: number,
    nowMs: number = Date.now()
  ): void {
    this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM sync_queue WHERE op_id = ? AND owner_uid = ?')
        .get<RawQueueRow>(opId, ownerUid);
      if (!row) return;
      if (row.lease_token && row.lease_token !== leaseToken) return;

      const nextAttempts = row.attempts + 1;
      const nextRetryAt = nowMs + Math.max(0, backoffMs);

      this.db
        .prepare(
          `UPDATE sync_queue
           SET status = 'failed', attempts = ?, next_retry_at_ms = ?, last_error = ?,
               lease_token = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
           WHERE op_id = ? AND owner_uid = ?`
        )
        .run(nextAttempts, nextRetryAt, errorMessage, nowMs, opId, ownerUid);

      if (row.entity_type === 'task') {
        this.db
          .prepare(
            `UPDATE local_tasks SET sync_status = 'failed', updated_at_ms = ?
             WHERE id = ? AND owner_uid = ? AND sync_status != 'conflict'`
          )
          .run(nowMs, row.entity_id, ownerUid);
      }

      this.setSyncMetadata(ownerUid, 'last_error', errorMessage, nowMs);
    });
  }

  // ---------------------------------------------------------------------------
  // Conflict Detection Persistence & Manual Resolution Workflows
  // ---------------------------------------------------------------------------

  recordConflict(
    ownerUid: string,
    input: {
      entityId: string;
      opId: string;
      leaseToken: string;
      conflictType: 'edit_edit' | 'delete_modify';
      baseRevision: number;
      localRevision: number;
      serverRevision: number;
      basePayload: Record<string, unknown> | null;
      localPayload: Record<string, unknown>;
      serverPayload: Record<string, unknown> | null;
      changedFields: string[];
    },
    nowMs: number = Date.now()
  ): ConflictRecord {
    return this.db.transaction(() => {
      const conflictId = crypto.randomUUID();
      const baseEnc = input.basePayload ? this.crypto.encryptJson(input.basePayload) : null;
      const localEnc = this.crypto.encryptJson(input.localPayload);
      const serverEnc = input.serverPayload ? this.crypto.encryptJson(input.serverPayload) : null;

      this.db
        .prepare(
          `INSERT INTO conflict_records
            (conflict_id, owner_uid, entity_type, entity_id, op_id, conflict_type,
             base_revision, local_revision, server_revision,
             base_payload_enc, local_payload_enc, server_payload_enc,
             changed_fields_json, status, resolution_strategy, created_at_ms, resolved_at_ms)
           VALUES (?, ?, 'task', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, NULL)`
        )
        .run(
          conflictId,
          ownerUid,
          input.entityId,
          input.opId,
          input.conflictType,
          input.baseRevision,
          input.localRevision,
          input.serverRevision,
          baseEnc,
          localEnc,
          serverEnc,
          JSON.stringify(input.changedFields),
          nowMs
        );

      this.db
        .prepare(
          `UPDATE sync_queue
           SET status = 'conflict', last_error = 'Conflict requires manual review',
               lease_token = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
           WHERE op_id = ? AND owner_uid = ?`
        )
        .run(nowMs, input.opId, ownerUid);

      this.db
        .prepare(
          `UPDATE local_tasks
           SET sync_status = 'conflict', server_revision = ?, updated_at_ms = ?
           WHERE id = ? AND owner_uid = ?`
        )
        .run(input.serverRevision, nowMs, input.entityId, ownerUid);

      const saved = this.db
        .prepare('SELECT * FROM conflict_records WHERE conflict_id = ? AND owner_uid = ?')
        .get<RawConflictRow>(conflictId, ownerUid);
      if (!saved) {
        throw new Error('Failed to store conflict record.');
      }
      return this.mapConflictRow(saved);
    });
  }

  listOpenConflicts(ownerUid: string): ConflictRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM conflict_records
         WHERE owner_uid = ? AND status = 'open'
         ORDER BY created_at_ms ASC`
      )
      .all<RawConflictRow>(ownerUid);
    return rows.map((row) => this.mapConflictRow(row));
  }

  resolveConflict(
    ownerUid: string,
    conflictId: string,
    strategy: 'keep_local' | 'keep_server' | 'keep_both',
    nowMs: number = Date.now()
  ): { resolvedConflict: ConflictRecord; createdCopyTaskId?: string } {
    return this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM conflict_records WHERE conflict_id = ? AND owner_uid = ? AND status = ?')
        .get<RawConflictRow>(conflictId, ownerUid, 'open');

      if (!row) {
        throw new Error('Open conflict record not found for current user.');
      }

      const localPayload = this.crypto.decryptJson<Record<string, unknown>>(row.local_payload_enc) || {};
      const serverPayload = this.crypto.decryptJson<Record<string, unknown>>(row.server_payload_enc);
      const serverUpdatedAtMs =
        typeof serverPayload?.updatedAtMs === 'number'
          ? (serverPayload.updatedAtMs as number)
          : nowMs;

      let createdCopyTaskId: string | undefined;

      if (strategy === 'keep_local') {
        const nextLocalRev = Math.max(row.local_revision, row.server_revision) + 1;
        const mergedLocal: Record<string, unknown> = {
          ...localPayload,
          id: row.entity_id,
          ownerUid,
          syncRevision: nextLocalRev,
        };
        const localEnc = this.crypto.encryptJson(mergedLocal);
        const newBaseEnc = serverPayload ? this.crypto.encryptJson(serverPayload) : null;
        const opType: SyncQueueOpType =
          row.conflict_type === 'delete_modify' ? 'task_create' : 'task_update';

        this.db
          .prepare(
            `UPDATE local_tasks
             SET sync_status = 'pending', is_deleted = 0,
                 local_revision = ?, base_revision = ?, server_revision = ?,
                 base_updated_at_ms = ?, server_updated_at_ms = ?,
                 payload_enc = ?, base_payload_enc = ?, updated_at_ms = ?
             WHERE id = ? AND owner_uid = ?`
          )
          .run(
            nextLocalRev,
            row.server_revision,
            row.server_revision,
            serverUpdatedAtMs,
            serverUpdatedAtMs,
            localEnc,
            newBaseEnc,
            nowMs,
            row.entity_id,
            ownerUid
          );

        this.db
          .prepare(
            `UPDATE sync_queue
             SET op_type = ?, payload_enc = ?,
                 base_revision = ?, base_updated_at_ms = ?, base_payload_enc = ?,
                 status = 'pending', attempts = 0, next_retry_at_ms = 0, last_error = NULL,
                 lease_token = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
             WHERE op_id = ? AND owner_uid = ?`
          )
          .run(
            opType,
            localEnc,
            row.server_revision,
            serverUpdatedAtMs,
            newBaseEnc,
            nowMs,
            row.op_id,
            ownerUid
          );
      } else if (strategy === 'keep_server') {
        // Supersede conflicting queue item(s) for this entity
        this.db
          .prepare(
            `UPDATE sync_queue
             SET status = 'synced', last_error = 'Superseded by server version during conflict resolution',
                 lease_token = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
             WHERE op_id = ? AND owner_uid = ?`
          )
          .run(nowMs, row.op_id, ownerUid);

        if (row.conflict_type === 'delete_modify' || !serverPayload) {
          this.db
            .prepare('DELETE FROM local_tasks WHERE id = ? AND owner_uid = ?')
            .run(row.entity_id, ownerUid);
        } else {
          const serverEnc = this.crypto.encryptJson(serverPayload);
          this.db
            .prepare(
              `UPDATE local_tasks
               SET month_year = ?, task_number = ?, status = ?, sync_status = 'synced',
                   is_deleted = 0, local_revision = ?, base_revision = ?, server_revision = ?,
                   base_updated_at_ms = ?, server_updated_at_ms = ?,
                   payload_enc = ?, base_payload_enc = ?, updated_at_ms = ?
               WHERE id = ? AND owner_uid = ?`
            )
            .run(
              String(serverPayload.monthYear || ''),
              Number(serverPayload.taskNumber || 0),
              String(serverPayload.status || 'Draft Ready'),
              row.server_revision,
              row.server_revision,
              row.server_revision,
              serverUpdatedAtMs,
              serverUpdatedAtMs,
              serverEnc,
              serverEnc,
              nowMs,
              row.entity_id,
              ownerUid
            );
        }
      } else if (strategy === 'keep_both') {
        // 1. Apply server version cleanly to original task ID (or remove if server deleted it)
        this.db
          .prepare(
            `UPDATE sync_queue
             SET status = 'synced', last_error = 'Resolved as keep_both (local saved as separate copy)',
                 lease_token = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
             WHERE op_id = ? AND owner_uid = ?`
          )
          .run(nowMs, row.op_id, ownerUid);

        if (serverPayload) {
          const serverEnc = this.crypto.encryptJson(serverPayload);
          this.db
            .prepare(
              `UPDATE local_tasks
               SET month_year = ?, task_number = ?, status = ?, sync_status = 'synced',
                   is_deleted = 0, local_revision = ?, base_revision = ?, server_revision = ?,
                   base_updated_at_ms = ?, server_updated_at_ms = ?,
                   payload_enc = ?, base_payload_enc = ?, updated_at_ms = ?
               WHERE id = ? AND owner_uid = ?`
            )
            .run(
              String(serverPayload.monthYear || ''),
              Number(serverPayload.taskNumber || 0),
              String(serverPayload.status || 'Draft Ready'),
              row.server_revision,
              row.server_revision,
              row.server_revision,
              serverUpdatedAtMs,
              serverUpdatedAtMs,
              serverEnc,
              serverEnc,
              nowMs,
              row.entity_id,
              ownerUid
            );
        } else {
          this.db
            .prepare('DELETE FROM local_tasks WHERE id = ? AND owner_uid = ?')
            .run(row.entity_id, ownerUid);
        }

        // 2. Create a brand-new task from the local version so zero work is lost
        const copyDescription = `${String(localPayload.description || 'Untitled Task')} (Desktop Copy)`;
        const { id: _oldId, taskNumber: _oldNum, ...restLocal } = localPayload;
        const created = this.createTaskLocal(
          ownerUid,
          {
            ...restLocal,
            description: copyDescription,
          },
          nowMs + 1
        );
        createdCopyTaskId = created.task.id;
      }

      this.db
        .prepare(
          `UPDATE conflict_records
           SET status = 'resolved', resolution_strategy = ?, resolved_at_ms = ?
           WHERE conflict_id = ? AND owner_uid = ?`
        )
        .run(strategy, nowMs, conflictId, ownerUid);

      const resolvedRow = this.db
        .prepare('SELECT * FROM conflict_records WHERE conflict_id = ? AND owner_uid = ?')
        .get<RawConflictRow>(conflictId, ownerUid);

      return {
        resolvedConflict: this.mapConflictRow(resolvedRow!),
        createdCopyTaskId,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Sync Metadata & Status Summary
  // ---------------------------------------------------------------------------

  setSyncMetadata(ownerUid: string, key: string, value: string, nowMs: number = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO sync_metadata (owner_uid, meta_key, meta_value, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(owner_uid, meta_key) DO UPDATE SET
           meta_value = excluded.meta_value,
           updated_at_ms = excluded.updated_at_ms`
      )
      .run(ownerUid, key, value, nowMs);
  }

  getSyncMetadata(ownerUid: string, key: string): string | null {
    const row = this.db
      .prepare('SELECT meta_value FROM sync_metadata WHERE owner_uid = ? AND meta_key = ?')
      .get<{ meta_value: string }>(ownerUid, key);
    return row ? row.meta_value : null;
  }

  getSyncStatusSummary(ownerUid: string): SyncStatusSummary {
    const counts = this.getQueueAndConflictCounts(ownerUid);
    const lastSyncedRaw = this.getSyncMetadata(ownerUid, 'last_synced_at_ms');
    const lastErrorRaw = this.getSyncMetadata(ownerUid, 'last_error');

    return {
      ownerUid,
      pendingCount: counts.pendingCount,
      failedCount: counts.failedCount,
      conflictCount: counts.conflictCount,
      lastSyncedAtMs: lastSyncedRaw ? Number(lastSyncedRaw) || null : null,
      lastError: lastErrorRaw && lastErrorRaw.trim().length > 0 ? lastErrorRaw : null,
      encryptionActive: true,
      encryptionBackend: this.crypto.backend,
    };
  }

  private getQueueAndConflictCounts(ownerUid: string): {
    pendingCount: number;
    failedCount: number;
    conflictCount: number;
  } {
    const pendingRow = this.db
      .prepare(
        `SELECT COUNT(*) as cnt FROM sync_queue
         WHERE owner_uid = ? AND status IN ('pending', 'processing')`
      )
      .get<{ cnt: number }>(ownerUid);

    const failedRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM sync_queue WHERE owner_uid = ? AND status = 'failed'`)
      .get<{ cnt: number }>(ownerUid);

    const conflictRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM conflict_records WHERE owner_uid = ? AND status = 'open'`)
      .get<{ cnt: number }>(ownerUid);

    return {
      pendingCount: Number(pendingRow?.cnt || 0),
      failedCount: Number(failedRow?.cnt || 0),
      conflictCount: Number(conflictRow?.cnt || 0),
    };
  }

  // ---------------------------------------------------------------------------
  // Row Mappers
  // ---------------------------------------------------------------------------

  private mapTaskRow(row: RawTaskRow): LocalTaskRecord {
    return {
      id: row.id,
      ownerUid: row.owner_uid,
      monthYear: row.month_year,
      taskNumber: row.task_number,
      status: row.status,
      syncStatus: row.sync_status,
      localRevision: row.local_revision,
      baseRevision: row.base_revision,
      serverRevision: row.server_revision,
      baseUpdatedAtMs: row.base_updated_at_ms,
      serverUpdatedAtMs: row.server_updated_at_ms,
      isDeleted: row.is_deleted === 1,
      payload: this.crypto.decryptJson<Record<string, unknown>>(row.payload_enc) || {},
      basePayload: this.crypto.decryptJson<Record<string, unknown>>(row.base_payload_enc),
      updatedAtMs: row.updated_at_ms,
    };
  }

  private mapQueueRow(row: RawQueueRow): SyncQueueItem {
    return {
      opId: row.op_id,
      ownerUid: row.owner_uid,
      entityType: row.entity_type,
      entityId: row.entity_id,
      opType: row.op_type,
      payload: this.crypto.decryptJson<Record<string, unknown>>(row.payload_enc) || {},
      baseRevision: row.base_revision,
      baseUpdatedAtMs: row.base_updated_at_ms,
      basePayload: this.crypto.decryptJson<Record<string, unknown>>(row.base_payload_enc),
      status: row.status,
      attempts: row.attempts,
      nextRetryAtMs: row.next_retry_at_ms,
      lastError: row.last_error,
      leaseToken: row.lease_token,
      leaseExpiresAtMs: row.lease_expires_at_ms,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
    };
  }

  private mapConflictRow(row: RawConflictRow): ConflictRecord {
    let changedFields: string[] = [];
    try {
      const parsed = JSON.parse(row.changed_fields_json);
      if (Array.isArray(parsed)) {
        changedFields = parsed.map((v) => String(v));
      }
    } catch {
      changedFields = [];
    }

    return {
      conflictId: row.conflict_id,
      ownerUid: row.owner_uid,
      entityType: row.entity_type,
      entityId: row.entity_id,
      opId: row.op_id,
      conflictType: row.conflict_type,
      baseRevision: row.base_revision,
      localRevision: row.local_revision,
      serverRevision: row.server_revision,
      basePayload: this.crypto.decryptJson<Record<string, unknown>>(row.base_payload_enc),
      localPayload: this.crypto.decryptJson<Record<string, unknown>>(row.local_payload_enc) || {},
      serverPayload: this.crypto.decryptJson<Record<string, unknown>>(row.server_payload_enc),
      changedFields,
      status: row.status,
      resolutionStrategy: row.resolution_strategy,
      createdAtMs: row.created_at_ms,
      resolvedAtMs: row.resolved_at_ms,
    };
  }
}
