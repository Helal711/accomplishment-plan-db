/**
 * Advance Settlement Reminder & Alert System — Pure Domain Utilities.
 *
 * Strictly scoped to Website (React/Vite) and Android WebView.
 * All calendar day math uses the Asia/Dhaka timezone (UTC+6) so day counts
 * roll over precisely at midnight Bangladesh time without ever mutating Firestore.
 */

export const ADVANCE_SETTLEMENT_TIMEZONE = 'Asia/Dhaka';

export const ADVANCE_SETTLEMENT_MESSAGE =
  'এই বিলটি ১০ দিনের মধ্যেই সেটেল করতে হবে, দ্রুত পদক্ষেপ নিন।';

export const ADVANCE_DONE_STATUS_KEY = 'advance done';
export const PAYMENT_APPROVAL_READY_STATUS_KEY = 'payment approval ready';
export const FINAL_DONE_STATUS_KEY = 'done';

export const ADVANCE_DANGER_DAY_THRESHOLD = 5;
export const ADVANCE_OVERDUE_DAY_THRESHOLD = 10;

/** 30-minute repeat interval for urgent (Day-5+) reminders while app is active */
export const ADVANCE_URGENT_REPEAT_INTERVAL_MS = 30 * 60 * 1000;

const MS_PER_DAY = 86_400_000;

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export type AdvanceSettlementSeverity = 'normal' | 'danger' | 'overdue' | 'missing_date';

export interface DhakaCalendarParts {
  year: number;
  month: number; // 1-12
  day: number;   // 1-31
}

export interface AdvanceSettlementEvaluation {
  isEligible: boolean;
  hasValidAdvanceDoneDate: boolean;
  isLegacyMissingDate: boolean;
  advanceDoneAtMs: number | null;
  dhakaStartDateKey: string | null;
  formattedDate: string | null;
  dayCount: number | null;
  severity: AdvanceSettlementSeverity;
  isDanger: boolean;
  isOverdue: boolean;
  displayText: string | null;
}

const dhakaPartsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: ADVANCE_SETTLEMENT_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const dhakaDateTimeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: ADVANCE_SETTLEMENT_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function normalizeAdvanceStatusKey(statusName: string | undefined | null): string {
  return (statusName || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function isAdvanceDoneStatus(statusName: string | undefined | null): boolean {
  return normalizeAdvanceStatusKey(statusName) === ADVANCE_DONE_STATUS_KEY;
}

export function isPaymentApprovalReadyStatus(statusName: string | undefined | null): boolean {
  return normalizeAdvanceStatusKey(statusName) === PAYMENT_APPROVAL_READY_STATUS_KEY;
}

/**
 * Returns true ONLY for the final `Done` status (case/whitespace-insensitive).
 * Non-Done statuses such as `Done from HOD`, `WO Done`, `Cancelled`, `No Need`,
 * and all intermediate workflow statuses return false.
 */
export function isFinalDoneStatus(statusName: string | undefined | null): boolean {
  return normalizeAdvanceStatusKey(statusName) === FINAL_DONE_STATUS_KEY;
}

/**
 * Returns true for statuses where legacy missing-date tracking applies even before
 * an `advanceDoneAt` timestamp exists (`Advance Done` and `Payment Approval Ready`).
 * For full task eligibility (continuing through all intermediate statuses until final
 * `Done`), use `isAdvanceSettlementEligibleTask`.
 */
export function isAdvanceSettlementEligibleStatus(statusName: string | undefined | null): boolean {
  const key = normalizeAdvanceStatusKey(statusName);
  return key === ADVANCE_DONE_STATUS_KEY || key === PAYMENT_APPROVAL_READY_STATUS_KEY;
}

/**
 * Determines whether a task should be tracked by the Advance Settlement Tracker.
 *
 * Lifecycle rules:
 * - Once a task reaches the final `Done` status, tracking and notifications stop immediately.
 * - Any non-`Done` task with a valid permanent `advanceDoneAt` timestamp continues tracking
 *   and receiving reminders across `Payment Approval Ready` and all subsequent intermediate
 *   statuses without resetting `advanceDoneAt`.
 * - Legacy tasks without `advanceDoneAt` are flagged only when in `Advance Done` or
 *   `Payment Approval Ready` so unrelated never-advanced tasks are not misclassified.
 */
export function isAdvanceSettlementEligibleTask(task: {
  status?: string | null;
  advanceDoneAt?: unknown;
}): boolean {
  if (isFinalDoneStatus(task.status)) {
    return false;
  }
  if (parseAdvanceDoneTimestampMillis(task.advanceDoneAt) !== null) {
    return true;
  }
  return isAdvanceSettlementEligibleStatus(task.status);
}

/**
 * Extracts a positive epoch millisecond timestamp from a Firestore Timestamp,
 * serialized `{ seconds, nanoseconds }` object, Date, finite number, or ISO string.
 * Returns null if missing or invalid — never substitutes another date or current time.
 */
export function parseAdvanceDoneTimestampMillis(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || value === false) {
    return null;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
  }

  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
  }

  if (typeof value === 'object') {
    const obj = value as {
      toMillis?: () => number;
      seconds?: unknown;
      nanoseconds?: unknown;
      _seconds?: unknown;
      _nanoseconds?: unknown;
    };

    if (typeof obj.toMillis === 'function') {
      try {
        const ms = obj.toMillis();
        return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null;
      } catch {
        return null;
      }
    }

    const rawSeconds =
      typeof obj.seconds === 'number'
        ? obj.seconds
        : typeof obj._seconds === 'number'
          ? obj._seconds
          : null;
    const rawNanos =
      typeof obj.nanoseconds === 'number'
        ? obj.nanoseconds
        : typeof obj._nanoseconds === 'number'
          ? obj._nanoseconds
          : 0;

    if (rawSeconds !== null && Number.isFinite(rawSeconds)) {
      const ms = Math.floor(rawSeconds * 1000 + (Number.isFinite(rawNanos) ? rawNanos : 0) / 1_000_000);
      return ms > 0 ? ms : null;
    }
  }

  return null;
}

