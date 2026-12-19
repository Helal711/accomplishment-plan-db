import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  ADVANCE_SETTLEMENT_MESSAGE,
  ADVANCE_URGENT_REPEAT_INTERVAL_MS,
  evaluateAdvanceSettlement,
  formatDhakaDateDisplay,
  getDhakaDateKey,
  getMsUntilNextDhakaMidnight,
  isAdvanceDoneStatus,
  isAdvanceSettlementEligibleStatus,
  parseAdvanceDoneTimestampMillis,
} = require('./.tmp_adv_test/advanceSettlement.js');
const {
  evaluateReminderDue,
  getNotificationBroadcastChannelName,
  getNotificationStateStorageKey,
  loadDispatchMap,
  tryClaimReminderDispatch,
} = require('./.tmp_adv_test/advanceNotificationManager.js');
const {
  buildSettlementNotificationTitle,
  dispatchSystemNotification,
  getActiveNotificationPlatform,
  getSystemNotificationPermission,
} = require('./.tmp_adv_test/notificationBridge.js');

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => store.set(key, String(val)),
    removeItem: (key) => store.delete(key),
    _store: store,
  };
}

// Helper: construct UTC epoch millis for a given Asia/Dhaka (UTC+6) local wall time
function dhakaTimeMs(year, month, day, hour = 10, minute = 0, second = 0) {
  return Date.UTC(year, month - 1, day, hour - 6, minute, second);
}

test('1 & 2. Day count uses Asia/Dhaka calendar boundaries (Day-1 same day, Day-2 at midnight BDT)', () => {
  const advanceDoneAtMs = dhakaTimeMs(2026, 12, 19, 23, 55, 0); // 19 Dec 2026 23:55 Asia/Dhaka (17:55 UTC)
  assert.equal(formatDhakaDateDisplay(advanceDoneAtMs), '19 Dec 2026');
  assert.equal(getDhakaDateKey(advanceDoneAtMs), '2026-12-19');

  // Same BDT calendar day (19 Dec 23:59:59 BDT) -> Day-1
  const endOfDay1 = dhakaTimeMs(2026, 12, 19, 23, 59, 59);
  const evalDay1 = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: advanceDoneAtMs }, endOfDay1);
  assert.equal(evalDay1.isEligible, true);
  assert.equal(evalDay1.dayCount, 1);
  assert.equal(evalDay1.severity, 'normal');
  assert.equal(evalDay1.isDanger, false);
  assert.equal(evalDay1.displayText, 'Advance Done: 19 Dec 2026 | Day-1');

  // 1 second later: 20 Dec 00:00:00 BDT (19 Dec 18:00:00 UTC!) -> Day-2
  const startOfDay2 = dhakaTimeMs(2026, 12, 20, 0, 0, 0);
  const evalDay2 = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: advanceDoneAtMs }, startOfDay2);
  assert.equal(evalDay2.dayCount, 2);
  assert.equal(evalDay2.severity, 'normal');
  assert.equal(evalDay2.displayText, 'Advance Done: 19 Dec 2026 | Day-2');

  // Exact midnight rollover timer from 23:59:00 BDT should be ~60s (+ buffer)
  const msToMidnight = getMsUntilNextDhakaMidnight(dhakaTimeMs(2026, 12, 19, 23, 59, 0));
  assert.ok(msToMidnight >= 60_000 && msToMidnight <= 62_000, `Expected ~60s, got ${msToMidnight}`);
});

test('3 & 4. Day-1..4 normal, Day-5..9 danger red warning, Day-10+ overdue urgent', () => {
  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);
  for (const [day, expectedDayNum, expectedSeverity, expectedDanger, expectedOverdue] of [
    [19, 1, 'normal', false, false],
    [20, 2, 'normal', false, false],
    [21, 3, 'normal', false, false],
    [22, 4, 'normal', false, false],
    [23, 5, 'danger', true, false],
    [27, 9, 'danger', true, false],
    [28, 10, 'overdue', true, true],
    [30, 12, 'overdue', true, true],
  ]) {
    const now = dhakaTimeMs(2026, 12, day, 12, 0, 0);
    const ev = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, now);
    assert.equal(ev.dayCount, expectedDayNum);
    assert.equal(ev.severity, expectedSeverity);
    assert.equal(ev.isDanger, expectedDanger);
    assert.equal(ev.isOverdue, expectedOverdue);
    assert.equal(ev.displayText, `Advance Done: 19 Dec 2026 | Day-${expectedDayNum}`);
  }
});

test('5. Payment Approval Ready preserves exact original date and day count', () => {
  const start = { seconds: Math.floor(dhakaTimeMs(2026, 12, 19, 11, 0, 0) / 1000), nanoseconds: 0 };
  const day5 = dhakaTimeMs(2026, 12, 23, 14, 0, 0);

  const ev1 = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, day5);
  const ev2 = evaluateAdvanceSettlement({ status: 'Payment Approval Ready', advanceDoneAt: start }, day5);

  assert.equal(ev1.displayText, 'Advance Done: 19 Dec 2026 | Day-5');
  assert.equal(ev2.displayText, 'Advance Done: 19 Dec 2026 | Day-5');
  assert.equal(ev2.isDanger, true);
});

