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
  getMsUntilNextDhakaMidnight,
} from '../utils/advanceSettlement';
import {
  ReminderDispatchMap,
  ReminderKind,
  createTabInstanceId,
  getNotificationBroadcastChannelName,
  getNotificationStateStorageKey,
  getSafeLocalStorage,
  isPermissionPromptDismissed,
  setPermissionPromptDismissed,
  tryClaimReminderDispatch,
} from '../utils/advanceNotificationManager';
import {
  NotificationPermissionState,
  NotificationPlatform,
  buildSettlementNotificationTitle,
  dispatchSystemNotification,
  getActiveNotificationPlatform,
  getSystemNotificationPermission,
  requestSystemNotificationPermission,
} from '../utils/notificationBridge';

export interface ActiveSettlementAlert {
  alertId: string;
  taskId: string;
  taskNumber: number;
  description: string;
  monthYear: string;
  status: string;
  formattedDate: string;
  dayCount: number;
  kind: ReminderKind;
  title: string;
  message: string;
  triggeredAtMs: number;
  deliveredViaSystem: boolean;
}

export interface EvaluatedSettlementTask {
  task: TaskItem;
  evaluation: AdvanceSettlementEvaluation;
}

interface AdvanceSettlementContextValue {
  isEnabled: boolean;
  nowMs: number;
  trackedTasks: EvaluatedSettlementTask[];
  activeCountdownTasks: EvaluatedSettlementTask[];
  dangerTasks: EvaluatedSettlementTask[];
  overdueTasks: EvaluatedSettlementTask[];
  legacyMissingDateTasks: EvaluatedSettlementTask[];
  activeToasts: ActiveSettlementAlert[];
  dismissToast: (alertId: string) => void;
  dismissAllToasts: () => void;
  permissionState: NotificationPermissionState;
  notificationPlatform: NotificationPlatform;
  shouldShowEnablePrompt: boolean;
  enableSystemNotifications: () => Promise<NotificationPermissionState>;
  dismissPermissionPrompt: () => void;
}

const DEFAULT_CONTEXT_VALUE: AdvanceSettlementContextValue = {
  isEnabled: false,
  nowMs: Date.now(),
  trackedTasks: [],
  activeCountdownTasks: [],
  dangerTasks: [],
  overdueTasks: [],
  legacyMissingDateTasks: [],
  activeToasts: [],
  dismissToast: () => {},
  dismissAllToasts: () => {},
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
  const [permissionState, setPermissionState] = useState<NotificationPermissionState>(() =>
    isEnabled ? getSystemNotificationPermission() : 'unsupported'
  );
  const [notificationPlatform, setNotificationPlatform] = useState<NotificationPlatform>(() =>
    isEnabled ? getActiveNotificationPlatform() : 'in_app_only'
  );
  const [promptDismissed, setPromptDismissed] = useState<boolean>(false);

  const tabIdRef = useRef<string>(createTabInstanceId());
  const memoryFallbackRef = useRef<ReminderDispatchMap>({});
  const broadcastChannelRef = useRef<BroadcastChannel | null>(null);
  const latestTasksRef = useRef<TaskItem[]>([]);
  latestTasksRef.current = rawEligibleTasks;

  // Reset all state cleanly whenever user logs out or switches account
  useEffect(() => {
    if (!activeUid) {
      setRawEligibleTasks([]);
      setActiveToasts([]);
      memoryFallbackRef.current = {};
      setPromptDismissed(false);
      return;
    }

    const storage = getSafeLocalStorage();
    setPromptDismissed(isPermissionPromptDismissed(activeUid, storage));
    setPermissionState(getSystemNotificationPermission());
    setNotificationPlatform(getActiveNotificationPlatform());
    setActiveToasts([]);
    memoryFallbackRef.current = {};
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

  // Subscribe strictly to authenticated user's Advance Done / Payment Approval Ready tasks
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

  // Schedule exact Asia/Dhaka midnight rollover so Task Card day counts increment automatically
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

  // Remove active toasts immediately if their task leaves eligible statuses or gets deleted
  useEffect(() => {
    if (!activeUid) return;
    const eligibleIds = new Set(rawEligibleTasks.map((t) => t.id));
    setActiveToasts((prev) => prev.filter((alert) => eligibleIds.has(alert.taskId)));
  }, [activeUid, rawEligibleTasks]);

  // Core evaluation & deduplicated reminder dispatcher
  const runReminderCheck = useCallback(
    (checkTimeMs: number) => {
      if (!activeUid) return;
      const tasks = latestTasksRef.current;
      if (tasks.length === 0) return;

      const storage = getSafeLocalStorage();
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

        // Broadcast to other open tabs for this user so they don't duplicate alerts
        try {
          broadcastChannelRef.current?.postMessage({
            type: 'reminder_dispatched',
            taskId: task.id,
            atMs: checkTimeMs,
            tabId: tabIdRef.current,
          });
        } catch {
          // Ignore BroadcastChannel errors
        }

        newAlerts.push({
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
          deliveredViaSystem,
        });
      }

      if (newAlerts.length > 0) {
        setActiveToasts((prev) => {
          const newTaskIds = new Set(newAlerts.map((a) => a.taskId));
          const retained = prev.filter((a) => !newTaskIds.has(a.taskId));
          // Show most urgent/overdue alerts first
          const combined = [...newAlerts, ...retained].sort((a, b) => {
            if (b.dayCount !== a.dayCount) return b.dayCount - a.dayCount;
            return b.triggeredAtMs - a.triggeredAtMs;
          });
          return combined.slice(0, MAX_VISIBLE_TOASTS);
        });
      }
    },
    [activeUid]
  );

  // Set up BroadcastChannel + storage listener for cross-tab deduplication
  useEffect(() => {
    if (!activeUid) return;

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(getNotificationBroadcastChannelName(activeUid));
        broadcastChannelRef.current = channel;
        channel.onmessage = (event) => {
          const msg = event.data as { type?: string; taskId?: string; tabId?: string } | null;
          if (!msg || msg.tabId === tabIdRef.current) return;
          if (msg.type === 'reminder_dispatched' && msg.taskId) {
            // Another tab handled this task's scheduled alert — remove stale duplicate toast if any
            setActiveToasts((prev) => prev.filter((a) => a.taskId !== msg.taskId));
          }
        };
      } catch {
        channel = null;
      }
    }

    const storageKey = getNotificationStateStorageKey(activeUid);
    const handleStorageChange = (event: StorageEvent) => {
      if (event.key !== storageKey || !event.newValue) return;
      try {
        const parsed = JSON.parse(event.newValue) as ReminderDispatchMap;
        if (parsed && typeof parsed === 'object') {
          memoryFallbackRef.current = parsed;
        }
      } catch {
        // Ignore malformed storage payload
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

  const dismissToast = useCallback((alertId: string) => {
    setActiveToasts((prev) => prev.filter((item) => item.alertId !== alertId));
  }, []);

  const dismissAllToasts = useCallback(() => {
    setActiveToasts([]);
  }, []);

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
      trackedTasks,
      activeCountdownTasks,
      dangerTasks,
      overdueTasks,
      legacyMissingDateTasks,
      activeToasts,
      dismissToast,
      dismissAllToasts,
      permissionState,
      notificationPlatform,
      shouldShowEnablePrompt,
      enableSystemNotifications,
      dismissPermissionPrompt,
    }),
    [
      isEnabled,
      nowMs,
      trackedTasks,
      activeCountdownTasks,
      dangerTasks,
      overdueTasks,
      legacyMissingDateTasks,
      activeToasts,
      dismissToast,
      dismissAllToasts,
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
