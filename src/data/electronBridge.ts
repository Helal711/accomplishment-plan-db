/**
 * Typed bridge for the preload-exposed Electron Desktop API (`window.electronDesktopAPI`).
 * In the Web App (GitHub Pages / browser / Android WebView), `window.electronDesktopAPI`
 * is undefined and ZERO Electron or SQLite code is loaded or executed.
 */

export type DesktopSyncState = 'synced' | 'pending' | 'syncing' | 'failed' | 'conflict';

export type DesktopSyncQueueOpType =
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

export interface DesktopLocalTaskRecord {
  id: string;
  ownerUid: string;
  monthYear: string;
  taskNumber: number;
  status: string;
  syncStatus: DesktopSyncState;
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

export interface DesktopLocalMasterRecord {
  id: string;
  ownerUid: string;
  syncStatus: DesktopSyncState;
  isDeleted: boolean;
  payload: Record<string, unknown>;
  updatedAtMs: number;
}

export interface DesktopSyncQueueItem {
  opId: string;
  ownerUid: string;
  entityType: 'task' | 'account' | 'status' | 'category';
  entityId: string;
  opType: DesktopSyncQueueOpType;
  payload: Record<string, unknown>;
  baseRevision: number;
  baseUpdatedAtMs: number;
  basePayload: Record<string, unknown> | null;
  status: 'pending' | 'processing' | 'synced' | 'failed' | 'conflict';
  attempts: number;
  nextRetryAtMs: number;
  lastError: string | null;
  leaseToken: string | null;
  leaseExpiresAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface DesktopConflictRecord {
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

export interface DesktopOfflineUserProfile {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  lastOnlineAuthAtMs: number;
  offlineExpiresAtMs: number;
  hasSyncedData: boolean;
  offlineEnabled: boolean;
}

export interface DesktopSyncStatusSummary {
  ownerUid: string;
  pendingCount: number;
  failedCount: number;
  conflictCount: number;
  lastSyncedAtMs: number | null;
  lastError: string | null;
  encryptionActive: boolean;
  encryptionBackend: 'electron_safe_storage_dpapi' | 'ephemeral_test_key';
}

export interface DesktopSessionUnlockResult {
  allowed: boolean;
  reason?: string;
  profile?: DesktopOfflineUserProfile;
}

export interface DesktopLogoutCheckResult {
  pendingCount: number;
  failedCount: number;
  conflictCount: number;
}

export interface ElectronDesktopAPI {
  isDesktop: true;
  getInfo: () => Promise<{
    platform: string;
    schemaVersion: number;
    driverName: string;
    encryptionActive: boolean;
    encryptionBackend: 'electron_safe_storage_dpapi' | 'ephemeral_test_key';
  }>;
  auth: {
    recordOnlineLogin: (profile: {
      uid: string;
      email: string | null;
      displayName: string | null;
      photoURL: string | null;
    }) => Promise<DesktopOfflineUserProfile>;
    getOfflineEligibility: () => Promise<DesktopSessionUnlockResult>;
    unlockOfflineSession: () => Promise<DesktopSessionUnlockResult>;
    checkLogoutStatus: (ownerUid: string) => Promise<DesktopLogoutCheckResult>;
    logout: (ownerUid: string, purgeLocalCache: boolean) => Promise<{ ok: boolean }>;
  };
  tasks: {
    list: (ownerUid: string, monthYear: string) => Promise<DesktopLocalTaskRecord[]>;
    getById: (ownerUid: string, taskId: string) => Promise<DesktopLocalTaskRecord | null>;
    getNextNumber: (ownerUid: string, monthYear: string) => Promise<number>;
    createLocal: (
      ownerUid: string,
      payload: Record<string, unknown>
    ) => Promise<{ task: DesktopLocalTaskRecord; opId: string }>;
    updateLocal: (
      ownerUid: string,
      taskId: string,
      updates: Record<string, unknown>,
      opType?: 'task_update' | 'task_quick_status'
    ) => Promise<{ task: DesktopLocalTaskRecord; opId: string }>;
    deleteLocal: (
      ownerUid: string,
      taskId: string,
      monthYear?: string
    ) => Promise<{ opId: string | null }>;
    upsertRemoteSnapshot: (
      ownerUid: string,
      monthYear: string,
      tasks: Array<{
        id: string;
        taskNumber: number;
        status: string;
        serverRevision: number;
        serverUpdatedAtMs: number;
        payload: Record<string, unknown>;
      }>
    ) => Promise<{ ok: boolean }>;
  };
  master: {
    list: (
      ownerUid: string,
      entity: 'account' | 'status' | 'category'
    ) => Promise<DesktopLocalMasterRecord[]>;
    upsertRemoteSnapshot: (
      ownerUid: string,
      entity: 'account' | 'status' | 'category',
      records: Array<{ id: string; payload: Record<string, unknown> }>
    ) => Promise<{ ok: boolean }>;
    mutateLocal: (
      ownerUid: string,
      entity: 'account' | 'status' | 'category',
      action: 'create' | 'update' | 'delete',
      id: string,
      payload?: Record<string, unknown>
    ) => Promise<{ id: string; opId: string | null }>;
  };
  sync: {
    getSummary: (ownerUid: string) => Promise<DesktopSyncStatusSummary>;
    listQueue: (ownerUid: string) => Promise<DesktopSyncQueueItem[]>;
    claimNextOp: (
      ownerUid: string,
      leaseToken: string,
      leaseTtlMs?: number,
      ignoreBackoff?: boolean
    ) => Promise<DesktopSyncQueueItem | null>;
    markOpSynced: (
      ownerUid: string,
      opId: string,
      leaseToken: string,
      ack: Record<string, unknown>
    ) => Promise<{ ok: boolean }>;
    markOpFailed: (
      ownerUid: string,
      opId: string,
      leaseToken: string,
      errorMessage: string,
      backoffMs: number
    ) => Promise<{ ok: boolean }>;
    recordConflict: (
      ownerUid: string,
      conflict: Record<string, unknown>
    ) => Promise<DesktopConflictRecord>;
    listOpenConflicts: (ownerUid: string) => Promise<DesktopConflictRecord[]>;
    resolveConflict: (
      ownerUid: string,
      conflictId: string,
      strategy: 'keep_local' | 'keep_server' | 'keep_both'
    ) => Promise<{ resolvedConflict: DesktopConflictRecord; createdCopyTaskId?: string }>;
  };
}

declare global {
  interface Window {
    electronDesktopAPI?: ElectronDesktopAPI;
  }
}

export function getElectronDesktopAPI(): ElectronDesktopAPI | null {
  if (typeof window !== 'undefined' && window.electronDesktopAPI?.isDesktop) {
    return window.electronDesktopAPI;
  }
  return null;
}

export function isDesktopApp(): boolean {
  return getElectronDesktopAPI() !== null;
}
