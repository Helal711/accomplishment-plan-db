/**
 * Advance Settlement Notification Deduplication, Monthly Visibility & Dismissal Manager.
 *
 * Strictly scoped per authenticated user (`ownerUid`) and per task ID.
 * Uses `localStorage` + `BroadcastChannel` (when available) so React re-renders,
 * React StrictMode double-mounts, status flips within the same interval, page reloads,
 * or multiple open browser tabs never produce duplicate reminders, resurrect
 * dismissed notifications within the same cycle, leak prior-month notification history,
 * or keep notifications for tasks that have reached final `Done`.
 *
 * Month-based separation strictly restricts notification history/display to the
 * active Asia/Dhaka calendar month (`YYYY-MM`) without ever resetting or stopping
 * scheduled reminders for unfinished tasks.
 */

import {
  ADVANCE_URGENT_REPEAT_INTERVAL_MS,
  AdvanceSettlementEvaluation,
  getDhakaDateKey,
  getDhakaMonthKey,
  isTimestampInDhakaMonth,
} from './advanceSettlement';

export interface TaskReminderDispatchRecord {
  lastDailyDhakaDate?: string;
  lastUrgentSentAtMs?: number;
  lastReminderSentAtMs?: number;
  lastClaimAtMs?: number;
  lastClaimTabId?: string;
  lastCycleKey?: string;
  dismissedCycleKey?: string;
  lastDismissedAtMs?: number;
}

export type ReminderDispatchMap = Record<string, TaskReminderDispatchRecord>;

export type ReminderKind = 'daily' | 'urgent' | 'overdue';

export interface DueReminderDecision {
  shouldNotify: boolean;
  kind: ReminderKind;
  reason: string;
  cycleKey: string;
}

export interface StoredSettlementNotification {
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
  generatedMonthKey: string; // Asia/Dhaka YYYY-MM when notification was generated
  generatedDateKey: string;  // Asia/Dhaka YYYY-MM-DD when notification was generated
  cycleKey: string;          // Unique per scheduled notification cycle
  deliveredViaSystem: boolean;
  dismissed?: boolean;
  dismissedAtMs?: number;
}

export type MonthlyNotificationHistoryMap = Record<string, StoredSettlementNotification[]>;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const CLAIM_LOCK_WINDOW_MS = 5_000;
const MAX_NOTIFICATIONS_PER_MONTH = 150;
const MAX_STORED_MONTHS = 12;

function replaceObjectContents<T>(target: Record<string, T>, next: Record<string, T>): void {
  for (const key of Object.keys(target)) {
    delete target[key];
  }
  Object.assign(target, next);
}

export function getNotificationStateStorageKey(uid: string): string {
  return `apdb_adv_notif_v1_${uid}_state`;
}

export function getNotificationHistoryStorageKey(uid: string): string {
  return `apdb_adv_notif_v1_${uid}_history`;
}

export function getNotificationPromptDismissedKey(uid: string): string {
  return `apdb_adv_notif_v1_${uid}_perm_dismissed`;
}

export function getNotificationBroadcastChannelName(uid: string): string {
  return `apdb_adv_notif_v1_${uid}`;
}

export function buildReminderCycleKey(
  kind: ReminderKind,
  dhakaDateKey: string,
  nowMs: number
): string {
  if (kind === 'daily') {
    return `daily_${dhakaDateKey}`;
  }
  return `${kind}_${dhakaDateKey}_${nowMs}`;
}

export function loadDispatchMap(uid: string, storage: StorageLike | null): ReminderDispatchMap {
  if (!uid || !storage) return {};
  try {
    const raw = storage.getItem(getNotificationStateStorageKey(uid));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as ReminderDispatchMap;
  } catch {
    return {};
  }
}

export function saveDispatchMap(
  uid: string,
  map: ReminderDispatchMap,
  storage: StorageLike | null
): void {
  if (!uid || !storage) return;
  try {
    storage.setItem(getNotificationStateStorageKey(uid), JSON.stringify(map));
  } catch {
    // Ignore storage quota or private browsing errors cleanly
  }
}

