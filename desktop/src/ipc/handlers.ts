import { ipcMain } from 'electron';
import { DesktopLocalStore } from '../db/localStore';

function assertNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid IPC argument: ${fieldName} must be a non-empty string.`);
  }
  return value.trim();
}

function assertPlainObject(value: unknown, fieldName: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid IPC argument: ${fieldName} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function assertEntityType(value: unknown): 'account' | 'status' | 'category' {
  if (value !== 'account' && value !== 'status' && value !== 'category') {
    throw new Error(`Invalid IPC master entity type: ${String(value)}`);
  }
  return value;
}

/**
 * Registers strictly validated IPC handlers inside the trusted Electron Main Process.
 * Enforces active session ownerUid isolation so renderer requests cannot cross user boundaries.
 */
export function registerDesktopIpcHandlers(store: DesktopLocalStore): void {
  let activeSessionUid: string | null = null;

  const requireActiveOwner = (requestedUid: unknown): string => {
    const uid = assertNonEmptyString(requestedUid, 'ownerUid');
    if (!activeSessionUid || activeSessionUid !== uid) {
      throw new Error('Access denied: requested ownerUid does not match the active desktop session.');
    }
    return uid;
  };

  // --- Runtime & Info ---
  ipcMain.handle('desktop:getInfo', () => ({
    platform: process.platform,
    schemaVersion: store.schemaVersion,
    driverName: store.driverName,
    encryptionActive: true,
    encryptionBackend: store.encryptionBackend,
  }));

  // --- Offline Auth & Session Isolation ---
  ipcMain.handle('desktop:auth:recordOnlineLogin', (_event, rawProfile: unknown) => {
    const obj = assertPlainObject(rawProfile, 'profile');
    const uid = assertNonEmptyString(obj.uid, 'profile.uid');
    const profile = store.recordOnlineLogin({
      uid,
      email: typeof obj.email === 'string' ? obj.email : null,
      displayName: typeof obj.displayName === 'string' ? obj.displayName : null,
      photoURL: typeof obj.photoURL === 'string' ? obj.photoURL : null,
    });
    activeSessionUid = uid;
    return profile;
  });

  ipcMain.handle('desktop:auth:getOfflineEligibility', () => {
    const result = store.getOfflineUnlockEligibility();
    return result;
  });

  ipcMain.handle('desktop:auth:unlockOfflineSession', () => {
    const result = store.getOfflineUnlockEligibility();
    if (result.allowed && result.profile) {
      activeSessionUid = result.profile.uid;
    }
    return result;
  });

  ipcMain.handle('desktop:auth:checkLogoutStatus', (_event, rawUid: unknown) => {
    const uid = requireActiveOwner(rawUid);
    return store.checkLogoutStatus(uid);
  });

  ipcMain.handle('desktop:auth:logout', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'logoutArgs');
    const uid = requireActiveOwner(args.ownerUid);
    const purgeLocalCache = Boolean(args.purgeLocalCache);
    store.handleUserLogout(uid, purgeLocalCache);
    activeSessionUid = null;
    return { ok: true };
  });

  // --- Local-First Tasks ---
  ipcMain.handle('desktop:tasks:list', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const monthYear = assertNonEmptyString(args.monthYear, 'monthYear');
    return store.listTasks(uid, monthYear);
  });

  ipcMain.handle('desktop:tasks:getById', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const taskId = assertNonEmptyString(args.taskId, 'taskId');
    return store.getTaskById(uid, taskId);
  });

  ipcMain.handle('desktop:tasks:getNextNumber', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const monthYear = assertNonEmptyString(args.monthYear, 'monthYear');
    return store.getNextLocalTaskNumber(uid, monthYear);
  });

  ipcMain.handle('desktop:tasks:createLocal', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const payload = assertPlainObject(args.payload, 'payload');
    return store.createTaskLocal(uid, payload);
  });

  ipcMain.handle('desktop:tasks:updateLocal', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const taskId = assertNonEmptyString(args.taskId, 'taskId');
    const updates = assertPlainObject(args.updates, 'updates');
    const opType = args.opType === 'task_quick_status' ? 'task_quick_status' : 'task_update';
    return store.updateTaskLocal(uid, taskId, updates, opType);
  });

  ipcMain.handle('desktop:tasks:deleteLocal', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const taskId = assertNonEmptyString(args.taskId, 'taskId');
    const monthYear = typeof args.monthYear === 'string' ? args.monthYear.trim() : undefined;
    return store.deleteTaskLocal(uid, taskId, monthYear);
  });

  ipcMain.handle('desktop:tasks:upsertRemoteSnapshot', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const monthYear = assertNonEmptyString(args.monthYear, 'monthYear');
    if (!Array.isArray(args.tasks)) {
      throw new Error('Invalid IPC argument: tasks must be an array.');
    }
    store.upsertRemoteTasksSnapshot(uid, monthYear, args.tasks);
    return { ok: true };
  });

  // --- Master Lists (Accounts, Statuses, Categories) ---
  ipcMain.handle('desktop:master:list', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const entity = assertEntityType(args.entity);
    return store.listMasterRecords(uid, entity);
  });

  ipcMain.handle('desktop:master:upsertRemoteSnapshot', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const entity = assertEntityType(args.entity);
    if (!Array.isArray(args.records)) {
      throw new Error('Invalid IPC argument: records must be an array.');
    }
    store.upsertRemoteMasterSnapshot(uid, entity, args.records);
    return { ok: true };
  });

  ipcMain.handle('desktop:master:mutateLocal', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const entity = assertEntityType(args.entity);
    const action = args.action;
    if (action !== 'create' && action !== 'update' && action !== 'delete') {
      throw new Error('Invalid master mutation action.');
    }
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const payload = args.payload ? assertPlainObject(args.payload, 'payload') : {};
    return store.mutateMasterLocal(uid, entity, action, id, payload);
  });

  // --- Sync Queue & Conflicts ---
  ipcMain.handle('desktop:sync:getSummary', (_event, rawUid: unknown) => {
    const uid = requireActiveOwner(rawUid);
    return store.getSyncStatusSummary(uid);
  });

  ipcMain.handle('desktop:sync:listQueue', (_event, rawUid: unknown) => {
    const uid = requireActiveOwner(rawUid);
    return store.listQueueItems(uid);
  });

  ipcMain.handle('desktop:sync:claimNextOp', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const leaseToken = assertNonEmptyString(args.leaseToken, 'leaseToken');
    const leaseTtlMs = typeof args.leaseTtlMs === 'number' ? args.leaseTtlMs : 30_000;
    const ignoreBackoff = Boolean(args.ignoreBackoff);
    return store.claimNextQueueOp(uid, leaseToken, leaseTtlMs, ignoreBackoff);
  });

  ipcMain.handle('desktop:sync:markOpSynced', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const opId = assertNonEmptyString(args.opId, 'opId');
    const leaseToken = assertNonEmptyString(args.leaseToken, 'leaseToken');
    const ack = args.ack ? assertPlainObject(args.ack, 'ack') : {};
    store.markQueueOpSynced(uid, opId, leaseToken, ack);
    return { ok: true };
  });

  ipcMain.handle('desktop:sync:markOpFailed', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const opId = assertNonEmptyString(args.opId, 'opId');
    const leaseToken = assertNonEmptyString(args.leaseToken, 'leaseToken');
    const errorMessage = typeof args.errorMessage === 'string' ? args.errorMessage : 'Sync failed';
    const backoffMs = typeof args.backoffMs === 'number' ? args.backoffMs : 5_000;
    store.markQueueOpFailed(uid, opId, leaseToken, errorMessage, backoffMs);
    return { ok: true };
  });

  ipcMain.handle('desktop:sync:recordConflict', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const input = assertPlainObject(args.conflict, 'conflict');
    return store.recordConflict(uid, {
      entityId: assertNonEmptyString(input.entityId, 'conflict.entityId'),
      opId: assertNonEmptyString(input.opId, 'conflict.opId'),
      leaseToken: assertNonEmptyString(input.leaseToken, 'conflict.leaseToken'),
      conflictType: input.conflictType === 'delete_modify' ? 'delete_modify' : 'edit_edit',
      baseRevision: Number(input.baseRevision || 0),
      localRevision: Number(input.localRevision || 0),
      serverRevision: Number(input.serverRevision || 0),
      basePayload:
        input.basePayload && typeof input.basePayload === 'object'
          ? (input.basePayload as Record<string, unknown>)
          : null,
      localPayload: assertPlainObject(input.localPayload, 'conflict.localPayload'),
      serverPayload:
        input.serverPayload && typeof input.serverPayload === 'object'
          ? (input.serverPayload as Record<string, unknown>)
          : null,
      changedFields: Array.isArray(input.changedFields)
        ? input.changedFields.map((f) => String(f))
        : [],
    });
  });

  ipcMain.handle('desktop:sync:listOpenConflicts', (_event, rawUid: unknown) => {
    const uid = requireActiveOwner(rawUid);
    return store.listOpenConflicts(uid);
  });

  ipcMain.handle('desktop:sync:resolveConflict', (_event, rawArgs: unknown) => {
    const args = assertPlainObject(rawArgs, 'args');
    const uid = requireActiveOwner(args.ownerUid);
    const conflictId = assertNonEmptyString(args.conflictId, 'conflictId');
    const strategy = args.strategy;
    if (strategy !== 'keep_local' && strategy !== 'keep_server' && strategy !== 'keep_both') {
      throw new Error('Invalid conflict resolution strategy.');
    }
    return store.resolveConflict(uid, conflictId, strategy);
  });
}
