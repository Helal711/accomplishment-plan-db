import {
  DesktopConflictRecord,
  DesktopSyncQueueItem,
  DesktopSyncStatusSummary,
} from '../data/electronBridge';
import { computeBackoffMs, detectTaskConflict } from './conflictDetector';

export type SyncDisplayState =
  | 'Online - Synced'
  | 'Online - Syncing'
  | 'Offline'
  | 'Pending Changes'
  | 'Sync Failed'
  | 'Conflict Needs Review';

export interface SyncEngineSnapshot {
  statusLabel: SyncDisplayState;
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  failedCount: number;
  conflictCount: number;
  lastSyncedAtMs: number | null;
  lastError: string | null;
  openConflicts: DesktopConflictRecord[];
}

export interface SyncStorePort {
  getSummary(ownerUid: string): Promise<DesktopSyncStatusSummary>;
  claimNextOp(
    ownerUid: string,
    leaseToken: string,
    leaseTtlMs?: number,
    ignoreBackoff?: boolean
  ): Promise<DesktopSyncQueueItem | null>;
  markOpSynced(
    ownerUid: string,
    opId: string,
    leaseToken: string,
    ack: Record<string, unknown>
  ): Promise<{ ok: boolean } | void>;
  markOpFailed(
    ownerUid: string,
    opId: string,
    leaseToken: string,
    errorMessage: string,
    backoffMs: number
  ): Promise<{ ok: boolean } | void>;
  recordConflict(
    ownerUid: string,
    conflict: Record<string, unknown>
  ): Promise<DesktopConflictRecord>;
  listOpenConflicts(ownerUid: string): Promise<DesktopConflictRecord[]>;
  resolveConflict(
    ownerUid: string,
    conflictId: string,
    strategy: 'keep_local' | 'keep_server' | 'keep_both'
  ): Promise<{ resolvedConflict: DesktopConflictRecord; createdCopyTaskId?: string }>;
}

export interface CloudSyncTransport {
  isAuthenticatedFor(ownerUid: string): boolean;
  probeConnectivity(ownerUid: string): Promise<boolean>;
  fetchServerTask(taskId: string): Promise<{
    exists: boolean;
    id: string;
    serverRevision: number;
    serverUpdatedAtMs: number;
    rawData: Record<string, unknown> | null;
  }>;
  createTask(
    taskId: string,
    payload: Record<string, unknown>,
    clientOpId: string
  ): Promise<{
    id: string;
    taskNumber: number;
    serverRevision: number;
    serverUpdatedAtMs: number;
    serverPayload: Record<string, unknown>;
  }>;
  updateTask(
    taskId: string,
    payload: Record<string, unknown>,
    nextRevision: number,
    clientOpId: string
  ): Promise<{
    serverRevision: number;
    serverUpdatedAtMs: number;
    serverPayload: Record<string, unknown>;
  }>;
  deleteTask(taskId: string, monthYear: string, ownerUid: string): Promise<void>;
  createMaster(
    collectionName: 'Account_List' | 'Status_List' | 'Category_List',
    docId: string,
    payload: Record<string, unknown>
  ): Promise<void>;
  updateMaster(
    collectionName: 'Account_List' | 'Status_List' | 'Category_List',
    docId: string,
    payload: Record<string, unknown>
  ): Promise<void>;
  deleteMaster(
    collectionName: 'Account_List' | 'Status_List' | 'Category_List',
    docId: string
  ): Promise<void>;
}

function generateLeaseToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `lease_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function isLikelyNetworkError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '').toLowerCase();
  const code = String((err as any)?.code || '').toLowerCase();
  return (
    code === 'unavailable' ||
    code === 'network-request-failed' ||
    msg.includes('offline') ||
    msg.includes('network') ||
    msg.includes('unavailable') ||
    msg.includes('failed to fetch') ||
    msg.includes('client is offline')
  );
}

export function deriveSyncDisplayState(params: {
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  failedCount: number;
  conflictCount: number;
}): SyncDisplayState {
  // Never falsely show "Online - Synced" when offline or when unresolved work exists
  if (!params.isOnline) {
    return 'Offline';
  }
  if (params.conflictCount > 0) {
    return 'Conflict Needs Review';
  }
  if (params.isSyncing) {
    return 'Online - Syncing';
  }
  if (params.failedCount > 0) {
    return 'Sync Failed';
  }
  if (params.pendingCount > 0) {
    return 'Pending Changes';
  }
  return 'Online - Synced';
}

/**
 * Dedicated Desktop Synchronization Engine.
 *
 * Guarantees:
 * - Single-flight execution (prevents overlapping loops and duplicate writes).
 * - Verified server reachability (`probeConnectivity`) rather than trusting `navigator.onLine` alone.
 * - Verified Firestore server acknowledgements before marking any queue item as `synced`.
 * - Conflict detection BEFORE updating Firestore so concurrent Web/Desktop edits are never silently overwritten.
 * - Idempotent retry & exponential backoff preserving all local changes on failure or interruption.
 */
export class DesktopSyncEngine {
  private readonly store: SyncStorePort;
  private readonly transport: CloudSyncTransport;
  private readonly onDataMutated?: () => void;

  private activeOwnerUid: string | null = null;
  private isProcessing = false;
  private isOnline = false;
  private pendingCount = 0;
  private failedCount = 0;
  private conflictCount = 0;
  private lastSyncedAtMs: number | null = null;
  private lastError: string | null = null;
  private openConflicts: DesktopConflictRecord[] = [];
  private listeners = new Set<(snapshot: SyncEngineSnapshot) => void>();

  constructor(options: {
    store: SyncStorePort;
    transport: CloudSyncTransport;
    onDataMutated?: () => void;
  }) {
    this.store = options.store;
    this.transport = options.transport;
    this.onDataMutated = options.onDataMutated;
  }

  setActiveUser(ownerUid: string | null): void {
    this.activeOwnerUid = ownerUid;
    if (!ownerUid) {
      this.isProcessing = false;
      this.pendingCount = 0;
      this.failedCount = 0;
      this.conflictCount = 0;
      this.lastSyncedAtMs = null;
      this.lastError = null;
      this.openConflicts = [];
      this.emit();
    }
  }

  setOnlineHint(online: boolean): void {
    if (!online) {
      this.isOnline = false;
      this.emit();
    }
  }

  getSnapshot(): SyncEngineSnapshot {
    return {
      statusLabel: deriveSyncDisplayState({
        isOnline: this.isOnline,
        isSyncing: this.isProcessing,
        pendingCount: this.pendingCount,
        failedCount: this.failedCount,
        conflictCount: this.conflictCount,
      }),
      isOnline: this.isOnline,
      isSyncing: this.isProcessing,
      pendingCount: this.pendingCount,
      failedCount: this.failedCount,
      conflictCount: this.conflictCount,
      lastSyncedAtMs: this.lastSyncedAtMs,
      lastError: this.lastError,
      openConflicts: [...this.openConflicts],
    };
  }

  subscribe(listener: (snapshot: SyncEngineSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    this.listeners.forEach((listener) => {
      try {
        listener(snap);
      } catch (err) {
        console.error('[DesktopSyncEngine] Listener error:', err);
      }
    });
  }

  async refreshSummary(): Promise<SyncEngineSnapshot> {
    const uid = this.activeOwnerUid;
    if (!uid) return this.getSnapshot();

    const [summary, conflicts] = await Promise.all([
      this.store.getSummary(uid),
      this.store.listOpenConflicts(uid),
    ]);

    this.pendingCount = summary.pendingCount;
    this.failedCount = summary.failedCount;
    this.conflictCount = summary.conflictCount;
    this.lastSyncedAtMs = summary.lastSyncedAtMs;
    this.lastError = summary.lastError;
    this.openConflicts = conflicts;
    this.emit();
    return this.getSnapshot();
  }

  async checkConnectivity(): Promise<boolean> {
    const uid = this.activeOwnerUid;
    if (!uid) {
      this.isOnline = false;
      this.emit();
      return false;
    }

    if (!this.transport.isAuthenticatedFor(uid)) {
      this.isOnline = false;
      this.emit();
      return false;
    }

    const reachable = await this.transport.probeConnectivity(uid);
    this.isOnline = reachable;
    this.emit();
    return reachable;
  }

  /**
   * Executes one single-flight sync pass draining all eligible queued operations in FIFO order.
   */
  async syncNow(options: { ignoreBackoff?: boolean } = {}): Promise<SyncEngineSnapshot> {
    const uid = this.activeOwnerUid;
    if (!uid) return this.getSnapshot();

    await this.refreshSummary();

    if (this.isProcessing) {
      return this.getSnapshot();
    }

    const reachable = await this.checkConnectivity();
    if (!reachable) {
      return this.getSnapshot();
    }

    this.isProcessing = true;
    this.emit();

    const leaseToken = generateLeaseToken();
    const maxOpsPerRun = 200;
    let processedCount = 0;

    try {
      while (processedCount < maxOpsPerRun) {
        if (this.activeOwnerUid !== uid) {
          break;
        }

        const nextOp = await this.store.claimNextOp(
          uid,
          leaseToken,
          30_000,
          Boolean(options.ignoreBackoff)
        );
        if (!nextOp) {
          break;
        }

        processedCount += 1;

        try {
          await this.executeOperation(uid, nextOp, leaseToken);
        } catch (err: any) {
          const message = err?.message || String(err) || 'Sync operation failed';
          const backoffMs = computeBackoffMs(nextOp.attempts);
          await this.store.markOpFailed(uid, nextOp.opId, leaseToken, message, backoffMs);

          if (isLikelyNetworkError(err)) {
            this.isOnline = false;
            break;
          }
        }

        await this.refreshSummary();
      }
    } finally {
      this.isProcessing = false;
      await this.refreshSummary();
      if (processedCount > 0 && this.onDataMutated) {
        this.onDataMutated();
      }
    }

    return this.getSnapshot();
  }

  async resolveConflict(
    conflictId: string,
    strategy: 'keep_local' | 'keep_server' | 'keep_both'
  ): Promise<SyncEngineSnapshot> {
    const uid = this.activeOwnerUid;
    if (!uid) return this.getSnapshot();

    await this.store.resolveConflict(uid, conflictId, strategy);
    if (this.onDataMutated) {
      this.onDataMutated();
    }
    await this.refreshSummary();

    if (strategy === 'keep_local' || strategy === 'keep_both') {
      return this.syncNow({ ignoreBackoff: true });
    }
    return this.getSnapshot();
  }

  private async executeOperation(
    ownerUid: string,
    op: DesktopSyncQueueItem,
    leaseToken: string
  ): Promise<void> {
    switch (op.opType) {
      case 'task_create': {
        const ack = await this.transport.createTask(op.entityId, op.payload, op.opId);
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, {
          serverRevision: ack.serverRevision,
          serverUpdatedAtMs: ack.serverUpdatedAtMs,
          serverTaskNumber: ack.taskNumber,
          serverPayload: ack.serverPayload,
        });
        return;
      }

      case 'task_update':
      case 'task_quick_status': {
        const serverDoc = await this.transport.fetchServerTask(op.entityId);
        const conflictCheck = detectTaskConflict({
          basePayload: op.basePayload,
          baseRevision: op.baseRevision,
          baseUpdatedAtMs: op.baseUpdatedAtMs,
          localPayload: op.payload,
          serverExists: serverDoc.exists,
          serverRevision: serverDoc.serverRevision,
          serverUpdatedAtMs: serverDoc.serverUpdatedAtMs,
          serverPayload: serverDoc.rawData,
          opClientId: op.opId,
        });

        if (conflictCheck.alreadyAppliedOnServer && serverDoc.exists) {
          await this.store.markOpSynced(ownerUid, op.opId, leaseToken, {
            serverRevision: serverDoc.serverRevision,
            serverUpdatedAtMs: serverDoc.serverUpdatedAtMs,
            serverPayload: serverDoc.rawData,
          });
          return;
        }

        if (conflictCheck.hasConflict && conflictCheck.conflictType) {
          const localRev =
            typeof op.payload.syncRevision === 'number'
              ? (op.payload.syncRevision as number)
              : op.baseRevision + 1;

          await this.store.recordConflict(ownerUid, {
            entityId: op.entityId,
            opId: op.opId,
            leaseToken,
            conflictType: conflictCheck.conflictType,
            baseRevision: op.baseRevision,
            localRevision: localRev,
            serverRevision: serverDoc.serverRevision,
            basePayload: op.basePayload,
            localPayload: op.payload,
            serverPayload: serverDoc.rawData,
            changedFields: conflictCheck.changedFields,
          });
          return;
        }

        const nextRevision = Math.max(serverDoc.serverRevision, op.baseRevision) + 1;
        const ack = await this.transport.updateTask(
          op.entityId,
          op.payload,
          nextRevision,
          op.opId
        );
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, {
          serverRevision: ack.serverRevision,
          serverUpdatedAtMs: ack.serverUpdatedAtMs,
          serverPayload: ack.serverPayload,
        });
        return;
      }

      case 'task_delete': {
        const monthYear = String(op.payload.monthYear || '');
        await this.transport.deleteTask(op.entityId, monthYear, ownerUid);
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, {
          deletedOnServer: true,
        });
        return;
      }

      case 'account_create':
        await this.transport.createMaster('Account_List', op.entityId, op.payload);
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, {});
        return;

      case 'account_update':
        await this.transport.updateMaster('Account_List', op.entityId, op.payload);
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, {});
        return;

      case 'account_delete':
        await this.transport.deleteMaster('Account_List', op.entityId);
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, { deletedOnServer: true });
        return;

      case 'status_create':
        await this.transport.createMaster('Status_List', op.entityId, op.payload);
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, {});
        return;

      case 'status_delete':
        await this.transport.deleteMaster('Status_List', op.entityId);
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, { deletedOnServer: true });
        return;

      case 'category_create':
        await this.transport.createMaster('Category_List', op.entityId, op.payload);
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, {});
        return;

      case 'category_update':
        await this.transport.updateMaster('Category_List', op.entityId, op.payload);
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, {});
        return;

      case 'category_delete':
        await this.transport.deleteMaster('Category_List', op.entityId);
        await this.store.markOpSynced(ownerUid, op.opId, leaseToken, { deletedOnServer: true });
        return;
    }
  }
}