/**
 * Loads notification history safely and normalizes each item's Asia/Dhaka month bucket
 * from its actual `triggeredAtMs` timestamp so stale or mis-bucketed records can never
 * masquerade as belonging to another month.
 */
export function loadAllNotificationHistory(
  uid: string,
  storage: StorageLike | null
): MonthlyNotificationHistoryMap {
  if (!uid || !storage) return {};
  try {
    const raw = storage.getItem(getNotificationHistoryStorageKey(uid));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: MonthlyNotificationHistoryMap = {};
    for (const [bucketKey, list] of Object.entries(parsed)) {
      if (!/^\d{4}-\d{2}$/.test(bucketKey) || !Array.isArray(list)) continue;
      for (const rawItem of list) {
        if (
          !rawItem ||
          typeof rawItem !== 'object' ||
          typeof rawItem.alertId !== 'string' ||
          typeof rawItem.taskId !== 'string' ||
          typeof rawItem.triggeredAtMs !== 'number' ||
          !Number.isFinite(rawItem.triggeredAtMs) ||
          rawItem.triggeredAtMs <= 0
        ) {
          continue;
        }
        const actualMonthKey = getDhakaMonthKey(rawItem.triggeredAtMs);
        // Reject entries stored under a mismatched month key or with a conflicting generatedMonthKey
        if (bucketKey !== actualMonthKey) continue;
        if (rawItem.generatedMonthKey && rawItem.generatedMonthKey !== actualMonthKey) continue;

        const normalized: StoredSettlementNotification = {
          ...(rawItem as StoredSettlementNotification),
          generatedMonthKey: actualMonthKey,
          generatedDateKey: getDhakaDateKey(rawItem.triggeredAtMs),
        };
        if (!clean[actualMonthKey]) {
          clean[actualMonthKey] = [];
        }
        if (!clean[actualMonthKey].some((existing) => existing.alertId === normalized.alertId)) {
          clean[actualMonthKey].push(normalized);
        }
      }
    }
    for (const monthKey of Object.keys(clean)) {
      clean[monthKey] = clean[monthKey]
        .sort((a, b) => b.triggeredAtMs - a.triggeredAtMs)
        .slice(0, MAX_NOTIFICATIONS_PER_MONTH);
    }
    return clean;
  } catch {
    return {};
  }
}

export function saveAllNotificationHistory(
  uid: string,
  history: MonthlyNotificationHistoryMap,
  storage: StorageLike | null
): void {
  if (!uid || !storage) return;
  try {
    const sortedKeys = Object.keys(history)
      .filter((k) => /^\d{4}-\d{2}$/.test(k))
      .sort()
      .reverse()
      .slice(0, MAX_STORED_MONTHS);
    const trimmed: MonthlyNotificationHistoryMap = {};
    for (const key of sortedKeys) {
      const list = history[key];
      if (Array.isArray(list) && list.length > 0) {
        trimmed[key] = list.slice(0, MAX_NOTIFICATIONS_PER_MONTH);
      }
    }
    if (Object.keys(trimmed).length === 0) {
      storage.removeItem(getNotificationHistoryStorageKey(uid));
    } else {
      storage.setItem(getNotificationHistoryStorageKey(uid), JSON.stringify(trimmed));
    }
  } catch {
    // Ignore storage quota or private browsing errors cleanly
  }
}

/**
 * Strictly filters notifications to those generated in the specified `YYYY-MM`
 * Asia/Dhaka calendar month. Verifies BOTH the stored `generatedMonthKey` AND
 * the actual `triggeredAtMs` converted to `Asia/Dhaka` so December notifications
 * can never leak into January (or vice versa), even across year boundaries.
 */
