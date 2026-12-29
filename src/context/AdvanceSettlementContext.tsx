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
} from '../utils/advanceSettlement';
import {
  MonthlyNotificationHistoryMap,
  ReminderDispatchMap,
  ReminderKind,
  StoredSettlementNotification,
  createTabInstanceId,
  filterNotificationsForDhakaMonth,
  getNotificationBroadcastChannelName,
  getNotificationHistoryStorageKey,
  getNotificationStateStorageKey,
  getSafeLocalStorage,
  isPermissionPromptDismissed,
  loadAllNotificationHistory,
  markAllNotificationsDismissedForMonth,
  markNotificationDismissed,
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
  dismissToast: (alertId: string) => void;
  dismissAllToasts: () => void;
  dismissNotification: (alertId: string) => void;
  dismissAllNotifications: () => void;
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
  dismissToast: () => {},
  dismissAllToasts: () => {},
  dismissNotification: () => {},
  dismissAllNotifications: () => {},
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
  latestTasksRef.current = rawEligibleTasks;

  const currentMonthKey = useMemo(() => getDhakaMonthKey(nowMs), [nowMs]);
  const currentMonthLabel = useMemo(() => formatDhakaMonthLabel(currentMonthKey), [currentMonthKey]);
  const currentMonthKeyRef = useRef<string>(currentMonthKey);
  currentMonthKeyRef.current = currentMonthKey;

  const eligibleTaskIds = useMemo(
    () => new Set(rawEligibleTasks.map((t) => t.id)),
    [rawEligibleTasks]
  );

  // Reset all state cleanly and hydrate current user's stored monthly history whenever user changes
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
    const hydratedHistory = loadAllNotificationHistory(activeUid, storage);
    setPromptDismissed(isPermissionPromptDismissed(activeUid, storage));
    setPermissionState(getSystemNotificationPermission());
    setNotificationPlatform(getActiveNotificationPlatform());
    setActiveToasts([]);
    setNotificationHistory(hydratedHistory);
    memoryFallbackRef.current = {};
    memoryHistoryFallbackRef.current = { ...hydratedHistory };
    prevEligibleIdsRef.current = new Set();
  }, [activeUid]);

  // Listen for Android WebView native permission callback events & tab visibility changes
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
  // (continues through all intermediate statuses until final `Done`)
  useEffect(() => {
    if (!activeUid) return;

    const unsubscribe = subscribeToAdvanceSettlementTasks(
      activeUid,
      (tasks) => {
        setRawEligibleTasks(tasks);
      },
      (err) => {
        console.warn('[AdvanceSettlement] Listener error:', err.message);
      }
    );

    return () => {
      unsubscribe();
    };
  }, [activeUid]);

  // Schedule exact Asia/Dhaka midnight rollover so Task Card day counts and month visibility roll over automatically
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

  // Remove active toasts and clear stale system notifications immediately when a task
  // reaches final `Done`, gets deleted, or changes ownership
  useEffect(() => {
    if (!activeUid) return;
    const prevIds = prevEligibleIdsRef.current;
    for (const prevId of prevIds) {
      if (!eligibleTaskIds.has(prevId)) {
        dismissSystemNotification(prevId);
      }
    }
    prevEligibleIdsRef.current = new Set(eligibleTaskIds);

    setActiveToasts((prev) =>
      prev.filter(
        (alert) =>
          eligibleTaskIds.has(alert.taskId) &&
          alert.generatedMonthKey === currentMonthKey &&
          !alert.dismissed
      )
    );
  }, [activeUid, eligibleTaskIds, currentMonthKey]);

  // Strictly drop any previous-month toast immediately when Asia/Dhaka month rolls over
  useEffect(() => {
    if (!activeUid) return;
    setActiveToasts((prev) => prev.filter((alert) => alert.generatedMonthKey === currentMonthKey));
  }, [activeUid, currentMonthKey]);

  // Core evaluation & deduplicated reminder dispatcher
  const runReminderCheck = useCallback(
    (checkTimeMs: number) => {
      if (!activeUid) return;
      const tasks = latestTasksRef.current;
      if (tasks.length === 0) return;

      const storage = getSafeLocalStorage();
      const checkMonthKey = getDhakaMonthKey(checkTimeMs);
      const checkDateKey = getDhakaDateKey(checkTimeMs);
      const newAlerts: ActiveSettlementAlert[] = [];

      for (const task of tasks) {
        if (!task.id || (task.ownerUid && task.ownerUid !== activeUid)) continue;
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
          memoryHistoryFallbackRef.current
        );
        setNotificationHistory({ ...updatedHistory });

        setActiveToasts((prev) => {
          const newTaskIds = new Set(newAlerts.map((a) => a.taskId));
          const activeMonthKey = currentMonthKeyRef.current;
          const retained = prev.filter(
            (a) => !newTaskIds.has(a.taskId) && a.generatedMonthKey === activeMonthKey && !a.dismissed
          );
          const visibleNew = newAlerts.filter((a) => a.generatedMonthKey === activeMonthKey);
          // Show most urgent/overdue alerts first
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

  // Set up BroadcastChannel + storage listener for cross-tab deduplication, history sync, and dismissal sync
  useEffect(() => {
    if (!activeUid) return;

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(getNotificationBroadcastChannelName(activeUid));
        broadcastChannelRef.current = channel;
        channel.onmessage = (event) => {
          const msg = event.data as {
            type?: string;
            taskId?: string;
            alertId?: string;
            alertIds?: string[];
            monthKey?: string;
            tabId?: string;
          } | null;
          if (!msg || msg.tabId === tabIdRef.current) return;

          if (msg.type === 'reminder_dispatched' && msg.taskId) {
            // Another tab handled this task's scheduled alert — remove stale duplicate toast if any
            // and refresh monthly history from storage
            setActiveToasts((prev) => prev.filter((a) => a.taskId !== msg.taskId));
            const freshHistory = loadAllNotificationHistory(activeUid, getSafeLocalStorage());
            memoryHistoryFallbackRef.current = { ...freshHistory };
            setNotificationHistory(freshHistory);
          } else if (msg.type === 'notification_dismissed' && msg.alertId) {
            setActiveToasts((prev) => prev.filter((a) => a.alertId !== msg.alertId));
            const freshHistory = loadAllNotificationHistory(activeUid, getSafeLocalStorage());
            memoryHistoryFallbackRef.current = { ...freshHistory };
            setNotificationHistory(freshHistory);
          } else if (msg.type === 'notifications_dismissed_all' && msg.monthKey) {
            setActiveToasts((prev) => prev.filter((a) => a.generatedMonthKey !== msg.monthKey));
            const freshHistory = loadAllNotificationHistory(activeUid, getSafeLocalStorage());
            memoryHistoryFallbackRef.current = { ...freshHistory };
            setNotificationHistory(freshHistory);
          }
        };
      } catch {
        channel = null;
      }
    }

    const storageKey = getNotificationStateStorageKey(activeUid);
    const historyStorageKey = getNotificationHistoryStorageKey(activeUid);

    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === storageKey && event.newValue) {
        try {
          const parsed = JSON.parse(event.newValue) as ReminderDispatchMap;
          if (parsed && typeof parsed === 'object') {
            memoryFallbackRef.current = parsed;
          }
        } catch {
          // Ignore malformed storage payload
        }
      } else if (event.key === historyStorageKey) {
        const freshHistory = loadAllNotificationHistory(activeUid, getSafeLocalStorage());
        memoryHistoryFallbackRef.current = { ...freshHistory };
        setNotificationHistory(freshHistory);
        const dismissedIds = new Set<string>();
        for (const list of Object.values(freshHistory)) {
          for (const item of list) {
            if (item.dismissed) dismissedIds.add(item.alertId);
          }
        }
        if (dismissedIds.size > 0) {
          setActiveToasts((prev) => prev.filter((a) => !dismissedIds.has(a.alertId)));
        }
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

      const { history: updatedHistory } = markNotificationDismissed({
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

      setNotificationHistory({ ...updatedHistory });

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

    const { dismissedAlertIds, dismissedTaskIds, history: updatedHistory } =
      markAllNotificationsDismissedForMonth({
        uid: activeUid,
        monthKey,
        dismissedAtMs: Date.now(),
        storage: getSafeLocalStorage(),
        memoryDispatchFallback: memoryFallbackRef.current,
        memoryHistoryFallback: memoryHistoryFallbackRef.current,
      });

    setNotificationHistory({ ...updatedHistory });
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
      dismissToast: dismissNotification,
      dismissAllToasts: dismissAllNotifications,
      dismissNotification,
      dismissAllNotifications,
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
      dismissNotification,
      dismissAllNotifications,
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