/**
 * Returns the calendar year, month (1-12), and day (1-31) in the Asia/Dhaka timezone.
 */
export function getDhakaCalendarParts(epochMs: number): DhakaCalendarParts {
  const parts = dhakaPartsFormatter.formatToParts(new Date(epochMs));
  let year = 1970;
  let month = 1;
  let day = 1;

  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
  }

  return { year, month, day };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Returns the Asia/Dhaka calendar date key in `YYYY-MM-DD` format (e.g., `2026-12-19`).
 */
export function getDhakaDateKey(epochMs: number): string {
  const { year, month, day } = getDhakaCalendarParts(epochMs);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Returns the Asia/Dhaka calendar month key in `YYYY-MM` format (e.g., `2026-12`, `2027-01`).
 */
export function getDhakaMonthKey(epochMs: number): string {
  const { year, month } = getDhakaCalendarParts(epochMs);
  return `${year}-${pad2(month)}`;
}

/**
 * Formats an Asia/Dhaka month key (`YYYY-MM`) as `MMM YYYY` (e.g., `Dec 2026`, `Jan 2027`).
 */
export function formatDhakaMonthLabel(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec((monthKey || '').trim());
  if (!match) return monthKey || '';
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const label = SHORT_MONTHS[monthIdx];
  if (!label || !Number.isFinite(year)) return monthKey;
  return `${label} ${year}`;
}

/**
 * Returns true if `epochMs` falls inside the given `YYYY-MM` Asia/Dhaka calendar month.
 */
export function isTimestampInDhakaMonth(epochMs: number, monthKey: string): boolean {
  if (!Number.isFinite(epochMs) || epochMs <= 0 || !monthKey) return false;
  return getDhakaMonthKey(epochMs) === monthKey;
}

/**
 * Formats an epoch millisecond timestamp as `DD MMM YYYY` in Asia/Dhaka timezone
 * (e.g., `19 Dec 2026`).
 */
export function formatDhakaDateDisplay(epochMs: number): string {
  const { year, month, day } = getDhakaCalendarParts(epochMs);
  const monthLabel = SHORT_MONTHS[month - 1] || 'Jan';
  return `${pad2(day)} ${monthLabel} ${year}`;
}

function toCalendarDayNumber(parts: DhakaCalendarParts): number {
  return Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / MS_PER_DAY);
}