export function filterNotificationsForDhakaMonth(
  items: readonly StoredSettlementNotification[],
  monthKey: string,
  options?: { excludeDismissed?: boolean; eligibleTaskIds?: ReadonlySet<string> }
): StoredSettlementNotification[] {
  if (!monthKey || !Array.isArray(items)) return [];
  const excludeDismissed = options?.excludeDismissed ?? false;
  const eligibleTaskIds = options?.eligibleTaskIds;

  return items
    .filter((item) => {
      if (!item || item.generatedMonthKey !== monthKey) return false;
      if (!isTimestampInDhakaMonth(item.triggeredAtMs, monthKey)) return false;
      if (excludeDismissed && item.dismissed) return false;
      if (eligibleTaskIds && !eligibleTaskIds.has(item.taskId)) return false;
      return true;
    })
    .sort((a, b) => {
      if (b.dayCount !== a.dayCount) return b.dayCount - a.dayCount;
      return b.triggeredAtMs - a.triggeredAtMs;
    });
}

/**
 * Returns notifications generated strictly in `monthKey` (Asia/Dhaka `YYYY-MM`).
 */
export function loadNotificationsForDhakaMonth(
  uid: string,
  monthKey: string,
  storage: StorageLike | null,
  options?: { excludeDismissed?: boolean; eligibleTaskIds?: ReadonlySet<string> }
): StoredSettlementNotification[] {
  if (!uid || !monthKey || !storage) return [];
  const history = loadAllNotificationHistory(uid, storage);
  const bucket = history[monthKey] || [];
  return filterNotificationsForDhakaMonth(bucket, monthKey, options);
}

/**
 * Actively prunes notification history in `storage` and in-memory fallback so ONLY
 * notifications belonging to `activeMonthKey` (Asia/Dhaka `YYYY-MM`) remain.
 * Does NOT touch `dispatchMap`, so unfinished tasks continue scheduled reminders
 * seamlessly across month/year boundaries with their original `advanceDoneAt`.
 */
export function pruneNotificationHistoryToActiveMonth(
  uid: string,
  activeMonthKey: string,
  storage: StorageLike | null,
  memoryHistoryFallback?: MonthlyNotificationHistoryMap
): MonthlyNotificationHistoryMap {
  if (!uid || !/^\d{4}-\d{2}$/.test(activeMonthKey)) {
    if (memoryHistoryFallback) replaceObjectContents(memoryHistoryFallback, {});
    return {};
  }

  const rawSource = storage
    ? loadAllNotificationHistory(uid, storage)
    : memoryHistoryFallback || {};

  const activeItems = filterNotificationsForDhakaMonth(
    rawSource[activeMonthKey] || [],
    activeMonthKey
  );

  const pruned: MonthlyNotificationHistoryMap =
    activeItems.length > 0 ? { [activeMonthKey]: activeItems } : {};

  if (storage) {
    saveAllNotificationHistory(uid, pruned, storage);
  }
  if (memoryHistoryFallback) {
    replaceObjectContents(memoryHistoryFallback, pruned);
  }

  return pruned;
}

/**
 * Saves one or more newly generated notifications into their exact Asia/Dhaka
 * `generatedMonthKey` bucket, deduplicating by `alertId` and keeping newest first.
 * When `activeMonthKey` is provided, also drops any notifications outside that month.
 */
