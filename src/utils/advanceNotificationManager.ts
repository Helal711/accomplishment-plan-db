/**
 * Advance Settlement Notification Deduplication & Scheduling Manager.
 *
 * Strictly scoped per authenticated user (`ownerUid`) and per task ID.
 * Uses `localStorage` + `BroadcastChannel` (when available) so React re-renders,
 * React StrictMode double-mounts, status flips within the same interval, or
 * multiple open browser tabs never produce duplicate reminders.
 */

import {
  ADVANCE_URGENT_REPEAT_INTERVAL_MS,
  AdvanceSettlementEvaluation,
  getDhakaDateKey,
} from './advanceSettlement';

export interface TaskReminderDispatchRecord {
  lastDailyDhakaDate?: string;
  lastUrgentSentAtMs?: number;
  lastReminderSentAtMs?: number;
  lastClaimAtMs?: number;
  lastClaimTabId?: string;
}

export type ReminderDispatchMap = Record<string, TaskReminderDispatchRecord>;

export type ReminderKind = 'daily' | 'urgent' | 'overdue';

export interface DueReminderDecision {
  shouldNotify: boolean;
  kind: ReminderKind;
  reason: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const CLAIM_LOCK_WINDOW_MS = 5_000;

export function getNotificationStateStorageKey(uid: string): string {
  return `apdb_adv_notif_v1_${uid}_state`;
}

export function getNotificationPromptDismissedKey(uid: string): string {
  return `apdb_adv_notif_v1_${uid}_perm_dismissed`;
}

export function getNotificationBroadcastChannelName(uid: string): string {
  return `apdb_adv_notif_v1_${uid}`;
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
 * - Ineligible tasks or legacy tasks missing `advanceDoneAt` NEVER notify.
 * - Day-1 through Day-4: one daily reminder per Asia/Dhaka calendar day.
 * - Day-5 onward (including Day-10+ overdue): urgent reminder on each new
 *   Asia/Dhaka calendar day AND repeating every 30 minutes while active.
 * - Deduplicates against recent multi-tab claim locks.
 */
export function evaluateReminderDue(
  existingRecord: TaskReminderDispatchRecord | undefined,
  evaluation: AdvanceSettlementEvaluation,
  nowMs: number,
  currentTabId?: string
): DueReminderDecision {
  if (!evaluation.isEligible || !evaluation.hasValidAdvanceDoneDate || evaluation.dayCount === null) {
    return { shouldNotify: false, kind: 'daily', reason: 'ineligible_or_missing_date' };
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
    return { shouldNotify: false, kind: 'daily', reason: 'locked_by_other_tab' };
  }

  const isNewDhakaDay = record.lastDailyDhakaDate !== todayKey;

  if (evaluation.isDanger) {
    const kind: ReminderKind = evaluation.isOverdue ? 'overdue' : 'urgent';
    const lastUrgent = record.lastUrgentSentAtMs || 0;
    const elapsedSinceUrgent = nowMs - lastUrgent;

    if (isNewDhakaDay) {
      // Even on a new day rollover, prevent a burst duplicate if an urgent alert just fired moments ago
      if (lastUrgent > 0 && elapsedSinceUrgent >= 0 && elapsedSinceUrgent < 60_000) {
        return { shouldNotify: false, kind, reason: 'recent_urgent_cooldown' };
      }
      return { shouldNotify: true, kind, reason: 'new_dhaka_day_urgent' };
    }

    if (lastUrgent === 0 || elapsedSinceUrgent >= ADVANCE_URGENT_REPEAT_INTERVAL_MS) {
      return { shouldNotify: true, kind, reason: 'urgent_30m_interval_elapsed' };
    }

    return { shouldNotify: false, kind, reason: 'urgent_interval_not_elapsed' };
  }

  // Day-1 through Day-4: strictly once per Asia/Dhaka calendar day
  if (isNewDhakaDay) {
    return { shouldNotify: true, kind: 'daily', reason: 'new_dhaka_day_daily' };
  }

  return { shouldNotify: false, kind: 'daily', reason: 'already_notified_today' };
}

/**
 * Attempts to atomically claim a reminder dispatch slot for `(uid, taskId)` in `storage`.
 * Returns the decision if claimed, or `null` if skipped/already claimed by another render/tab.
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

  const todayKey = getDhakaDateKey(nowMs);
  const nextRecord: TaskReminderDispatchRecord = {
    lastDailyDhakaDate: todayKey,
    lastReminderSentAtMs: nowMs,
    lastClaimAtMs: nowMs,
    lastClaimTabId: tabId,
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
