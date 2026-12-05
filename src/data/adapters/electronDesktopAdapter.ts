import {
  subscribeToAccounts as fbSubscribeToAccounts,
  subscribeToCategories as fbSubscribeToCategories,
  subscribeToRawTasksSnapshot,
  subscribeToStatuses as fbSubscribeToStatuses,
  sortTasksDeterministically,
} from '../../firebase/db';
import { auth } from '../../firebase/config';
import { AccountItem, CategoryItem, StatusItem, TaskItem } from '../../types';
import { sanitizeSavedItemDetailRows } from '../../utils/itemsDetails';
import {
  DesktopLocalMasterRecord,
  DesktopLocalTaskRecord,
  ElectronDesktopAPI,
} from '../electronBridge';
import { IDataRepository } from '../types';

type LocalChangeScope = 'tasks' | 'accounts' | 'statuses' | 'categories' | 'all';
type LocalChangeListener = (scope: LocalChangeScope) => void;

function mapLocalTaskToTaskItem(rec: DesktopLocalTaskRecord): TaskItem {
  const p = rec.payload || {};
  return {
    id: rec.id,
    ownerUid: rec.ownerUid,
    taskNumber:
      typeof p.taskNumber === 'number' && Number.isFinite(p.taskNumber)
        ? p.taskNumber
        : rec.taskNumber,
    description: String(p.description || ''),
    amount: String(p.amount || ''),
    paymentMode: String(p.paymentMode || 'Cash'),
    unit: String(p.unit || 'Unit-1'),
    priority: (p.priority === 'High' || p.priority === 'Med' || p.priority === 'Low'
      ? p.priority
      : 'High') as TaskItem['priority'],
    status: String(p.status || rec.status || 'Draft Ready'),
    expectedDate: String(p.expectedDate || ''),
    accountName: String(p.accountName || ''),
    accountCode: String(p.accountCode || ''),
    category: typeof p.category === 'string' ? p.category : '',
    remarks: String(p.remarks || ''),
    monthYear: String(p.monthYear || rec.monthYear),
    unitPrice: typeof p.unitPrice === 'string' ? p.unitPrice : '',
    totalQuantity: typeof p.totalQuantity === 'string' ? p.totalQuantity : '',
    purchasedAmount: typeof p.purchasedAmount === 'string' ? p.purchasedAmount : '',
    supplierName: typeof p.supplierName === 'string' ? p.supplierName : '',
    itemsDetails: sanitizeSavedItemDetailRows(p.itemsDetails),
    syncRevision: rec.localRevision,
    syncStatus: rec.syncStatus,
    createdAt: p.createdAtMs || rec.updatedAtMs,
    updatedAt: p.updatedAtMs || rec.updatedAtMs,
  };
}

function mapLocalAccount(rec: DesktopLocalMasterRecord): AccountItem {
  const p = rec.payload || {};
  return {
    id: rec.id,
    ownerUid: rec.ownerUid,
    accountName: String(p.accountName || ''),
    accountCode: String(p.accountCode || ''),
    createdAt: p.createdAtMs || rec.updatedAtMs,
  };
}

function mapLocalStatus(rec: DesktopLocalMasterRecord): StatusItem {
  const p = rec.payload || {};
  return {
    id: rec.id,
    ownerUid: rec.ownerUid,
    statusName: String(p.statusName || ''),
    isDefault: Boolean(p.isDefault),
    createdAt: p.createdAtMs || rec.updatedAtMs,
  };
}

function mapLocalCategory(rec: DesktopLocalMasterRecord): CategoryItem {
  const p = rec.payload || {};
  return {
    id: rec.id,
    ownerUid: rec.ownerUid,
    categoryName: String(p.categoryName || ''),
    createdAt: p.createdAtMs || rec.updatedAtMs,
    updatedAt: p.updatedAtMs || rec.updatedAtMs,
  };
}