export function saveNotificationsToHistory(
  uid: string,
  notifications: readonly StoredSettlementNotification[],
  storage: StorageLike | null,
  memoryHistoryFallback?: MonthlyNotificationHistoryMap,
  activeMonthKey?: string
): MonthlyNotificationHistoryMap {
  if (!uid || notifications.length === 0) {
    return memoryHistoryFallback || {};
  }

  const history = storage
    ? loadAllNotificationHistory(uid, storage)
    : { ...(memoryHistoryFallback || {}) };

  for (const notif of notifications) {
    if (!Number.isFinite(notif.triggeredAtMs) || notif.triggeredAtMs <= 0) continue;
    const monthKey = getDhakaMonthKey(notif.triggeredAtMs);
    if (activeMonthKey && monthKey !== activeMonthKey) continue;

    const normalized: StoredSettlementNotification = {
      ...notif,
      generatedMonthKey: monthKey,
      generatedDateKey: getDhakaDateKey(notif.triggeredAtMs),
    };
    const existingList = history[monthKey] || [];
    const deduped = existingList.filter((item) => item.alertId !== normalized.alertId);
    history[monthKey] = [normalized, ...deduped]
      .sort((a, b) => b.triggeredAtMs - a.triggeredAtMs)
      .slice(0, MAX_NOTIFICATIONS_PER_MONTH);
  }

  const finalHistory: MonthlyNotificationHistoryMap = activeMonthKey
    ? (() => {
        const items = filterNotificationsForDhakaMonth(
          history[activeMonthKey] || [],
          activeMonthKey
        );
        return items.length > 0 ? { [activeMonthKey]: items } : {};
      })()
    : history;

  if (storage) {
    saveAllNotificationHistory(uid, finalHistory, storage);
  }
  if (memoryHistoryFallback) {
    replaceObjectContents(memoryHistoryFallback, finalHistory);
  }

  return finalHistory;
}

/**
 * Permanently deletes all notification history entries belonging to a single
 * Asia/Dhaka calendar month (`YYYY-MM`) for one user (`uid`).
 *
 * Strictly preserves:
 * - Other months' notification history buckets (e.g. Dec-2026 / Feb-2027 when clearing Jan-2027)
 * - Other users' notification data (`ownerUid` isolation)
 * - All active reminder scheduling / dispatch records (`dispatchMap`), so unfinished tasks
 *   continue receiving reminders on their existing Day-N schedule.
 */
export function clearNotificationHistoryForMonth(params: {
  uid: string;
  monthKey: string;
  storage: StorageLike | null;
  memoryHistoryFallback?: MonthlyNotificationHistoryMap;
}): {
  clearedCount: number;
  clearedAlertIds: string[];
  clearedTaskIds: string[];
  history: MonthlyNotificationHistoryMap;
} {
  const { uid, monthKey, storage, memoryHistoryFallback } = params;
  const currentHistory = storage
    ? loadAllNotificationHistory(uid, storage)
    : { ...(memoryHistoryFallback || {}) };

  if (!uid || !/^\d{4}-\d{2}$/.test(monthKey)) {
    return {
      clearedCount: 0,
      clearedAlertIds: [],
      clearedTaskIds: [],
      history: currentHistory,
    };
  }

  const targetBucket = currentHistory[monthKey] || [];
  const clearedAlertIds: string[] = [];
  const clearedTaskIdSet = new Set<string>();
  const keptInTargetBucket: StoredSettlementNotification[] = [];

  for (const item of targetBucket) {
    if (
      item.generatedMonthKey === monthKey &&
      isTimestampInDhakaMonth(item.triggeredAtMs, monthKey)
    ) {
      clearedAlertIds.push(item.alertId);
      if (item.taskId) clearedTaskIdSet.add(item.taskId);
    } else {
      keptInTargetBucket.push(item);
    }
  }

  const nextHistory: MonthlyNotificationHistoryMap = {};
  for (const [key, list] of Object.entries(currentHistory)) {
    if (key === monthKey) {
      if (keptInTargetBucket.length > 0) {
        nextHistory[key] = keptInTargetBucket;
      }
    } else if (Array.isArray(list) && list.length > 0) {
      nextHistory[key] = list;
    }
  }

  if (storage) {
    saveAllNotificationHistory(uid, nextHistory, storage);
  }
  if (memoryHistoryFallback) {
    replaceObjectContents(memoryHistoryFallback, nextHistory);
  }

  return {
    clearedCount: clearedAlertIds.length,
    clearedAlertIds,
    clearedTaskIds: Array.from(clearedTaskIdSet),
    history: nextHistory,
  };
}

