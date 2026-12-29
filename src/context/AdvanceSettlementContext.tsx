import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  ReactNode,
} from 'react';
import { useAuth } from './AuthContext';
import { isDesktopApp } from '../data/electronBridge';
import { subscribeToAdvanceSettlementTasks } from '../firebase/db';
import { TaskItem } from '../types';
import {
  ADVANCE_SETTLEMENT_MESSAGE,
  AdvanceSettlementEvaluation,
  evaluateAdvanceSettlement,
  formatDhakaMonthLabel,
  getDhakaDateKey,
  getDhakaMonthKey,
  getMsUntilNextDhakaMidnight,
  isFinalDoneStatus,
} from '../utils/advanceSettlement';
import {
  MonthlyNotificationHistoryMap,
  ReminderDispatchMap,
  StoredSettlementNotification,
  clearNotificationHistoryForMonth,
  collectTrackedLocalTaskIds,
  createTabInstanceId,
  filterNotificationsForDhakaMonth,
  getNotificationBroadcastChannelName,
  getNotificationHistoryStorageKey,
  getNotificationStateStorageKey,
  getSafeLocalStorage,
  isPermissionPromptDismissed,
  loadAllNotificationHistory,
  loadDispatchMap,
  markAllNotificationsDismissedForMonth,
  markNotificationDismissed,
  pruneNotificationHistoryToActiveMonth,
  removeNotificationsForTasks,
  saveNotificationsToHistory,
  setPermissionPromptDismissed,
  tryClaimReminderDispatch,
} from '../utils/advanceNotificationManager';
import {
  NotificationPermissionState,
  NotificationPlatform,
  buildSettlementNotificationTitle,
  dispatchSystemNotification,
  dismissAllSystemNotifications,
  dismissSystemNotification,
  getActiveNotificationPlatform,
  getSystemNotificationPermission,
  requestSystemNotificationPermission,
} from '../utils/notificationBridge';

export type ActiveSettlementAlert = StoredSettlementNotification;

export interface EvaluatedSettlementTask {
  task: TaskItem;
  evaluation: AdvanceSettlementEvaluation;
}

interface AdvanceSettlementContextValue {
  isEnabled: boolean;
  nowMs: number;
  currentMonthKey: string;
  currentMonthLabel: string;
  trackedTasks: EvaluatedSettlementTask[];
  activeCountdownTasks: EvaluatedSettlementTask[];
  dangerTasks: EvaluatedSettlementTask[];
  overdueTasks: EvaluatedSettlementTask[];
  legacyMissingDateTasks: EvaluatedSettlementTask[];
  activeToasts: ActiveSettlementAlert[];
  monthNotifications: ActiveSettlementAlert[];
  currentMonthHistoryCount: number;
  dismissToast: (alertId: string) => void;
  dismissAllToasts: () => void;
  dismissNotification: (alertId: string) => void;
  dismissAllNotifications: () => void;
  clearMonthHistory: (monthKey?: string) => { clearedCount: number; clearedTaskIds: string[] };
  permissionState: NotificationPermissionState;
  notificationPlatform: NotificationPlatform;
  shouldShowEnablePrompt: boolean;
  enableSystemNotifications: () => Promise<NotificationPermissionState>;
  dismissPermissionPrompt: () => void;
}

const DEFAULT_MONTH_KEY = getDhakaMonthKey(Date.now());

const DEFAULT_CONTEXT_VALUE: AdvanceSettlementContextValue = {
  isEnabled: false,
  nowMs: Date.now(),
  currentMonthKey: DEFAULT_MONTH_KEY,
  currentMonthLabel: formatDhakaMonthLabel(DEFAULT_MONTH_KEY),
  trackedTasks: [],
  activeCountdownTasks: [],
  dangerTasks: [],
  overdueTasks: [],
  legacyMissingDateTasks: [],
  activeToasts: [],
  monthNotifications: [],
  currentMonthHistoryCount: 0,
  dismissToast: () => {},
  dismissAllToasts: () => {},
  dismissNotification: () => {},
  dismissAllNotifications: () => {},
  clearMonthHistory: () => ({ clearedCount: 0, clearedTaskIds: [] }),
  permissionState: 'unsupported',
  notificationPlatform: 'in_app_only',
  shouldShowEnablePrompt: false,
  enableSystemNotifications: async () => 'unsupported',
  dismissPermissionPrompt: () => {},
};

