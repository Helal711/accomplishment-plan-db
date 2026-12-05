import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { auth } from '../firebase/config';
import {
  createMasterWithDeterministicId,
  createTaskWithDeterministicId,
  deleteAccount,
  deleteCategory,
  deleteStatus,
  deleteTask,
  fetchServerTaskDocument,
  probeFirestoreConnectivity,
  updateAccount,
  updateCategory,
  updateTaskWithServerAck,
} from '../firebase/db';
import { getElectronDesktopAPI, isDesktopApp } from '../data/electronBridge';
import { getDesktopAdapter, notifyDesktopRepositoryRefresh } from '../data/repository';
import {
  CloudSyncTransport,
  DesktopSyncEngine,
  SyncEngineSnapshot,
} from '../sync/syncEngine';
import { useAuth } from './AuthContext';

interface SyncContextValue {
  isDesktop: boolean;
  snapshot: SyncEngineSnapshot;
  syncNow: () => Promise<void>;
  resolveConflict: (
    conflictId: string,
    strategy: 'keep_local' | 'keep_server' | 'keep_both'
  ) => Promise<void>;
  openConflictModal: () => void;
  closeConflictModal: () => void;
  isConflictModalOpen: boolean;
}

const DEFAULT_WEB_SNAPSHOT: SyncEngineSnapshot = {
  statusLabel: 'Online - Synced',
  isOnline: true,
  isSyncing: false,
  pendingCount: 0,
  failedCount: 0,
  conflictCount: 0,
  lastSyncedAtMs: null,
  lastError: null,
  openConflicts: [],
};

const SyncContext = createContext<SyncContextValue>({
  isDesktop: false,
  snapshot: DEFAULT_WEB_SNAPSHOT,
  syncNow: async () => {},
  resolveConflict: async () => {},
  openConflictModal: () => {},
  closeConflictModal: () => {},
  isConflictModalOpen: false,
});

function createFirebaseCloudTransport(): CloudSyncTransport {
  return {
    isAuthenticatedFor: (ownerUid: string) => auth.currentUser?.uid === ownerUid,
    probeConnectivity: (ownerUid: string) => probeFirestoreConnectivity(ownerUid),
    fetchServerTask: (taskId: string) => fetchServerTaskDocument(taskId),
    createTask: (taskId, payload, clientOpId) =>
      createTaskWithDeterministicId(taskId, payload, clientOpId),
    updateTask: (taskId, payload, nextRevision, clientOpId) =>
      updateTaskWithServerAck(taskId, payload, nextRevision, clientOpId),
    deleteTask: (taskId, monthYear, ownerUid) => deleteTask(taskId, monthYear, ownerUid),
    createMaster: (collectionName, docId, payload) =>
      createMasterWithDeterministicId(collectionName, docId, payload),
    updateMaster: async (collectionName, docId, payload) => {
      if (collectionName === 'Account_List') {
        await updateAccount(docId, {
          ...(typeof payload.accountName === 'string' ? { accountName: payload.accountName } : {}),
          ...(typeof payload.accountCode === 'string' ? { accountCode: payload.accountCode } : {}),
        });
      } else if (collectionName === 'Category_List' && typeof payload.categoryName === 'string') {
        await updateCategory(docId, payload.categoryName);
      }
    },
    deleteMaster: async (collectionName, docId) => {
      if (collectionName === 'Account_List') {
        await deleteAccount(docId);
      } else if (collectionName === 'Status_List') {
        await deleteStatus(docId);
      } else if (collectionName === 'Category_List') {
        await deleteCategory(docId);
      }
    },
  };
}

export const SyncProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { currentUser, isOfflineSession } = useAuth();
  const desktop = isDesktopApp();
  const [snapshot, setSnapshot] = useState<SyncEngineSnapshot>(DEFAULT_WEB_SNAPSHOT);
  const [isConflictModalOpen, setIsConflictModalOpen] = useState(false);
  const engineRef = useRef<DesktopSyncEngine | null>(null);

  // Initialize dedicated DesktopSyncEngine strictly in Electron Desktop mode
  useEffect(() => {
    if (!desktop) return;
    const api = getElectronDesktopAPI();
    if (!api) return;

    const engine = new DesktopSyncEngine({
      store: api.sync,
      transport: createFirebaseCloudTransport(),
      onDataMutated: () => notifyDesktopRepositoryRefresh('all'),
    });
    engineRef.current = engine;

    const unsub = engine.subscribe((nextSnap) => {
      setSnapshot(nextSnap);
    });

    // Connect adapter local writes -> immediate background sync attempt
    const desktopAdapter = getDesktopAdapter();
    desktopAdapter?.setMutationQueuedHandler(() => {
      void engine.refreshSummary().then(() => engine.syncNow());
    });

    return () => {
      desktopAdapter?.setMutationQueuedHandler(null);
      unsub();
      engineRef.current = null;
    };
  }, [desktop]);

  // Bind active user, online/offline listeners, and periodic connectivity/retry loop
  useEffect(() => {
    if (!desktop || !engineRef.current) return;
    const engine = engineRef.current;

    if (!currentUser) {
      engine.setActiveUser(null);
      setIsConflictModalOpen(false);
      return;
    }

    engine.setActiveUser(currentUser.uid);

    const runInitialCheck = async () => {
      await engine.refreshSummary();
      if (!isOfflineSession) {
        await engine.syncNow();
      } else {
        await engine.checkConnectivity();
      }
    };
    void runInitialCheck();

    const handleOnline = () => {
      void engine.syncNow({ ignoreBackoff: true });
    };
    const handleOffline = () => {
      engine.setOnlineHint(false);
      void engine.refreshSummary();
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // Periodic heartbeat (every 20s): verifies true Firestore reachability & retries backed-off ops
    const intervalId = window.setInterval(() => {
      void engine.syncNow();
    }, 20_000);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.clearInterval(intervalId);
    };
  }, [desktop, currentUser, isOfflineSession]);

  const value = useMemo<SyncContextValue>(
    () => ({
      isDesktop: desktop,
      snapshot,
      syncNow: async () => {
        if (!engineRef.current) return;
        await engineRef.current.syncNow({ ignoreBackoff: true });
      },
      resolveConflict: async (conflictId, strategy) => {
        if (!engineRef.current) return;
        await engineRef.current.resolveConflict(conflictId, strategy);
      },
      openConflictModal: () => setIsConflictModalOpen(true),
      closeConflictModal: () => setIsConflictModalOpen(false),
      isConflictModalOpen,
    }),
    [desktop, snapshot, isConflictModalOpen]
  );

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
};

export function useSync(): SyncContextValue {
  return useContext(SyncContext);
}