/**
 * Permanently removes all notification history entries (across every month bucket)
 * and dispatch/deduplication records for the specified `taskIds` for a single user (`uid`).
 *
 * Used when a task reaches final `Done`, is deleted, or changes ownership.
 * Never affects other tasks, other users, or the Firestore task document / `advanceDoneAt`.
 */
export function removeNotificationsForTasks(params: {
  uid: string;
  taskIds: readonly string[];
  storage: StorageLike | null;
  memoryDispatchFallback?: ReminderDispatchMap;
  memoryHistoryFallback?: MonthlyNotificationHistoryMap;
}): {
  removedTaskIds: string[];
  removedHistoryCount: number;
  removedDispatchCount: number;
  history: MonthlyNotificationHistoryMap;
  dispatchMap: ReminderDispatchMap;
} {
  const { uid, taskIds, storage, memoryDispatchFallback, memoryHistoryFallback } = params;
  const targetSet = new Set(taskIds.filter((id) => typeof id === 'string' && id.length > 0));

  const currentHistory = storage
    ? loadAllNotificationHistory(uid, storage)
    : { ...(memoryHistoryFallback || {}) };
  const currentDispatch = storage
    ? loadDispatchMap(uid, storage)
    : { ...(memoryDispatchFallback || {}) };

  if (!uid || targetSet.size === 0) {
    return {
      removedTaskIds: [],
      removedHistoryCount: 0,
      removedDispatchCount: 0,
      history: currentHistory,
      dispatchMap: currentDispatch,
    };
  }

  const removedTaskIdSet = new Set<string>();
  let removedHistoryCount = 0;
  let removedDispatchCount = 0;

  const nextHistory: MonthlyNotificationHistoryMap = {};
  for (const [monthKey, list] of Object.entries(currentHistory)) {
    const kept: StoredSettlementNotification[] = [];
    for (const item of list) {
      if (targetSet.has(item.taskId)) {
        removedHistoryCount += 1;
        removedTaskIdSet.add(item.taskId);
      } else {
        kept.push(item);
      }
    }
    if (kept.length > 0) {
      nextHistory[monthKey] = kept;
    }
  }

  const nextDispatch: ReminderDispatchMap = {};
  for (const [taskId, record] of Object.entries(currentDispatch)) {
    if (targetSet.has(taskId)) {
      removedDispatchCount += 1;
      removedTaskIdSet.add(taskId);
    } else {
      nextDispatch[taskId] = record;
    }
  }

  if (removedHistoryCount > 0 && storage) {
    saveAllNotificationHistory(uid, nextHistory, storage);
  }
  if (memoryHistoryFallback) {
    replaceObjectContents(memoryHistoryFallback, nextHistory);
  }

  if (removedDispatchCount > 0 && storage) {
    saveDispatchMap(uid, nextDispatch, storage);
  }
  if (memoryDispatchFallback) {
    replaceObjectContents(memoryDispatchFallback, nextDispatch);
  }

  return {
    removedTaskIds: Array.from(removedTaskIdSet),
    removedHistoryCount,
    removedDispatchCount,
    history: nextHistory,
    dispatchMap: nextDispatch,
  };
}

/**
 * Returns all unique task IDs currently tracked inside this user's local notification
 * history and dispatch state.
 */
export function collectTrackedLocalTaskIds(
  history: MonthlyNotificationHistoryMap,
  dispatchMap: ReminderDispatchMap
): string[] {
  const ids = new Set<string>();
  for (const list of Object.values(history)) {
    for (const item of list) {
      if (item.taskId) ids.add(item.taskId);
    }
  }
  for (const taskId of Object.keys(dispatchMap)) {
    if (taskId) ids.add(taskId);
  }
  return Array.from(ids);
}

/**
 * Marks a single notification as dismissed for its current cycle WITHOUT altering
 * the task status, `advanceDoneAt`, or future reminder scheduling timestamps.
 */