test('6. Done, Cancelled, No Need, and unrelated statuses stop eligibility and reminders', () => {
  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);
  const day10 = dhakaTimeMs(2026, 12, 28, 12, 0, 0);

  for (const status of ['Done', 'Done from HOD', 'WO Done', 'Cancelled', 'Cancel from CFO', 'No Need', 'Draft Ready', 'Pending', 'Advance Ready']) {
    const ev = evaluateAdvanceSettlement({ status, advanceDoneAt: start }, day10);
    assert.equal(ev.isEligible, false, `Status "${status}" should be ineligible`);
    assert.equal(ev.isDanger, false);
    assert.equal(ev.displayText, null);
    const due = evaluateReminderDue(undefined, ev, day10, 'tab-1');
    assert.equal(due.shouldNotify, false);
  }
  assert.equal(isAdvanceDoneStatus('  advance   done '), true);
  assert.equal(isAdvanceSettlementEligibleStatus('payment approval ready'), true);
});

test('7. Timestamp parsing supports Firestore Timestamp shapes and db.ts + firestore.rules protect immutability', () => {
  const ms = dhakaTimeMs(2026, 12, 19, 10, 0, 0);
  assert.equal(parseAdvanceDoneTimestampMillis({ toMillis: () => ms }), ms);
  assert.equal(parseAdvanceDoneTimestampMillis({ seconds: Math.floor(ms / 1000), nanoseconds: 0 }), ms);
  assert.equal(parseAdvanceDoneTimestampMillis({ _seconds: Math.floor(ms / 1000), _nanoseconds: 0 }), ms);
  assert.equal(parseAdvanceDoneTimestampMillis(new Date(ms)), ms);
  assert.equal(parseAdvanceDoneTimestampMillis(ms), ms);
  assert.equal(parseAdvanceDoneTimestampMillis(new Date(ms).toISOString()), ms);

  const dbCode = fs.readFileSync('src/firebase/db.ts', 'utf8');
  assert.match(dbCode, /advanceDoneAt:\s*_ignoredAdvanceDoneAt/, 'updateTask must strip caller advanceDoneAt');
  assert.match(dbCode, /hasExistingAdvanceDoneAt/, 'db.ts must conditionally check existing advanceDoneAt');
  assert.match(dbCode, /runTransaction/, 'db.ts must use atomic transactions for write-once stamping');

  const rulesCode = fs.readFileSync('firestore.rules', 'utf8');
  assert.match(rulesCode, /'advanceDoneAt' in data.*is timestamp/, 'firestore.rules must validate advanceDoneAt as timestamp');
  assert.match(rulesCode, /incoming\(\)\.advanceDoneAt == existing\(\)\.advanceDoneAt/, 'firestore.rules must prevent overwriting advanceDoneAt');
});

test('8. Legacy task without advanceDoneAt never fabricates a date from createdAt/expectedDate', () => {
  const now = dhakaTimeMs(2026, 12, 28, 12, 0, 0);
  const ev = evaluateAdvanceSettlement(
    {
      status: 'Advance Done',
      advanceDoneAt: undefined,
      // Intentionally present unrelated fields to confirm they are ignored
      createdAt: dhakaTimeMs(2026, 11, 1, 9, 0, 0),
      expectedDate: '10 Nov 2026',
    },
    now
  );
  assert.equal(ev.isEligible, true);
  assert.equal(ev.hasValidAdvanceDoneDate, false);
  assert.equal(ev.isLegacyMissingDate, true);
  assert.equal(ev.dayCount, null);
  assert.equal(ev.formattedDate, null);
  assert.equal(ev.displayText, null);
  assert.equal(ev.isDanger, false);
  assert.equal(ev.severity, 'missing_date');

  const due = evaluateReminderDue(undefined, ev, now, 'tab-1');
  assert.equal(due.shouldNotify, false);
});

