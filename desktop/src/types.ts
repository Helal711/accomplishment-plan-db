/**
 * Shared IPC contracts between the Electron Main Process (trusted SQLite & safeStorage)
 * and the React Renderer Process (via minimal contextBridge preload API).
 */

export type LocalSyncState = 'synced' | 'pending' | 'syncing' | 'failed' | 'conflict';

export type SyncQueueOpType =
  | 'task_create'
  | 'task_update'
  | 'task_delete'
  | 'task_quick_status'
  | 'account_create'
  | 'account_update'
  | 'account_delete'
  | 'status_create'
  | 'status_delete'
  | 'category_create'
  | 'category_update'
  | 'category_delete';

export type SyncQueueStatus = 'pending' | 'processing' | 'synced' | 'failed' | 'conflict';

export interface LocalTaskRecord {
  id: string;
  ownerUid: string;
  monthYear: string;
  taskNumber: number;
  status: string;
  syncStatus: LocalSyncState;
  localRevision: number;
  baseRevision: number;
  serverRevision: number;
  baseUpdatedAtMs: number;
  serverUpdatedAtMs: number;
  isDeleted: boolean;
  payload: Record<string, unknown>;
  basePayload: Record<string, unknown> | null;
  updatedAtMs: number;
}

export interface LocalMasterRecord {
  id: string;
  ownerUid: string;
  syncStatus: LocalSyncState;
  isDeleted: boolean;
  payload: Record<string, unknown>;
  updatedAtMs: number;
}

export interface SyncQueueItem {
  opId: string;
  ownerUid: string;
  entityType: 'task' | 'account' | 'status' | 'category';
  entityId: string;
  opType: SyncQueueOpType;
  payload: Record<string, unknown>;
  baseRevision: number;
  baseUpdatedAtMs: number;
  basePayload: Record<string, unknown> | null;
  status: SyncQueueStatus;
  attempts: number;
  nextRetryAtMs: number;
  lastError: string | null;
  leaseToken: string | null;
  leaseExpiresAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ConflictRecord {
  conflictId: string;
  ownerUid: string;
  entityType: 'task';
  entityId: string;
  opId: string;
  conflictType: 'edit_edit' | 'delete_modify';
  baseRevision: number;
  localRevision: number;
  serverRevision: number;
  basePayload: Record<string, unknown> | null;
  localPayload: Record<string, unknown>;
  serverPayload: Record<string, unknown> | null;
  changedFields: string[];
  status: 'open' | 'resolved';
  resolutionStrategy: 'keep_local' | 'keep_server' | 'keep_both' | null;
  createdAtMs: number;
  resolvedAtMs: number | null;
}

export interface OfflineUserProfile {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  lastOnlineAuthAtMs: number;
  offlineExpiresAtMs: number;
  hasSyncedData: boolean;
  offlineEnabled: boolean;
}

export interface SyncStatusSummary {
  ownerUid: string;
  pendingCount: number;
  failedCount: number;
  conflictCount: number;
  lastSyncedAtMs: number | null;
  lastError: string | null;
  encryptionActive: boolean;
  encryptionBackend: 'electron_safe_storage_dpapi' | 'ephemeral_test_key';
}

export interface SessionUnlockResult {
  allowed: boolean;
  reason?: string;
  profile?: OfflineUserProfile;
}

export interface LogoutCheckResult {
  pendingCount: number;
  failedCount: number;
  conflictCount: number;
}