export function markNotificationDismissed(params: {
  uid: string;
  alertId: string;
  taskId: string;
  monthKey: string;
  cycleKey?: string;
  dismissedAtMs?: number;
  storage: StorageLike | null;
  memoryDispatchFallback?: ReminderDispatchMap;
  memoryHistoryFallback?: MonthlyNotificationHistoryMap;
}): { dismissedCycleKey: string | null; history: MonthlyNotificationHistoryMap } {
  const {
    uid,
    alertId,
    taskId,
    monthKey,
    cycleKey,
    dismissedAtMs = Date.now(),
    storage,
    memoryDispatchFallback,
    memoryHistoryFallback,
  } = params;

  const history = storage
    ? loadAllNotificationHistory(uid, storage)
    : { ...(memoryHistoryFallback || {}) };

  let resolvedCycleKey: string | null = cycleKey || null;

  if (uid && monthKey && Array.isArray(history[monthKey])) {
    history[monthKey] = history[monthKey].map((item) => {
      if (item.alertId === alertId) {
        if (!resolvedCycleKey && item.cycleKey) {
          resolvedCycleKey = item.cycleKey;
        }
        return { ...item, dismissed: true, dismissedAtMs };
      }
      return item;
    });
    if (storage) {
      saveAllNotificationHistory(uid, history, storage);
    }
    if (memoryHistoryFallback) {
      replaceObjectContents(memoryHistoryFallback, history);
    }
  }

  if (uid && taskId && resolvedCycleKey) {
    const dispatchMap = storage
      ? loadDispatchMap(uid, storage)
      : { ...(memoryDispatchFallback || {}) };
    const existing = dispatchMap[taskId] || {};
    dispatchMap[taskId] = {
      ...existing,
      dismissedCycleKey: resolvedCycleKey,
      lastDismissedAtMs: dismissedAtMs,
    };
    if (storage) {
      saveDispatchMap(uid, dispatchMap, storage);
    }
    if (memoryDispatchFallback) {
      replaceObjectContents(memoryDispatchFallback, dispatchMap);
    }
  }

  return { dismissedCycleKey: resolvedCycleKey, history };
}

/**
 * Marks all currently visible (non-dismissed) notifications in the specified
 * Asia/Dhaka `monthKey` as dismissed without affecting previous/future months,
 * task status, `advanceDoneAt`, or future scheduled reminders.
 */
export function markAllNotificationsDismissedForMonth(params: {
  uid: string;
  monthKey: string;
  dismissedAtMs?: number;
  storage: StorageLike | null;
  memoryDispatchFallback?: ReminderDispatchMap;
  memoryHistoryFallback?: MonthlyNotificationHistoryMap;
}): {
  dismissedAlertIds: string[];
  dismissedTaskIds: string[];
  history: MonthlyNotificationHistoryMap;
} {
  const {
    uid,
    monthKey,
    dismissedAtMs = Date.now(),
    storage,
    memoryDispatchFallback,
    memoryHistoryFallback,
  } = params;

  const history = storage
    ? loadAllNotificationHistory(uid, storage)
    : { ...(memoryHistoryFallback || {}) };

  const dismissedAlertIds: string[] = [];
  const dismissedTaskIdsSet = new Set<string>();
  const latestCycleByTask = new Map<string, string>();

  if (uid && monthKey && Array.isArray(history[monthKey])) {
    history[monthKey] = history[monthKey].map((item) => {
      if (!item.dismissed && item.generatedMonthKey === monthKey) {
        dismissedAlertIds.push(item.alertId);
        dismissedTaskIdsSet.add(item.taskId);
        if (item.cycleKey && !latestCycleByTask.has(item.taskId)) {
          latestCycleByTask.set(item.taskId, item.cycleKey);
        }
        return { ...item, dismissed: true, dismissedAtMs };
      }
      return item;
    });
    if (storage) {
      saveAllNotificationHistory(uid, history, storage);
    }
    if (memoryHistoryFallback) {
      replaceObjectContents(memoryHistoryFallback, history);
    }
  }

  if (uid && latestCycleByTask.size > 0) {
    const dispatchMap = storage
      ? loadDispatchMap(uid, storage)
      : { ...(memoryDispatchFallback || {}) };

    for (const [taskId, cycleKey] of latestCycleByTask.entries()) {
      const existing = dispatchMap[taskId] || {};
      dispatchMap[taskId] = {
        ...existing,
        dismissedCycleKey: cycleKey,
        lastDismissedAtMs: dismissedAtMs,
      };
    }

    if (storage) {
      saveDispatchMap(uid, dispatchMap, storage);
    }
    if (memoryDispatchFallback) {
      replaceObjectContents(memoryDispatchFallback, dispatchMap);
    }
  }

  return {
    dismissedAlertIds,
    dismissedTaskIds: Array.from(dismissedTaskIdsSet),
    history,
  };
}

