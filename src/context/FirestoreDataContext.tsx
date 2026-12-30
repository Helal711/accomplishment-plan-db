import React, { createContext, useContext, useEffect, useMemo, useRef, useState, ReactNode } from 'react';
import { isDesktopApp } from '../data/electronBridge';
import {
  initializeUserWorkspace,
  subscribeToAccounts,
  subscribeToAllUserTasks,
  subscribeToCategories,
  subscribeToStatuses,
} from '../firebase/db';
import { AccountItem, CategoryItem, StatusItem, TaskItem } from '../types';
import { useAuth } from './AuthContext';

const WORKSPACE_INIT_STORAGE_PREFIX = 'apdb_workspace_init_v1_';

function hasLocalWorkspaceInitFlag(uid: string): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(`${WORKSPACE_INIT_STORAGE_PREFIX}${uid}`) === '1';
  } catch {
    return false;
  }
}

function setLocalWorkspaceInitFlag(uid: string): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(`${WORKSPACE_INIT_STORAGE_PREFIX}${uid}`, '1');
    }
  } catch {
    // Ignore storage quota/access errors
  }
}

interface FirestoreDataContextValue {
  /** True on Web / Android WebView; false on Electron Desktop (which uses SQLite adapters). */
  enabled: boolean;
  /** The ownerUid that the currently exposed snapshot data belongs to (null when empty/loading switch). */
  dataUid: string | null;
  allTasks: TaskItem[];
  eligibleSettlementTasks: TaskItem[];
  doneTaskIds: string[];
  tasksFromCache: boolean;
  tasksVersion: number;
  loadingTasks: boolean;
  tasksError: Error | null;
  accounts: AccountItem[];
  statuses: StatusItem[];
  categories: CategoryItem[];
}

const DEFAULT_VALUE: FirestoreDataContextValue = {
  enabled: false,
  dataUid: null,
  allTasks: [],
  eligibleSettlementTasks: [],
  doneTaskIds: [],
  tasksFromCache: false,
  tasksVersion: 0,
  loadingTasks: false,
  tasksError: null,
  accounts: [],
  statuses: [],
  categories: [],
};

const FirestoreDataContext = createContext<FirestoreDataContextValue>(DEFAULT_VALUE);

/**
 * Shared single-subscription Firestore data layer for Web and Android WebView.
 *
 * Guarantees at most 4 active snapshot listeners per authenticated user:
 *  1. Tasks (ownerUid == uid) -> shared by Dashboard (client-side month filter),
 *     TaskFormPage fallback lookup, and AdvanceSettlementContext.
 *  2. Account_List -> shared by Dashboard & TaskFormPage (0 re-reads on navigation).
 *  3. Status_List -> shared by Dashboard & TaskFormPage (0 re-reads on navigation).
 *  4. Category_List -> shared by Dashboard & TaskFormPage (0 re-reads on navigation).
 *
 * Also avoids running `initializeUserWorkspace`'s 3 full-collection `getDocs` scans (~180 reads)
 * for returning users by inspecting the already-open server snapshots first.
 */