test('9 & 10. Notification platform compatibility & Android WebView bridge fallback', () => {
  const originalWindow = globalThis.window;

  try {
    // Web browser with denied permission -> returns false so in-app fallback shows
    globalThis.window = {
      Notification: { permission: 'denied' },
    };
    assert.equal(getActiveNotificationPlatform(), 'web_browser');
    assert.equal(getSystemNotificationPermission(), 'denied');
    assert.equal(
      dispatchSystemNotification({
        id: 't1',
        title: buildSettlementNotificationTitle({ kind: 'urgent', taskNumber: 1, dayCount: 5 }),
        body: ADVANCE_SETTLEMENT_MESSAGE,
        kind: 'urgent',
        urgent: true,
        overdue: false,
        dayCount: 5,
        taskNumber: 1,
        formattedDate: '19 Dec 2026',
      }),
      false
    );

    // Older Android WebView (only AndroidDownloadBridge, no AndroidNotificationBridge) -> in_app_only
    globalThis.window = {
      AndroidDownloadBridge: {},
      Notification: { permission: 'granted' }, // must NOT blindly trust Notification in WebView
    };
    assert.equal(getActiveNotificationPlatform(), 'in_app_only');
    assert.equal(getSystemNotificationPermission(), 'unsupported');

    // Updated Android WebView with AndroidNotificationBridge granted -> calls native bridge
    let receivedPayload = null;
    globalThis.window = {
      AndroidDownloadBridge: {},
      AndroidNotificationBridge: {
        isSupported: () => true,
        getPermissionStatus: () => 'granted',
        showNotification: (json) => {
          receivedPayload = JSON.parse(json);
          return true;
        },
      },
    };
    assert.equal(getActiveNotificationPlatform(), 'android_webview');
    assert.equal(getSystemNotificationPermission(), 'granted');
    const sent = dispatchSystemNotification({
      id: 't2',
      title: buildSettlementNotificationTitle({ kind: 'overdue', taskNumber: 4, dayCount: 10 }),
      body: ADVANCE_SETTLEMENT_MESSAGE,
      kind: 'overdue',
      urgent: true,
      overdue: true,
      dayCount: 10,
      taskNumber: 4,
      formattedDate: '19 Dec 2026',
    });
    assert.equal(sent, true);
    assert.equal(receivedPayload.body, 'এই বিলটি ১০ দিনের মধ্যেই সেটেল করতে হবে, দ্রুত পদক্ষেপ নিন।');
    assert.equal(receivedPayload.overdue, true);
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});

test('11. Deduplication across re-renders, multiple tabs, daily cadence, and 30-min urgent repeat', () => {
  const storage = createMemoryStorage();
  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);

  // Day-1 morning: fires once
  const d1Morning = dhakaTimeMs(2026, 12, 19, 10, 0, 0);
  const evDay1 = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, d1Morning);
  const first = tryClaimReminderDispatch({
    uid: 'user-a',
    taskId: 'task-1',
    evaluation: evDay1,
    nowMs: d1Morning,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(first?.kind, 'daily');

  // Re-render / second tab 2 seconds later on Day-1 -> deduplicated
  const second = tryClaimReminderDispatch({
    uid: 'user-a',
    taskId: 'task-1',
    evaluation: evDay1,
    nowMs: d1Morning + 2_000,
    tabId: 'tab-2',
    storage,
  });
  assert.equal(second, null);

  // 2 hours later on Day-1 -> still deduplicated (only once per Dhaka day for Day-1..4)
  const third = tryClaimReminderDispatch({
    uid: 'user-a',
    taskId: 'task-1',
    evaluation: evDay1,
    nowMs: d1Morning + 2 * 60 * 60 * 1000,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(third, null);

  // Day-5: urgent fires immediately
  const d5 = dhakaTimeMs(2026, 12, 23, 10, 0, 0);
  const evDay5 = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, d5);
  const d5First = tryClaimReminderDispatch({
    uid: 'user-a',
    taskId: 'task-1',
    evaluation: evDay5,
    nowMs: d5,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(d5First?.kind, 'urgent');

  // 29 minutes later -> blocked
  const d5TooSoon = tryClaimReminderDispatch({
    uid: 'user-a',
    taskId: 'task-1',
    evaluation: evDay5,
    nowMs: d5 + ADVANCE_URGENT_REPEAT_INTERVAL_MS - 60_000,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(d5TooSoon, null);

  // 30 minutes later -> urgent repeat fires
  const d5Repeat = tryClaimReminderDispatch({
    uid: 'user-a',
    taskId: 'task-1',
    evaluation: evDay5,
    nowMs: d5 + ADVANCE_URGENT_REPEAT_INTERVAL_MS,
    tabId: 'tab-2',
    storage,
  });
  assert.equal(d5Repeat?.kind, 'urgent');

  // Verify Day-10 reports kind === 'overdue'
  const d10 = dhakaTimeMs(2026, 12, 28, 10, 0, 0);
  const evDay10 = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, d10);
  const d10Alert = tryClaimReminderDispatch({
    uid: 'user-a',
    taskId: 'task-1',
    evaluation: evDay10,
    nowMs: d10,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(d10Alert?.kind, 'overdue');
});

test('12. Per-user isolation keeps storage keys and BroadcastChannels strictly segregated', () => {
  const storage = createMemoryStorage();
  assert.notEqual(getNotificationStateStorageKey('user-a'), getNotificationStateStorageKey('user-b'));
  assert.notEqual(getNotificationBroadcastChannelName('user-a'), getNotificationBroadcastChannelName('user-b'));

  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);
  const now = dhakaTimeMs(2026, 12, 23, 10, 0, 0);
  const ev = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, now);

  tryClaimReminderDispatch({
    uid: 'user-a',
    taskId: 'shared-task-id',
    evaluation: ev,
    nowMs: now,
    tabId: 'tab-1',
    storage,
  });

  // User B has completely empty dispatch state even for the same task ID
  assert.deepEqual(loadDispatchMap('user-b', storage), {});
  const userBClaim = tryClaimReminderDispatch({
    uid: 'user-b',
    taskId: 'shared-task-id',
    evaluation: ev,
    nowMs: now,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(userBClaim?.kind, 'urgent');
});