export function isCycleDismissed(
  record: TaskReminderDispatchRecord | undefined,
  cycleKey: string | undefined
): boolean {
  if (!record || !cycleKey) return false;
  return Boolean(record.dismissedCycleKey && record.dismissedCycleKey === cycleKey);
}

export function isPermissionPromptDismissed(uid: string, storage: StorageLike | null): boolean {
  if (!uid || !storage) return false;
  try {
    return storage.getItem(getNotificationPromptDismissedKey(uid)) === '1';
  } catch {
    return false;
  }
}

export function setPermissionPromptDismissed(uid: string, storage: StorageLike | null): void {
  if (!uid || !storage) return;
  try {
    storage.setItem(getNotificationPromptDismissedKey(uid), '1');
  } catch {
    // Ignore storage errors cleanly
  }
}

/**
 * Pure scheduler decision for a single task at `nowMs`.
 *
 * Rules:
 * - Ineligible tasks (including final `Done`) or legacy tasks missing `advanceDoneAt` NEVER notify.
 * - Day-1 through Day-4: one daily reminder per Asia/Dhaka calendar day.
 * - Day-5 onward (including Day-10+ overdue): urgent reminder on each new
 *   Asia/Dhaka calendar day AND repeating every 30 minutes while active.
 * - Month rollover (e.g., Dec -> Jan) NEVER resets or stops ongoing reminders.
 * - Dismissing a reminder suppresses only that cycle and NEVER permanently disables future cycles.
 * - Deduplicates against recent multi-tab claim locks.
 */