/**
 * Calculates the inclusive calendar day count from `advanceDoneAtMs` to `nowMs`
 * using Asia/Dhaka calendar dates.
 *
 * The calendar date on which Advance Done occurred is Day-1.
 * Example:
 * - 19 Dec 2026 -> 19 Dec 2026: Day-1
 * - 19 Dec 2026 -> 20 Dec 2026: Day-2
 * - 19 Dec 2026 -> 23 Dec 2026: Day-5
 * - 19 Dec 2026 -> 28 Dec 2026: Day-10
 */
export function calculateAdvanceDayCount(advanceDoneAtMs: number, nowMs: number = Date.now()): number {
  const startParts = getDhakaCalendarParts(advanceDoneAtMs);
  const nowParts = getDhakaCalendarParts(nowMs);
  const diffDays = toCalendarDayNumber(nowParts) - toCalendarDayNumber(startParts);
  return Math.max(1, diffDays + 1);
}

/**
 * Returns milliseconds remaining until the next 00:00:00 midnight in Asia/Dhaka timezone
 * (plus a small safety buffer so formatted dates and day counts definitely roll over).
 */
export function getMsUntilNextDhakaMidnight(nowMs: number = Date.now()): number {
  const parts = dhakaDateTimeFormatter.formatToParts(new Date(nowMs));
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    if (part.type === 'hour') {
      const h = Number(part.value);
      hour = h === 24 ? 0 : h;
    } else if (part.type === 'minute') {
      minute = Number(part.value);
    } else if (part.type === 'second') {
      second = Number(part.value);
    }
  }

  const msSinceMidnight = ((hour * 60 + minute) * 60 + second) * 1000 + (nowMs % 1000);
  const remaining = MS_PER_DAY - msSinceMidnight;
  // Minimum 1s safety guard, add 150ms buffer so Date.now() is strictly past 00:00:00 Dhaka time
  return Math.max(1_000, remaining + 150);
}

/**
 * Evaluates a task's Advance Settlement status dynamically at `nowMs`.
 * Strictly inspects ONLY `status` and `advanceDoneAt` — never invents a date from
 * `createdAt`, `updatedAt`, or `expectedDate`.
 * Continues tracking through all intermediate statuses until final `Done`.
 */
export function evaluateAdvanceSettlement(
  task: { status?: string | null; advanceDoneAt?: unknown },
  nowMs: number = Date.now()
): AdvanceSettlementEvaluation {
  const isEligible = isAdvanceSettlementEligibleTask(task);
  if (!isEligible) {
    return {
      isEligible: false,
      hasValidAdvanceDoneDate: false,
      isLegacyMissingDate: false,
      advanceDoneAtMs: null,
      dhakaStartDateKey: null,
      formattedDate: null,
      dayCount: null,
      severity: 'normal',
      isDanger: false,
      isOverdue: false,
      displayText: null,
    };
  }

  const advanceDoneAtMs = parseAdvanceDoneTimestampMillis(task.advanceDoneAt);
  if (advanceDoneAtMs === null) {
    return {
      isEligible: true,
      hasValidAdvanceDoneDate: false,
      isLegacyMissingDate: true,
      advanceDoneAtMs: null,
      dhakaStartDateKey: null,
      formattedDate: null,
      dayCount: null,
      severity: 'missing_date',
      isDanger: false,
      isOverdue: false,
      displayText: null,
    };
  }

  const formattedDate = formatDhakaDateDisplay(advanceDoneAtMs);
  const dhakaStartDateKey = getDhakaDateKey(advanceDoneAtMs);
  const dayCount = calculateAdvanceDayCount(advanceDoneAtMs, nowMs);
  const isOverdue = dayCount >= ADVANCE_OVERDUE_DAY_THRESHOLD;
  const isDanger = dayCount >= ADVANCE_DANGER_DAY_THRESHOLD;
  const severity: AdvanceSettlementSeverity = isOverdue
    ? 'overdue'
    : isDanger
      ? 'danger'
      : 'normal';

  return {
    isEligible: true,
    hasValidAdvanceDoneDate: true,
    isLegacyMissingDate: false,
    advanceDoneAtMs,
    dhakaStartDateKey,
    formattedDate,
    dayCount,
    severity,
    isDanger,
    isOverdue,
    displayText: `Advance Done: ${formattedDate} | Day-${dayCount}`,
  };
}