/**
 * Windows Desktop Electron Local-First Data Adapter.
 *
 * - Reads immediately from the encrypted local SQLite store via preload IPC (`window.electronDesktopAPI`).
 * - Writes immediately to SQLite + durable `sync_queue` (never blocked on network latency or connectivity).
 * - When an authenticated online Firebase session is active, reconciles live Firestore snapshots safely
 *   into SQLite without ever overwriting local rows that have pending/syncing/failed/conflict edits.
 * - Signals the background `DesktopSyncEngine` after every local write so online updates push promptly.
 */
export class ElectronDesktopAdapter implements IDataRepository {
  public readonly platformMode = 'desktop' as const;
  private readonly api: ElectronDesktopAPI;
  private readonly listeners = new Set<LocalChangeListener>();
  private onMutationQueued: ((ownerUid: string) => void) | null = null;

  constructor(api: ElectronDesktopAPI) {
    this.api = api;
  }

  setMutationQueuedHandler(handler: ((ownerUid: string) => void) | null): void {
    this.onMutationQueued = handler;
  }

  emitLocalChange(scope: LocalChangeScope = 'all'): void {
    this.listeners.forEach((listener) => {
      try {
        listener(scope);
      } catch (err) {
        console.error('[ElectronDesktopAdapter] Subscriber error:', err);
      }
    });
  }