export function evaluateReminderDue(
  existingRecord: TaskReminderDispatchRecord | undefined,
  evaluation: AdvanceSettlementEvaluation,
  nowMs: number,
  currentTabId?: string
): DueReminderDecision {
  if (!evaluation.isEligible || !evaluation.hasValidAdvanceDoneDate || evaluation.dayCount === null) {
    return { shouldNotify: false, kind: 'daily', reason: 'ineligible_or_missing_date', cycleKey: '' };
  }

  const todayKey = getDhakaDateKey(nowMs);
  const record = existingRecord || {};

  // Respect short cross-tab claim lock written by another tab
  if (
    record.lastClaimAtMs &&
    nowMs - record.lastClaimAtMs >= 0 &&
    nowMs - record.lastClaimAtMs < CLAIM_LOCK_WINDOW_MS &&
    record.lastClaimTabId &&
    currentTabId &&
    record.lastClaimTabId !== currentTabId
  ) {
    return { shouldNotify: false, kind: 'daily', reason: 'locked_by_other_tab', cycleKey: '' };
  }

  const isNewDhakaDay = record.lastDailyDhakaDate !== todayKey;

  if (evaluation.isDanger) {
    const kind: ReminderKind = evaluation.isOverdue ? 'overdue' : 'urgent';
    const lastUrgent = record.lastUrgentSentAtMs || 0;
    const elapsedSinceUrgent = nowMs - lastUrgent;
    const cycleKey = buildReminderCycleKey(kind, todayKey, nowMs);

    if (isNewDhakaDay) {
      // Even on a new day rollover, prevent a burst duplicate if an urgent alert just fired moments ago
      if (lastUrgent > 0 && elapsedSinceUrgent >= 0 && elapsedSinceUrgent < 60_000) {
        return { shouldNotify: false, kind, reason: 'recent_urgent_cooldown', cycleKey: record.lastCycleKey || '' };
      }
      return { shouldNotify: true, kind, reason: 'new_dhaka_day_urgent', cycleKey };
    }

    if (lastUrgent === 0 || elapsedSinceUrgent >= ADVANCE_URGENT_REPEAT_INTERVAL_MS) {
      return { shouldNotify: true, kind, reason: 'urgent_30m_interval_elapsed', cycleKey };
    }

    return { shouldNotify: false, kind, reason: 'urgent_interval_not_elapsed', cycleKey: record.lastCycleKey || '' };
  }

  const dailyCycleKey = buildReminderCycleKey('daily', todayKey, nowMs);

  // Day-1 through Day-4: strictly once per Asia/Dhaka calendar day
  if (isNewDhakaDay) {
    return { shouldNotify: true, kind: 'daily', reason: 'new_dhaka_day_daily', cycleKey: dailyCycleKey };
  }

  return { shouldNotify: false, kind: 'daily', reason: 'already_notified_today', cycleKey: dailyCycleKey };
}

/**
 * Attempts to atomically claim a reminder dispatch slot for `(uid, taskId)` in `storage`.
 * Returns the decision (including `cycleKey`) if claimed, or `null` if skipped/already claimed
 * by another render, reload, dismissal in the same cycle, or browser tab.
 */
export function tryClaimReminderDispatch(params: {
  uid: string;
  taskId: string;
  evaluation: AdvanceSettlementEvaluation;
  nowMs: number;
  tabId: string;
  storage: StorageLike | null;
  memoryFallback?: ReminderDispatchMap;
}): DueReminderDecision | null {
  const { uid, taskId, evaluation, nowMs, tabId, storage, memoryFallback } = params;
  if (!uid || !taskId) return null;

  const map = storage ? loadDispatchMap(uid, storage) : memoryFallback || {};
  const existing = map[taskId];
  const decision = evaluateReminderDue(existing, evaluation, nowMs, tabId);

  if (!decision.shouldNotify) {
    return null;
  }

  // Defensive guard: never immediately re-fire a cycle that was explicitly dismissed
  if (isCycleDismissed(existing, decision.cycleKey)) {
    return null;
  }

  const todayKey = getDhakaDateKey(nowMs);
  const nextRecord: TaskReminderDispatchRecord = {
    lastDailyDhakaDate: todayKey,
    lastReminderSentAtMs: nowMs,
    lastClaimAtMs: nowMs,
    lastClaimTabId: tabId,
    lastCycleKey: decision.cycleKey,
    ...(existing?.dismissedCycleKey ? { dismissedCycleKey: existing.dismissedCycleKey } : {}),
    ...(existing?.lastDismissedAtMs ? { lastDismissedAtMs: existing.lastDismissedAtMs } : {}),
    ...(decision.kind === 'urgent' || decision.kind === 'overdue'
      ? { lastUrgentSentAtMs: nowMs }
      : existing?.lastUrgentSentAtMs
        ? { lastUrgentSentAtMs: existing.lastUrgentSentAtMs }
        : {}),
  };

  map[taskId] = nextRecord;
  if (storage) {
    saveDispatchMap(uid, map, storage);
  }
  if (memoryFallback) {
    memoryFallback[taskId] = nextRecord;
  }

  return decision;
}

/**
 * Creates a safe tab identifier without relying on external libraries.
 */
export function createTabInstanceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Returns browser `localStorage` safely (null in SSR or blocked-storage sandboxes).
 */
export function getSafeLocalStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}
