import { contextBridge, ipcRenderer } from 'electron';

/**
 * Minimal, strictly scoped Preload API exposed to the React Renderer Process.
 * - `contextIsolation: true`
 * - `nodeIntegration: false`
 * - `sandbox: true`
 * - Zero direct SQLite, Node.js, or arbitrary filesystem access exposed to React.
 */
const electronDesktopApi = {
  isDesktop: true as const,

  getInfo: () => ipcRenderer.invoke('desktop:getInfo'),

  auth: {
    recordOnlineLogin: (profile: {
      uid: string;
      email: string | null;
      displayName: string | null;
      photoURL: string | null;
    }) => ipcRenderer.invoke('desktop:auth:recordOnlineLogin', profile),
    getOfflineEligibility: () => ipcRenderer.invoke('desktop:auth:getOfflineEligibility'),
    unlockOfflineSession: () => ipcRenderer.invoke('desktop:auth:unlockOfflineSession'),
    checkLogoutStatus: (ownerUid: string) =>
      ipcRenderer.invoke('desktop:auth:checkLogoutStatus', ownerUid),
    logout: (ownerUid: string, purgeLocalCache: boolean) =>
      ipcRenderer.invoke('desktop:auth:logout', { ownerUid, purgeLocalCache }),
  },

  tasks: {
    list: (ownerUid: string, monthYear: string) =>
      ipcRenderer.invoke('desktop:tasks:list', { ownerUid, monthYear }),
    getById: (ownerUid: string, taskId: string) =>
      ipcRenderer.invoke('desktop:tasks:getById', { ownerUid, taskId }),
    getNextNumber: (ownerUid: string, monthYear: string) =>
      ipcRenderer.invoke('desktop:tasks:getNextNumber', { ownerUid, monthYear }),
    createLocal: (ownerUid: string, payload: Record<string, unknown>) =>
      ipcRenderer.invoke('desktop:tasks:createLocal', { ownerUid, payload }),
    updateLocal: (
      ownerUid: string,
      taskId: string,
      updates: Record<string, unknown>,
      opType: 'task_update' | 'task_quick_status' = 'task_update'
    ) =>
      ipcRenderer.invoke('desktop:tasks:updateLocal', { ownerUid, taskId, updates, opType }),
    deleteLocal: (ownerUid: string, taskId: string, monthYear?: string) =>
      ipcRenderer.invoke('desktop:tasks:deleteLocal', { ownerUid, taskId, monthYear }),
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
    ) =>
      ipcRenderer.invoke('desktop:tasks:upsertRemoteSnapshot', { ownerUid, monthYear, tasks }),
  },

  master: {
    list: (ownerUid: string, entity: 'account' | 'status' | 'category') =>
      ipcRenderer.invoke('desktop:master:list', { ownerUid, entity }),
    upsertRemoteSnapshot: (
      ownerUid: string,
      entity: 'account' | 'status' | 'category',
      records: Array<{ id: string; payload: Record<string, unknown> }>
    ) =>
      ipcRenderer.invoke('desktop:master:upsertRemoteSnapshot', { ownerUid, entity, records }),
    mutateLocal: (
      ownerUid: string,
      entity: 'account' | 'status' | 'category',
      action: 'create' | 'update' | 'delete',
      id: string,
      payload?: Record<string, unknown>
    ) =>
      ipcRenderer.invoke('desktop:master:mutateLocal', { ownerUid, entity, action, id, payload }),
  },

  sync: {
    getSummary: (ownerUid: string) => ipcRenderer.invoke('desktop:sync:getSummary', ownerUid),
    listQueue: (ownerUid: string) => ipcRenderer.invoke('desktop:sync:listQueue', ownerUid),
    claimNextOp: (
      ownerUid: string,
      leaseToken: string,
      leaseTtlMs: number = 30_000,
      ignoreBackoff: boolean = false
    ) =>
      ipcRenderer.invoke('desktop:sync:claimNextOp', {
        ownerUid,
        leaseToken,
        leaseTtlMs,
        ignoreBackoff,
      }),
    markOpSynced: (
      ownerUid: string,
      opId: string,
      leaseToken: string,
      ack: Record<string, unknown>
    ) => ipcRenderer.invoke('desktop:sync:markOpSynced', { ownerUid, opId, leaseToken, ack }),
    markOpFailed: (
      ownerUid: string,
      opId: string,
      leaseToken: string,
      errorMessage: string,
      backoffMs: number
    ) =>
      ipcRenderer.invoke('desktop:sync:markOpFailed', {
        ownerUid,
        opId,
        leaseToken,
        errorMessage,
        backoffMs,
      }),
    recordConflict: (ownerUid: string, conflict: Record<string, unknown>) =>
      ipcRenderer.invoke('desktop:sync:recordConflict', { ownerUid, conflict }),
    listOpenConflicts: (ownerUid: string) =>
      ipcRenderer.invoke('desktop:sync:listOpenConflicts', ownerUid),
    resolveConflict: (
      ownerUid: string,
      conflictId: string,
      strategy: 'keep_local' | 'keep_server' | 'keep_both'
    ) =>
      ipcRenderer.invoke('desktop:sync:resolveConflict', { ownerUid, conflictId, strategy }),
  },
};

contextBridge.exposeInMainWorld('electronDesktopAPI', electronDesktopApi);