  private addLocalListener(listener: LocalChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyMutation(ownerUid: string, scope: LocalChangeScope): void {
    this.emitLocalChange(scope);
    if (this.onMutationQueued) {
      this.onMutationQueued(ownerUid);
    }
  }

  subscribeTasks(
    uid: string,
    monthYear: string,
    onUpdate: (tasks: TaskItem[]) => void,
    onError?: (error: Error) => void
  ): () => void {
    if (!uid) {
      onUpdate([]);
      return () => {};
    }

    let active = true;

    const loadFromSqlite = async () => {
      try {
        const localRows = await this.api.tasks.list(uid, monthYear);
        if (!active) return;
        const mapped = sortTasksDeterministically(localRows.map(mapLocalTaskToTaskItem));
        onUpdate(mapped);
      } catch (err: any) {
        if (!active) return;
        console.error('[ElectronDesktopAdapter] SQLite tasks read failed:', err);
        if (onError) onError(err instanceof Error ? err : new Error(String(err)));
      }
    };

    // 1. Immediate local-first read from SQLite
    void loadFromSqlite();

    // 2. Refresh whenever local writes or background sync update SQLite
    const unsubLocal = this.addLocalListener((scope) => {
      if (scope === 'all' || scope === 'tasks') {
        void loadFromSqlite();
      }
    });

    // 3. Reconcile live Firestore snapshot into SQLite when an online Firebase Auth session exists
    let unsubRemote = () => {};
    if (auth.currentUser && auth.currentUser.uid === uid) {
      unsubRemote = subscribeToRawTasksSnapshot(
        uid,
        monthYear,
        (remoteRecords) => {
          if (!active) return;
          void this.api.tasks
            .upsertRemoteSnapshot(uid, monthYear, remoteRecords)
            .then(() => loadFromSqlite())
            .catch((err) => {
              console.warn('[ElectronDesktopAdapter] Remote tasks snapshot reconcile warning:', err);
            });
        },
        (err) => {
          // Offline Firestore listener errors are expected when disconnected; local SQLite remains active
          console.warn('[ElectronDesktopAdapter] Remote tasks listener offline/unavailable:', err.message);
        }
      );
    }

    return () => {
      active = false;
      unsubLocal();
      unsubRemote();
    };
  }

  async getTaskById(uid: string, taskId: string): Promise<TaskItem | null> {
    if (!uid || !taskId) return null;
    const rec = await this.api.tasks.getById(uid, taskId);
    return rec ? mapLocalTaskToTaskItem(rec) : null;
  }

  async getNextTaskNumber(uid: string, monthYear: string): Promise<number> {
    if (!uid || !monthYear) return 1;
    return this.api.tasks.getNextNumber(uid, monthYear);
  }

  async addTask(task: Omit<TaskItem, 'id'>): Promise<string> {
    const uid = task.ownerUid || auth.currentUser?.uid;
    if (!uid) {
      throw new Error('Authentication required: No active user session.');
    }
    const { task: saved } = await this.api.tasks.createLocal(uid, {
      ...task,
      ownerUid: uid,
    });
    this.notifyMutation(uid, 'tasks');
    return saved.id;
  }

  async updateTask(uid: string, taskId: string, updates: Partial<TaskItem>): Promise<void> {
    if (!uid) throw new Error('Authentication required: No active user session.');
    await this.api.tasks.updateLocal(uid, taskId, updates as Record<string, unknown>, 'task_update');
    this.notifyMutation(uid, 'tasks');
  }

  async quickUpdateTaskStatus(uid: string, taskId: string, newStatus: string): Promise<void> {
    if (!uid) throw new Error('Authentication required: No active user session.');
    await this.api.tasks.updateLocal(uid, taskId, { status: newStatus }, 'task_quick_status');
    this.notifyMutation(uid, 'tasks');
  }

  async deleteTask(taskId: string, monthYear?: string, ownerUid?: string): Promise<void> {
    const uid = ownerUid || auth.currentUser?.uid;
    if (!uid) throw new Error('Authentication required: No active user session.');
    await this.api.tasks.deleteLocal(uid, taskId, monthYear);
    this.notifyMutation(uid, 'tasks');
  }

  subscribeAccounts(uid: string, onUpdate: (accounts: AccountItem[]) => void): () => void {
    if (!uid) {
      onUpdate([]);
      return () => {};
    }
    let active = true;

    const loadLocal = async () => {
      try {
        const rows = await this.api.master.list(uid, 'account');
        if (!active) return;
        const mapped = rows
          .map(mapLocalAccount)
          .sort((a, b) => a.accountName.localeCompare(b.accountName));
        onUpdate(mapped);
      } catch (err) {
        console.error('[ElectronDesktopAdapter] SQLite accounts read failed:', err);
      }
    };

    void loadLocal();
    const unsubLocal = this.addLocalListener((scope) => {
      if (scope === 'all' || scope === 'accounts') void loadLocal();
    });

    let unsubRemote = () => {};
    if (auth.currentUser && auth.currentUser.uid === uid) {
      unsubRemote = fbSubscribeToAccounts(uid, (items) => {
        if (!active) return;
        void this.api.master
          .upsertRemoteSnapshot(
            uid,
            'account',
            items.map((item) => ({
              id: item.id,
              payload: {
                id: item.id,
                ownerUid: item.ownerUid,
                accountName: item.accountName,
                accountCode: item.accountCode,
              },
            }))
          )
          .then(() => loadLocal())
          .catch((err) => console.warn('[ElectronDesktopAdapter] Accounts reconcile warning:', err));
      });
    }

    return () => {
      active = false;
      unsubLocal();
      unsubRemote();
    };
  }

  async addAccount(uid: string, accountName: string, accountCode: string): Promise<string> {
    const res = await this.api.master.mutateLocal(uid, 'account', 'create', '', {
      accountName: accountName.trim(),
      accountCode: accountCode.trim(),
    });
    this.notifyMutation(uid, 'accounts');
    return res.id;
  }

  async updateAccount(
    uid: string,
    accountId: string,
    updates: { accountName?: string; accountCode?: string }
  ): Promise<void> {
    await this.api.master.mutateLocal(uid, 'account', 'update', accountId, {
      ...(updates.accountName !== undefined ? { accountName: updates.accountName.trim() } : {}),
      ...(updates.accountCode !== undefined ? { accountCode: updates.accountCode.trim() } : {}),
    });
    this.notifyMutation(uid, 'accounts');
  }

  async deleteAccount(uid: string, accountId: string): Promise<void> {
    await this.api.master.mutateLocal(uid, 'account', 'delete', accountId);
    this.notifyMutation(uid, 'accounts');
  }

  subscribeStatuses(uid: string, onUpdate: (statuses: StatusItem[]) => void): () => void {
    if (!uid) {
      onUpdate([]);
      return () => {};
    }
    let active = true;

    const loadLocal = async () => {
      try {
        const rows = await this.api.master.list(uid, 'status');
        if (!active) return;
        onUpdate(rows.map(mapLocalStatus));
      } catch (err) {
        console.error('[ElectronDesktopAdapter] SQLite statuses read failed:', err);
      }
    };

    void loadLocal();
    const unsubLocal = this.addLocalListener((scope) => {
      if (scope === 'all' || scope === 'statuses') void loadLocal();
    });

    let unsubRemote = () => {};
    if (auth.currentUser && auth.currentUser.uid === uid) {
      unsubRemote = fbSubscribeToStatuses(uid, (items) => {
        if (!active) return;
        void this.api.master
          .upsertRemoteSnapshot(
            uid,
            'status',
            items.map((item) => ({
              id: item.id,
              payload: {
                id: item.id,
                ownerUid: item.ownerUid,
                statusName: item.statusName,
                isDefault: Boolean(item.isDefault),
              },
            }))
          )
          .then(() => loadLocal())
          .catch((err) => console.warn('[ElectronDesktopAdapter] Statuses reconcile warning:', err));
      });
    }

    return () => {
      active = false;
      unsubLocal();
      unsubRemote();
    };
  }

  async addStatus(uid: string, statusName: string, isDefault: boolean = false): Promise<string> {
    const res = await this.api.master.mutateLocal(uid, 'status', 'create', '', {
      statusName: statusName.trim(),
      isDefault,
    });
    this.notifyMutation(uid, 'statuses');
    return res.id;
  }

  async deleteStatus(uid: string, statusId: string): Promise<void> {
    await this.api.master.mutateLocal(uid, 'status', 'delete', statusId);
    this.notifyMutation(uid, 'statuses');
  }

  subscribeCategories(uid: string, onUpdate: (categories: CategoryItem[]) => void): () => void {
    if (!uid) {
      onUpdate([]);
      return () => {};
    }
    let active = true;

    const loadLocal = async () => {
      try {
        const rows = await this.api.master.list(uid, 'category');
        if (!active) return;
        const mapped = rows
          .map(mapLocalCategory)
          .sort((a, b) => a.categoryName.localeCompare(b.categoryName));
        onUpdate(mapped);
      } catch (err) {
        console.error('[ElectronDesktopAdapter] SQLite categories read failed:', err);
      }
    };

    void loadLocal();
    const unsubLocal = this.addLocalListener((scope) => {
      if (scope === 'all' || scope === 'categories') void loadLocal();
    });

    let unsubRemote = () => {};
    if (auth.currentUser && auth.currentUser.uid === uid) {
      unsubRemote = fbSubscribeToCategories(uid, (items) => {
        if (!active) return;
        void this.api.master
          .upsertRemoteSnapshot(
            uid,
            'category',
            items.map((item) => ({
              id: item.id,
              payload: {
                id: item.id,
                ownerUid: item.ownerUid,
                categoryName: item.categoryName,
              },
            }))
          )
          .then(() => loadLocal())
          .catch((err) => console.warn('[ElectronDesktopAdapter] Categories reconcile warning:', err));
      });
    }

    return () => {
      active = false;
      unsubLocal();
      unsubRemote();
    };
  }

  async addCategory(uid: string, categoryName: string): Promise<string> {
    const res = await this.api.master.mutateLocal(uid, 'category', 'create', '', {
      categoryName: categoryName.trim(),
    });
    this.notifyMutation(uid, 'categories');
    return res.id;
  }

  async updateCategory(uid: string, categoryId: string, categoryName: string): Promise<void> {
    await this.api.master.mutateLocal(uid, 'category', 'update', categoryId, {
      categoryName: categoryName.trim(),
    });
    this.notifyMutation(uid, 'categories');
  }

  async deleteCategory(uid: string, categoryId: string): Promise<void> {
    await this.api.master.mutateLocal(uid, 'category', 'delete', categoryId);
    this.notifyMutation(uid, 'categories');
  }
}
