import {
  addAccount as fbAddAccount,
  addCategory as fbAddCategory,
  addStatus as fbAddStatus,
  addTask as fbAddTask,
  deleteAccount as fbDeleteAccount,
  deleteCategory as fbDeleteCategory,
  deleteStatus as fbDeleteStatus,
  deleteTask as fbDeleteTask,
  getNextTaskNumber as fbGetNextTaskNumber,
  getTaskById as fbGetTaskById,
  quickUpdateTaskStatus as fbQuickUpdateTaskStatus,
  subscribeToAccounts as fbSubscribeToAccounts,
  subscribeToCategories as fbSubscribeToCategories,
  subscribeToStatuses as fbSubscribeToStatuses,
  subscribeToTasks as fbSubscribeToTasks,
  updateAccount as fbUpdateAccount,
  updateCategory as fbUpdateCategory,
  updateTask as fbUpdateTask,
} from '../../firebase/db';
import { AccountItem, CategoryItem, StatusItem, TaskItem } from '../../types';
import { IDataRepository } from '../types';

/**
 * Web & Android WebView Data Adapter.
 * Delegates directly to existing Firebase Cloud Firestore functions with ZERO SQLite or Electron dependencies.
 */
export class WebFirebaseAdapter implements IDataRepository {
  public readonly platformMode = 'web' as const;

  subscribeTasks(
    uid: string,
    monthYear: string,
    onUpdate: (tasks: TaskItem[]) => void,
    onError?: (error: Error) => void
  ): () => void {
    return fbSubscribeToTasks(uid, monthYear, onUpdate, onError);
  }

  getTaskById(_uid: string, taskId: string): Promise<TaskItem | null> {
    return fbGetTaskById(taskId);
  }

  getNextTaskNumber(uid: string, monthYear: string): Promise<number> {
    return fbGetNextTaskNumber(uid, monthYear);
  }

  addTask(task: Omit<TaskItem, 'id'>): Promise<string> {
    return fbAddTask(task);
  }

  updateTask(_uid: string, taskId: string, updates: Partial<TaskItem>): Promise<void> {
    return fbUpdateTask(taskId, updates);
  }

  quickUpdateTaskStatus(_uid: string, taskId: string, newStatus: string): Promise<void> {
    return fbQuickUpdateTaskStatus(taskId, newStatus);
  }

  deleteTask(taskId: string, monthYear?: string, ownerUid?: string): Promise<void> {
    return fbDeleteTask(taskId, monthYear, ownerUid);
  }

  subscribeAccounts(uid: string, onUpdate: (accounts: AccountItem[]) => void): () => void {
    return fbSubscribeToAccounts(uid, onUpdate);
  }

  addAccount(uid: string, accountName: string, accountCode: string): Promise<string> {
    return fbAddAccount(uid, accountName, accountCode);
  }

  updateAccount(
    _uid: string,
    accountId: string,
    updates: { accountName?: string; accountCode?: string }
  ): Promise<void> {
    return fbUpdateAccount(accountId, updates);
  }

  deleteAccount(_uid: string, accountId: string): Promise<void> {
    return fbDeleteAccount(accountId);
  }

  subscribeStatuses(uid: string, onUpdate: (statuses: StatusItem[]) => void): () => void {
    return fbSubscribeToStatuses(uid, onUpdate);
  }

  addStatus(uid: string, statusName: string, isDefault: boolean = false): Promise<string> {
    return fbAddStatus(uid, statusName, isDefault);
  }

  deleteStatus(_uid: string, statusId: string): Promise<void> {
    return fbDeleteStatus(statusId);
  }

  subscribeCategories(uid: string, onUpdate: (categories: CategoryItem[]) => void): () => void {
    return fbSubscribeToCategories(uid, onUpdate);
  }

  addCategory(uid: string, categoryName: string): Promise<string> {
    return fbAddCategory(uid, categoryName);
  }

  updateCategory(_uid: string, categoryId: string, categoryName: string): Promise<void> {
    return fbUpdateCategory(categoryId, categoryName);
  }

  deleteCategory(_uid: string, categoryId: string): Promise<void> {
    return fbDeleteCategory(categoryId);
  }
}
