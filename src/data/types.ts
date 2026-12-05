import { AccountItem, CategoryItem, StatusItem, TaskItem } from '../types';

/**
 * Platform-independent Data Repository contract.
 * - Web App & Android WebView use `WebFirebaseAdapter` (direct Cloud Firestore).
 * - Windows Desktop Electron uses `ElectronDesktopAdapter` (SQLite-first + background Sync Engine).
 */
export interface IDataRepository {
  readonly platformMode: 'web' | 'desktop';

  // Tasks
  subscribeTasks(
    uid: string,
    monthYear: string,
    onUpdate: (tasks: TaskItem[]) => void,
    onError?: (error: Error) => void
  ): () => void;
  getTaskById(uid: string, taskId: string): Promise<TaskItem | null>;
  getNextTaskNumber(uid: string, monthYear: string): Promise<number>;
  addTask(task: Omit<TaskItem, 'id'>): Promise<string>;
  updateTask(uid: string, taskId: string, updates: Partial<TaskItem>): Promise<void>;
  quickUpdateTaskStatus(uid: string, taskId: string, newStatus: string): Promise<void>;
  deleteTask(taskId: string, monthYear?: string, ownerUid?: string): Promise<void>;

  // Master Accounts
  subscribeAccounts(uid: string, onUpdate: (accounts: AccountItem[]) => void): () => void;
  addAccount(uid: string, accountName: string, accountCode: string): Promise<string>;
  updateAccount(
    uid: string,
    accountId: string,
    updates: { accountName?: string; accountCode?: string }
  ): Promise<void>;
  deleteAccount(uid: string, accountId: string): Promise<void>;

  // Master Statuses
  subscribeStatuses(uid: string, onUpdate: (statuses: StatusItem[]) => void): () => void;
  addStatus(uid: string, statusName: string, isDefault?: boolean): Promise<string>;
  deleteStatus(uid: string, statusId: string): Promise<void>;

  // Master Categories
  subscribeCategories(uid: string, onUpdate: (categories: CategoryItem[]) => void): () => void;
  addCategory(uid: string, categoryName: string): Promise<string>;
  updateCategory(uid: string, categoryId: string, categoryName: string): Promise<void>;
  deleteCategory(uid: string, categoryId: string): Promise<void>;
}