const AdvanceSettlementContext = createContext<AdvanceSettlementContextValue>(DEFAULT_CONTEXT_VALUE);

const PERIODIC_CHECK_INTERVAL_MS = 60_000;
const MAX_VISIBLE_TOASTS = 5;

export const AdvanceSettlementProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { currentUser } = useAuth();
  const isEnabled = !isDesktopApp();
  const activeUid = isEnabled ? currentUser?.uid || null : null;

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [rawEligibleTasks, setRawEligibleTasks] = useState<TaskItem[]>([]);
  const [activeToasts, setActiveToasts] = useState<ActiveSettlementAlert[]>([]);
  const [notificationHistory, setNotificationHistory] = useState<MonthlyNotificationHistoryMap>({});
  const [permissionState, setPermissionState] = useState<NotificationPermissionState>(() =>
    isEnabled ? getSystemNotificationPermission() : 'unsupported'
  );
  const [notificationPlatform, setNotificationPlatform] = useState<NotificationPlatform>(() =>
    isEnabled ? getActiveNotificationPlatform() : 'in_app_only'
  );
  const [promptDismissed, setPromptDismissed] = useState<boolean>(false);

  const tabIdRef = useRef<string>(createTabInstanceId());
  const memoryFallbackRef = useRef<ReminderDispatchMap>({});
  const memoryHistoryFallbackRef = useRef<MonthlyNotificationHistoryMap>({});
  const broadcastChannelRef = useRef<BroadcastChannel | null>(null);
  const latestTasksRef = useRef<TaskItem[]>([]);
  const prevEligibleIdsRef = useRef<Set<string>>(new Set());
  const activeToastsRef = useRef<ActiveSettlementAlert[]>([]);
  latestTasksRef.current = rawEligibleTasks;
  activeToastsRef.current = activeToasts;

  const currentMonthKey = useMemo(() => getDhakaMonthKey(nowMs), [nowMs]);
  const currentMonthLabel = useMemo(() => formatDhakaMonthLabel(currentMonthKey), [currentMonthKey]);
  const currentMonthKeyRef = useRef<string>(currentMonthKey);
  currentMonthKeyRef.current = currentMonthKey;

  const eligibleTaskIds = useMemo(
    () => new Set(rawEligibleTasks.map((t) => t.id)),
    [rawEligibleTasks]
  );

  // Cleanly removes all notification history, dispatch records, active toasts,
  // browser notifications, and Android native notifications for completed/deleted/reassigned tasks.
  const cleanupCompletedTasks = useCallback(
    (taskIds: readonly string[], options?: { broadcast?: boolean; forceSystemCancel?: boolean }) => {
      if (!activeUid || taskIds.length === 0) return;

      const uniqueIds = Array.from(new Set(taskIds.filter(Boolean)));
      if (uniqueIds.length === 0) return;

      const storage = getSafeLocalStorage();
      const targetSet = new Set(uniqueIds);

      const {
        removedTaskIds,
        removedHistoryCount,
        removedDispatchCount,
        history: nextHistory,
      } = removeNotificationsForTasks({
        uid: activeUid,
        taskIds: uniqueIds,
        storage,
        memoryDispatchFallback: memoryFallbackRef.current,
        memoryHistoryFallback: memoryHistoryFallbackRef.current,
      });

      const activeMonthKey = currentMonthKeyRef.current;
      const prunedHistory = pruneNotificationHistoryToActiveMonth(
        activeUid,
        activeMonthKey,
        storage,
        memoryHistoryFallbackRef.current
      );

      // Update React history state strictly with active month data
      if (removedHistoryCount > 0 || Object.keys(nextHistory).length !== Object.keys(prunedHistory).length) {
        setNotificationHistory({ ...prunedHistory });
      } else {
        setNotificationHistory((prev) => {
          const prevBucket = prev[activeMonthKey] || [];
          const nextBucket = prevBucket.filter((item) => !targetSet.has(item.taskId));
          if (nextBucket.length === prevBucket.length) return prev;
          return nextBucket.length > 0 ? { [activeMonthKey]: nextBucket } : {};
        });
      }

      const hadVisibleToast = activeToastsRef.current.some((alert) => targetSet.has(alert.taskId));
      setActiveToasts((prev) => prev.filter((alert) => !targetSet.has(alert.taskId)));

      const idsToCancelSystem = new Set<string>(removedTaskIds);
      if (options?.forceSystemCancel) {
        for (const id of uniqueIds) idsToCancelSystem.add(id);
      } else {
        for (const toast of activeToastsRef.current) {
          if (targetSet.has(toast.taskId)) idsToCancelSystem.add(toast.taskId);
        }
      }
      for (const taskId of idsToCancelSystem) {
        dismissSystemNotification(taskId);
      }

      if (
        (options?.broadcast ?? true) &&
        (removedHistoryCount > 0 || removedDispatchCount > 0 || hadVisibleToast || idsToCancelSystem.size > 0)
      ) {
        try {
          broadcastChannelRef.current?.postMessage({
            type: 'tasks_cleaned_up',
            taskIds: Array.from(idsToCancelSystem.size > 0 ? idsToCancelSystem : targetSet),
            monthKey: activeMonthKey,
            tabId: tabIdRef.current,
          });
        } catch {
          // Ignore BroadcastChannel errors
        }
      }
    },
    [activeUid]
  );

  // Reset all state cleanly and hydrate ONLY the active Asia/Dhaka month's stored history on login/user switch
  useEffect(() => {
    if (!activeUid) {
      setRawEligibleTasks([]);
      setActiveToasts([]);
      setNotificationHistory({});
      memoryFallbackRef.current = {};
      memoryHistoryFallbackRef.current = {};
      prevEligibleIdsRef.current = new Set();
      setPromptDismissed(false);
      return;
    }

    const storage = getSafeLocalStorage();
    const activeMonthKey = getDhakaMonthKey(Date.now());
    const activeMonthHistory = pruneNotificationHistoryToActiveMonth(
      activeUid,
      activeMonthKey,
      storage
    );
    const hydratedDispatch = loadDispatchMap(activeUid, storage);

    setPromptDismissed(isPermissionPromptDismissed(activeUid, storage));
    setPermissionState(getSystemNotificationPermission());
    setNotificationPlatform(getActiveNotificationPlatform());
    setActiveToasts([]);
    setNotificationHistory(activeMonthHistory);
    memoryFallbackRef.current = { ...hydratedDispatch };
    memoryHistoryFallbackRef.current = { ...activeMonthHistory };
    prevEligibleIdsRef.current = new Set();
  }, [activeUid]);

  // Listen for Android WebView native permission callback events & tab focus
  useEffect(() => {
    if (!isEnabled) return;

    const syncPermission = () => {
      setPermissionState(getSystemNotificationPermission());
      setNotificationPlatform(getActiveNotificationPlatform());
    };

    const handleAndroidPermEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ status?: string }>).detail;
      if (detail?.status === 'granted' || detail?.status === 'denied' || detail?.status === 'default') {
        setPermissionState(detail.status);
      } else {
        syncPermission();
      }
      setNotificationPlatform(getActiveNotificationPlatform());
    };

    window.addEventListener('apdb-notification-permission-changed', handleAndroidPermEvent);
    window.addEventListener('focus', syncPermission);
    return () => {
      window.removeEventListener('apdb-notification-permission-changed', handleAndroidPermEvent);
      window.removeEventListener('focus', syncPermission);
    };
  }, [isEnabled]);

  // Subscribe strictly to authenticated user's tracked Advance Settlement tasks across all months
  // (continues through all intermediate statuses until final `Done`) and purge history for Done tasks
  useEffect(() => {
    if (!activeUid) return;

    const unsubscribe = subscribeToAdvanceSettlementTasks(
      activeUid,
      (tasks) => {
        const prevIds = prevEligibleIdsRef.current;
        const nextIds = new Set(tasks.map((t) => t.id));
        const departedIds: string[] = [];
        for (const prevId of prevIds) {
          if (!nextIds.has(prevId)) {
            departedIds.push(prevId);
          }
        }
        prevEligibleIdsRef.current = nextIds;
        latestTasksRef.current = tasks;
        setRawEligibleTasks(tasks);

        if (departedIds.length > 0) {
          cleanupCompletedTasks(departedIds, { broadcast: true, forceSystemCancel: true });
        }
      },
      (err) => {
        console.warn('[AdvanceSettlement] Listener error:', err.message);
      },
      ({ doneTaskIds, fromCache }) => {
        const storage = getSafeLocalStorage();
        const storedHistory = loadAllNotificationHistory(activeUid, storage);
        const storedDispatch = loadDispatchMap(activeUid, storage);
        const trackedLocalIds = collectTrackedLocalTaskIds(storedHistory, storedDispatch);
        const trackedLocalSet = new Set(trackedLocalIds);

        const idsToClean = new Set<string>();

        // 1. Always purge final-Done tasks that still have local history, dispatch state, or active toast
        for (const doneId of doneTaskIds) {
          if (
            trackedLocalSet.has(doneId) ||
            activeToastsRef.current.some((alert) => alert.taskId === doneId)
          ) {
            idsToClean.add(doneId);
          }
        }

        // 2. When snapshot is authoritative (not offline cache), also purge deleted/reassigned orphan IDs
        if (!fromCache) {
          const currentEligibleIds = new Set(latestTasksRef.current.map((t) => t.id));
          for (const localId of trackedLocalIds) {
            if (!currentEligibleIds.has(localId)) {
              idsToClean.add(localId);
            }
          }
        }

        if (idsToClean.size > 0) {
          cleanupCompletedTasks(Array.from(idsToClean), { broadcast: true, forceSystemCancel: true });
        }
      }
    );

    return () => {
      unsubscribe();
    };
  }, [activeUid, cleanupCompletedTasks]);

  // Schedule exact Asia/Dhaka midnight rollover so Task Card day counts and month history roll over immediately
  useEffect(() => {
    if (!activeUid) return;

    let timeoutId: number | null = null;
    const scheduleMidnightTick = () => {
      const delay = getMsUntilNextDhakaMidnight(Date.now());
      timeoutId = window.setTimeout(() => {
        setNowMs(Date.now());
        scheduleMidnightTick();
      }, delay);
    };

    scheduleMidnightTick();
    return () => {
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [activeUid]);

  // Immediately purge old-month history from localStorage, memory cache, React state, and active toasts
  // whenever the Asia/Dhaka calendar month changes (e.g. Dec 2026 -> Jan 2027).
  // Dispatch records stay untouched so unfinished tasks keep receiving scheduled reminders.
  useEffect(() => {
    if (!activeUid) return;
    const storage = getSafeLocalStorage();
    const prunedHistory = pruneNotificationHistoryToActiveMonth(
      activeUid,
      currentMonthKey,
      storage,
      memoryHistoryFallbackRef.current
    );
    setNotificationHistory({ ...prunedHistory });
    setActiveToasts((prev) =>
      prev.filter(
        (alert) =>
          eligibleTaskIds.has(alert.taskId) &&
          alert.generatedMonthKey === currentMonthKey &&
          !alert.dismissed
      )
    );
  }, [activeUid, currentMonthKey, eligibleTaskIds]);

  // Core evaluation & deduplicated reminder dispatcher
  const runReminderCheck = useCallback(
    (checkTimeMs: number) => {
      if (!activeUid) return;

      const storage = getSafeLocalStorage();
      const checkMonthKey = getDhakaMonthKey(checkTimeMs);
      const checkDateKey = getDhakaDateKey(checkTimeMs);

      // Ensure underlying history state is strictly aligned with the active Asia/Dhaka month
      if (checkMonthKey !== currentMonthKeyRef.current) {
        currentMonthKeyRef.current = checkMonthKey;
        const pruned = pruneNotificationHistoryToActiveMonth(
          activeUid,
          checkMonthKey,
          storage,
          memoryHistoryFallbackRef.current
        );
        setNotificationHistory({ ...pruned });
        setActiveToasts((prev) => prev.filter((a) => a.generatedMonthKey === checkMonthKey));
      }

      const tasks = latestTasksRef.current;
      if (tasks.length === 0) return;

      const newAlerts: ActiveSettlementAlert[] = [];

      for (const task of tasks) {
        if (!task.id || (task.ownerUid && task.ownerUid !== activeUid)) continue;
        if (isFinalDoneStatus(task.status)) continue;

        const evaluation = evaluateAdvanceSettlement(task, checkTimeMs);
        if (!evaluation.isEligible || !evaluation.hasValidAdvanceDoneDate || evaluation.dayCount === null) {
          continue;
        }

        const claimed = tryClaimReminderDispatch({
          uid: activeUid,
          taskId: task.id,
          evaluation,
          nowMs: checkTimeMs,
          tabId: tabIdRef.current,
          storage,
          memoryFallback: memoryFallbackRef.current,
        });

        if (!claimed) continue;

        const title = buildSettlementNotificationTitle({
          kind: claimed.kind,
          taskNumber: task.taskNumber,
          dayCount: evaluation.dayCount,
        });

        const deliveredViaSystem = dispatchSystemNotification({
          id: task.id,
          title,
          body: ADVANCE_SETTLEMENT_MESSAGE,
          kind: claimed.kind,
          urgent: evaluation.isDanger,
          overdue: evaluation.isOverdue,
          dayCount: evaluation.dayCount,
          taskNumber: task.taskNumber,
          formattedDate: evaluation.formattedDate || '',
        });

        const alertRecord: ActiveSettlementAlert = {
          alertId: `${task.id}_${checkTimeMs}_${claimed.kind}`,
          taskId: task.id,
          taskNumber: task.taskNumber,
          description: task.description || 'Untitled Task',
          monthYear: task.monthYear || '',
          status: task.status || '',
          formattedDate: evaluation.formattedDate || '',
          dayCount: evaluation.dayCount,
          kind: claimed.kind,
          title,
          message: ADVANCE_SETTLEMENT_MESSAGE,
          triggeredAtMs: checkTimeMs,
          generatedMonthKey: checkMonthKey,
          generatedDateKey: checkDateKey,
          cycleKey: claimed.cycleKey,
          deliveredViaSystem,
          dismissed: false,
        };

        // Broadcast to other open tabs for this user so they don't duplicate alerts
        try {
          broadcastChannelRef.current?.postMessage({
            type: 'reminder_dispatched',
            taskId: task.id,
            alertId: alertRecord.alertId,
            monthKey: checkMonthKey,
            atMs: checkTimeMs,
            tabId: tabIdRef.current,
          });
        } catch {
          // Ignore BroadcastChannel errors
        }

        newAlerts.push(alertRecord);
      }

      if (newAlerts.length > 0) {
        const updatedHistory = saveNotificationsToHistory(
          activeUid,
          newAlerts,
          storage,
          memoryHistoryFallbackRef.current,
          checkMonthKey
        );
        setNotificationHistory({ ...updatedHistory });

        setActiveToasts((prev) => {
          const newTaskIds = new Set(newAlerts.map((a) => a.taskId));
          const activeMonthKey = currentMonthKeyRef.current;
          const retained = prev.filter(
            (a) => !newTaskIds.has(a.taskId) && a.generatedMonthKey === activeMonthKey && !a.dismissed
          );
          const visibleNew = newAlerts.filter((a) => a.generatedMonthKey === activeMonthKey);
          const combined = [...visibleNew, ...retained].sort((a, b) => {
            if (b.dayCount !== a.dayCount) return b.dayCount - a.dayCount;
            return b.triggeredAtMs - a.triggeredAtMs;
          });
          return combined.slice(0, MAX_VISIBLE_TOASTS);
        });
      }
    },
    [activeUid]
  );

  // Set up BroadcastChannel + storage listener for cross-tab deduplication, history sync, dismissal sync, and Done cleanup
  useEffect(() => {
    if (!activeUid) return;

    const syncHistoryFromStorage = () => {
      const storage = getSafeLocalStorage();
      const activeMonthKey = currentMonthKeyRef.current;
      const freshHistory = pruneNotificationHistoryToActiveMonth(
        activeUid,
        activeMonthKey,
        storage,
        memoryHistoryFallbackRef.current
      );
      setNotificationHistory({ ...freshHistory });
      return freshHistory;
    };

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(getNotificationBroadcastChannelName(activeUid));
        broadcastChannelRef.current = channel;
        channel.onmessage = (event) => {
          const msg = event.data as {
            type?: string;
            taskId?: string;
            taskIds?: string[];
            alertId?: string;
            monthKey?: string;
            tabId?: string;
          } | null;
          if (!msg || msg.tabId === tabIdRef.current) return;

          if (msg.type === 'tasks_cleaned_up' && Array.isArray(msg.taskIds) && msg.taskIds.length > 0) {
            const removedSet = new Set(msg.taskIds);
            setActiveToasts((prev) => prev.filter((a) => !removedSet.has(a.taskId)));
            for (const taskId of removedSet) {
              dismissSystemNotification(taskId);
            }
            const freshDispatch = loadDispatchMap(activeUid, getSafeLocalStorage());
            memoryFallbackRef.current = { ...freshDispatch };
            syncHistoryFromStorage();
          } else if (msg.type === 'reminder_dispatched' && msg.taskId) {
            setActiveToasts((prev) => prev.filter((a) => a.taskId !== msg.taskId));
            // Strictly keep only active Asia/Dhaka month entries
            syncHistoryFromStorage();
          } else if (msg.type === 'notification_dismissed' && msg.alertId) {
            setActiveToasts((prev) => prev.filter((a) => a.alertId !== msg.alertId));
            syncHistoryFromStorage();
          } else if (msg.type === 'notifications_dismissed_all' && msg.monthKey) {
            setActiveToasts((prev) => prev.filter((a) => a.generatedMonthKey !== msg.monthKey));
            syncHistoryFromStorage();
          } else if (msg.type === 'history_cleared' && msg.monthKey) {
            setActiveToasts((prev) => prev.filter((a) => a.generatedMonthKey !== msg.monthKey));
            if (Array.isArray(msg.taskIds)) {
              for (const taskId of msg.taskIds) {
                dismissSystemNotification(taskId);
              }
            }
            if (msg.monthKey === currentMonthKeyRef.current) {
              dismissAllSystemNotifications();
            }
            // Refresh history only; dispatchMap stays untouched so reminders continue normally
            syncHistoryFromStorage();
          }
        };
      } catch {
        channel = null;
      }
    }

    const storageKey = getNotificationStateStorageKey(activeUid);
    const historyStorageKey = getNotificationHistoryStorageKey(activeUid);

    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === storageKey) {
        const freshDispatch = loadDispatchMap(activeUid, getSafeLocalStorage());
        memoryFallbackRef.current = { ...freshDispatch };
      } else if (event.key === historyStorageKey) {
        const freshHistory = syncHistoryFromStorage();
        const activeMonthKey = currentMonthKeyRef.current;
        const activeBucket = freshHistory[activeMonthKey] || [];
        const activeValidIds = new Set(
          activeBucket.filter((item) => !item.dismissed).map((item) => item.alertId)
        );
        setActiveToasts((prev) =>
          prev.filter(
            (a) => a.generatedMonthKey === activeMonthKey && activeValidIds.has(a.alertId)
          )
        );
      }
    };

    window.addEventListener('storage', handleStorageChange);
    return () => {
      window.removeEventListener('storage', handleStorageChange);
      if (channel) {
        channel.close();
      }
      if (broadcastChannelRef.current === channel) {
        broadcastChannelRef.current = null;
      }
    };
  }, [activeUid]);

  // Run check whenever eligible tasks change, midnight ticks, or periodically every 60s
  useEffect(() => {
    if (!activeUid) return;
    runReminderCheck(nowMs);
  }, [activeUid, rawEligibleTasks, nowMs, runReminderCheck]);

  useEffect(() => {
    if (!activeUid) return;

    const tick = () => {
      const current = Date.now();
      setNowMs(current);
      runReminderCheck(current);
    };

    const intervalId = window.setInterval(tick, PERIODIC_CHECK_INTERVAL_MS);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        tick();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', tick);
    window.addEventListener('online', tick);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', tick);
      window.removeEventListener('online', tick);
    };
  }, [activeUid, runReminderCheck]);

  const dismissNotification = useCallback(
    (alertId: string) => {
      if (!activeUid || !alertId) return;

      const monthKey = currentMonthKeyRef.current;
      const fromToast = activeToasts.find((item) => item.alertId === alertId);
      const fromHistory = (notificationHistory[monthKey] || []).find(
        (item) => item.alertId === alertId
      );
      const target = fromToast || fromHistory;

      setActiveToasts((prev) => prev.filter((item) => item.alertId !== alertId));

      const targetTaskId = target?.taskId || '';
      const targetMonthKey = target?.generatedMonthKey || monthKey;
      const targetCycleKey = target?.cycleKey;

      markNotificationDismissed({
        uid: activeUid,
        alertId,
        taskId: targetTaskId,
        monthKey: targetMonthKey,
        cycleKey: targetCycleKey,
        dismissedAtMs: Date.now(),
        storage: getSafeLocalStorage(),
        memoryDispatchFallback: memoryFallbackRef.current,
        memoryHistoryFallback: memoryHistoryFallbackRef.current,
      });

      const pruned = pruneNotificationHistoryToActiveMonth(
        activeUid,
        monthKey,
        getSafeLocalStorage(),
        memoryHistoryFallbackRef.current
      );
      setNotificationHistory({ ...pruned });

      if (targetTaskId) {
        dismissSystemNotification(targetTaskId);
      }

      try {
        broadcastChannelRef.current?.postMessage({
          type: 'notification_dismissed',
          alertId,
          taskId: targetTaskId,
          monthKey: targetMonthKey,
          cycleKey: targetCycleKey,
          tabId: tabIdRef.current,
        });
      } catch {
        // Ignore BroadcastChannel errors
      }
    },
    [activeUid, activeToasts, notificationHistory]
  );

  const dismissAllNotifications = useCallback(() => {
    if (!activeUid) return;
    const monthKey = currentMonthKeyRef.current;

    setActiveToasts((prev) => prev.filter((item) => item.generatedMonthKey !== monthKey));

    const { dismissedAlertIds, dismissedTaskIds } = markAllNotificationsDismissedForMonth({
      uid: activeUid,
      monthKey,
      dismissedAtMs: Date.now(),
      storage: getSafeLocalStorage(),
      memoryDispatchFallback: memoryFallbackRef.current,
      memoryHistoryFallback: memoryHistoryFallbackRef.current,
    });

    const pruned = pruneNotificationHistoryToActiveMonth(
      activeUid,
      monthKey,
      getSafeLocalStorage(),
      memoryHistoryFallbackRef.current
    );
    setNotificationHistory({ ...pruned });
    dismissAllSystemNotifications();

    try {
      broadcastChannelRef.current?.postMessage({
        type: 'notifications_dismissed_all',
        monthKey,
        alertIds: dismissedAlertIds,
        taskIds: dismissedTaskIds,
        tabId: tabIdRef.current,
      });
    } catch {
      // Ignore BroadcastChannel errors
    }
  }, [activeUid]);

  const clearMonthHistory = useCallback(
    (monthKey?: string): { clearedCount: number; clearedTaskIds: string[] } => {
      if (!activeUid) return { clearedCount: 0, clearedTaskIds: [] };
      const targetMonthKey = monthKey || currentMonthKeyRef.current;

      const { clearedCount, clearedAlertIds, clearedTaskIds, history: nextHistory } =
        clearNotificationHistoryForMonth({
          uid: activeUid,
          monthKey: targetMonthKey,
          storage: getSafeLocalStorage(),
          memoryHistoryFallback: memoryHistoryFallbackRef.current,
        });

      const activeMonthKey = currentMonthKeyRef.current;
      const activeItems = filterNotificationsForDhakaMonth(
        nextHistory[activeMonthKey] || [],
        activeMonthKey
      );
      setNotificationHistory(activeItems.length > 0 ? { [activeMonthKey]: activeItems } : {});
      setActiveToasts((prev) => prev.filter((item) => item.generatedMonthKey !== targetMonthKey));

      // Cancel matching browser/Android native notifications without touching dispatchMap or tasks
      for (const taskId of clearedTaskIds) {
        dismissSystemNotification(taskId);
      }
      if (targetMonthKey === activeMonthKey) {
        dismissAllSystemNotifications();
      }

      try {
        broadcastChannelRef.current?.postMessage({
          type: 'history_cleared',
          monthKey: targetMonthKey,
          alertIds: clearedAlertIds,
          taskIds: clearedTaskIds,
          tabId: tabIdRef.current,
        });
      } catch {
        // Ignore BroadcastChannel errors
      }

      return { clearedCount, clearedTaskIds };
    },
    [activeUid]
  );

  const enableSystemNotifications = useCallback(async (): Promise<NotificationPermissionState> => {
    const result = await requestSystemNotificationPermission();
    setPermissionState(result);
    setNotificationPlatform(getActiveNotificationPlatform());
    if (result === 'denied' && activeUid) {
      setPermissionPromptDismissed(activeUid, getSafeLocalStorage());
      setPromptDismissed(true);
    }
    return result;
  }, [activeUid]);

  const dismissPermissionPrompt = useCallback(() => {
    if (activeUid) {
      setPermissionPromptDismissed(activeUid, getSafeLocalStorage());
    }
    setPromptDismissed(true);
  }, [activeUid]);

  const currentMonthHistoryCount = useMemo<number>(() => {
    if (!activeUid) return 0;
    const bucket = notificationHistory[currentMonthKey] || [];
    return filterNotificationsForDhakaMonth(bucket, currentMonthKey).length;
  }, [activeUid, notificationHistory, currentMonthKey]);

  const monthNotifications = useMemo<ActiveSettlementAlert[]>(() => {
    if (!activeUid) return [];
    const bucket = notificationHistory[currentMonthKey] || [];
    return filterNotificationsForDhakaMonth(bucket, currentMonthKey, {
      excludeDismissed: true,
      eligibleTaskIds,
    });
  }, [activeUid, notificationHistory, currentMonthKey, eligibleTaskIds]);

  const trackedTasks = useMemo<EvaluatedSettlementTask[]>(() => {
    if (!activeUid) return [];
    return rawEligibleTasks
      .map((task) => ({
        task,
        evaluation: evaluateAdvanceSettlement(task, nowMs),
      }))
      .sort((a, b) => {
        const aDays = a.evaluation.dayCount ?? -1;
        const bDays = b.evaluation.dayCount ?? -1;
        if (bDays !== aDays) return bDays - aDays;
        return (a.task.taskNumber || 0) - (b.task.taskNumber || 0);
      });
  }, [activeUid, rawEligibleTasks, nowMs]);

  const activeCountdownTasks = useMemo(
    () => trackedTasks.filter((item) => item.evaluation.hasValidAdvanceDoneDate),
    [trackedTasks]
  );

  const dangerTasks = useMemo(
    () => trackedTasks.filter((item) => item.evaluation.isDanger),
    [trackedTasks]
  );

  const overdueTasks = useMemo(
    () => trackedTasks.filter((item) => item.evaluation.isOverdue),
    [trackedTasks]
  );

  const legacyMissingDateTasks = useMemo(
    () => trackedTasks.filter((item) => item.evaluation.isLegacyMissingDate),
    [trackedTasks]
  );

  const shouldShowEnablePrompt =
    isEnabled &&
    Boolean(activeUid) &&
    activeCountdownTasks.length > 0 &&
    notificationPlatform !== 'in_app_only' &&
    permissionState === 'default' &&
    !promptDismissed;

  const value = useMemo<AdvanceSettlementContextValue>(
    () => ({
      isEnabled,
      nowMs,
      currentMonthKey,
      currentMonthLabel,
      trackedTasks,
      activeCountdownTasks,
      dangerTasks,
      overdueTasks,
      legacyMissingDateTasks,
      activeToasts,
      monthNotifications,
      currentMonthHistoryCount,
      dismissToast: dismissNotification,
      dismissAllToasts: dismissAllNotifications,
      dismissNotification,
      dismissAllNotifications,
      clearMonthHistory,
      permissionState,
      notificationPlatform,
      shouldShowEnablePrompt,
      enableSystemNotifications,
      dismissPermissionPrompt,
    }),
    [
      isEnabled,
      nowMs,
      currentMonthKey,
      currentMonthLabel,
      trackedTasks,
      activeCountdownTasks,
      dangerTasks,
      overdueTasks,
      legacyMissingDateTasks,
      activeToasts,
      monthNotifications,
      currentMonthHistoryCount,
      dismissNotification,
      dismissAllNotifications,
      clearMonthHistory,
      permissionState,
      notificationPlatform,
      shouldShowEnablePrompt,
      enableSystemNotifications,
      dismissPermissionPrompt,
    ]
  );

  return (
    <AdvanceSettlementContext.Provider value={value}>
      {children}
    </AdvanceSettlementContext.Provider>
  );
};

export function useAdvanceSettlement(): AdvanceSettlementContextValue {
  return useContext(AdvanceSettlementContext);
}