export const FirestoreDataProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { currentUser } = useAuth();
  const enabled = !isDesktopApp();
  const activeUid = enabled ? currentUser?.uid || null : null;

  const [stateUid, setStateUid] = useState<string | null>(null);
  const [allTasks, setAllTasks] = useState<TaskItem[]>([]);
  const [eligibleSettlementTasks, setEligibleSettlementTasks] = useState<TaskItem[]>([]);
  const [doneTaskIds, setDoneTaskIds] = useState<string[]>([]);
  const [tasksFromCache, setTasksFromCache] = useState<boolean>(false);
  const [tasksVersion, setTasksVersion] = useState<number>(0);
  const [loadingTasks, setLoadingTasks] = useState<boolean>(false);
  const [tasksError, setTasksError] = useState<Error | null>(null);

  const [accounts, setAccounts] = useState<AccountItem[]>([]);
  const [statuses, setStatuses] = useState<StatusItem[]>([]);
  const [categories, setCategories] = useState<CategoryItem[]>([]);

  const initAttemptedUidsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!activeUid) {
      setStateUid(null);
      setAllTasks([]);
      setEligibleSettlementTasks([]);
      setDoneTaskIds([]);
      setTasksFromCache(false);
      setTasksVersion(0);
      setLoadingTasks(false);
      setTasksError(null);
      setAccounts([]);
      setStatuses([]);
      setCategories([]);
      return;
    }

    let isMounted = true;
    setStateUid(activeUid);
    setAllTasks([]);
    setEligibleSettlementTasks([]);
    setDoneTaskIds([]);
    setTasksFromCache(false);
    setTasksVersion(0);
    setLoadingTasks(true);
    setTasksError(null);
    setAccounts([]);
    setStatuses([]);
    setCategories([]);

    // Track first authoritative server snapshots for zero-cost workspace init detection
    const serverState = {
      accountsReady: false,
      accountsCount: 0,
      statusesReady: false,
      statusesCount: 0,
      categoriesReady: false,
      categoriesCount: 0,
    };

    const maybeInitializeNewWorkspace = () => {
      if (!isMounted) return;
      if (!serverState.accountsReady || !serverState.statusesReady || !serverState.categoriesReady) {
        return;
      }

      const hasAnyData =
        serverState.accountsCount > 0 ||
        serverState.statusesCount > 0 ||
        serverState.categoriesCount > 0;

      if (hasAnyData) {
        // Only persist the initialized flag once server snapshots confirm data exists
        setLocalWorkspaceInitFlag(activeUid);
        return;
      }

      if (hasLocalWorkspaceInitFlag(activeUid) || initAttemptedUidsRef.current.has(activeUid)) {
        return;
      }

      // Brand-new user with empty server collections: seed defaults once.
      // Intentionally do NOT set the localStorage flag until a subsequent server snapshot confirms
      // documents exist, because initializeUserWorkspace handles its own errors without throwing.
      initAttemptedUidsRef.current.add(activeUid);
      void initializeUserWorkspace(activeUid).catch((err) => {
        initAttemptedUidsRef.current.delete(activeUid);
        console.error('[FirestoreDataContext] Workspace init error:', err);
      });
    };

    const unsubTasks = subscribeToAllUserTasks(
      activeUid,
      (payload) => {
        if (!isMounted) return;
        setStateUid(activeUid);
        setAllTasks(payload.allTasks);
        setEligibleSettlementTasks(payload.eligibleSettlementTasks);
        setDoneTaskIds(payload.doneTaskIds);
        setTasksFromCache(payload.fromCache);
        setTasksVersion((v) => v + 1);
        setLoadingTasks(false);
        setTasksError(null);
      },
      (err) => {
        if (!isMounted) return;
        setTasksError(err);
        setLoadingTasks(false);
      }
    );

    const unsubAccounts = subscribeToAccounts(activeUid, (items, meta) => {
      if (!isMounted) return;
      setAccounts(items);
      if (!meta?.fromCache) {
        serverState.accountsReady = true;
        serverState.accountsCount = items.length;
        maybeInitializeNewWorkspace();
      }
    });

    const unsubStatuses = subscribeToStatuses(activeUid, (items, meta) => {
      if (!isMounted) return;
      setStatuses(items);
      if (!meta?.fromCache) {
        serverState.statusesReady = true;
        serverState.statusesCount = items.length;
        maybeInitializeNewWorkspace();
      }
    });

    const unsubCategories = subscribeToCategories(activeUid, (items, meta) => {
      if (!isMounted) return;
      setCategories(items);
      if (!meta?.fromCache) {
        serverState.categoriesReady = true;
        serverState.categoriesCount = items.length;
        maybeInitializeNewWorkspace();
      }
    });

    return () => {
      isMounted = false;
      unsubTasks();
      unsubAccounts();
      unsubStatuses();
      unsubCategories();
    };
  }, [activeUid]);

  const value = useMemo<FirestoreDataContextValue>(() => {
    const isMatchedUid = Boolean(activeUid && stateUid === activeUid);
    if (!enabled || !isMatchedUid) {
      return {
        ...DEFAULT_VALUE,
        enabled,
        loadingTasks: Boolean(enabled && activeUid),
      };
    }

    return {
      enabled,
      dataUid: stateUid,
      allTasks,
      eligibleSettlementTasks,
      doneTaskIds,
      tasksFromCache,
      tasksVersion,
      loadingTasks,
      tasksError,
      accounts,
      statuses,
      categories,
    };
  }, [
    enabled,
    activeUid,
    stateUid,
    allTasks,
    eligibleSettlementTasks,
    doneTaskIds,
    tasksFromCache,
    tasksVersion,
    loadingTasks,
    tasksError,
    accounts,
    statuses,
    categories,
  ]);

  return (
    <FirestoreDataContext.Provider value={value}>
      {children}
    </FirestoreDataContext.Provider>
  );
};

export function useFirestoreData(): FirestoreDataContextValue {
  return useContext(FirestoreDataContext);
}
