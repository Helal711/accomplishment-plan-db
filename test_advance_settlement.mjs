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
  formatDhakaMonthLabel,
  getDhakaDateKey,
  getDhakaMonthKey,
  getMsUntilNextDhakaMidnight,
  isAdvanceDoneStatus,
  isAdvanceSettlementEligibleStatus,
  isAdvanceSettlementEligibleTask,
  isFinalDoneStatus,
  parseAdvanceDoneTimestampMillis,
} = require('./.tmp_adv_test/advanceSettlement.js');
const {
  evaluateReminderDue,
  filterNotificationsForDhakaMonth,
  getNotificationBroadcastChannelName,
  getNotificationStateStorageKey,
  loadDispatchMap,
  loadNotificationsForDhakaMonth,
  markAllNotificationsDismissedForMonth,
  markNotificationDismissed,
  saveNotificationsToHistory,
  tryClaimReminderDispatch,
} = require('./.tmp_adv_test/advanceNotificationManager.js');
const {
  buildSettlementNotificationTitle,
  dispatchSystemNotification,
  dismissAllSystemNotifications,
  dismissSystemNotification,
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
  assert.equal(getDhakaMonthKey(advanceDoneAtMs), '2026-12');
  assert.equal(formatDhakaMonthLabel('2026-12'), 'Dec 2026');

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

test('5. Advance Done -> Payment Approval Ready -> intermediate statuses continue until final Done', () => {
  const start = { seconds: Math.floor(dhakaTimeMs(2026, 12, 19, 11, 0, 0) / 1000), nanoseconds: 0 };
  const day5 = dhakaTimeMs(2026, 12, 23, 14, 0, 0);
  const day10 = dhakaTimeMs(2026, 12, 28, 14, 0, 0);

  // All intermediate & non-final statuses MUST keep tracking when advanceDoneAt exists
  const continuingStatuses = [
    'Advance Done',
    'Payment Approval Ready',
    'Approval Draft Ready',
    'Approval in Audit',
    'Approval in Audit (HOD)',
    'Approval in Accounts',
    'Waiting for CFO Sign',
    'Waiting for MD Sign',
    'WO Done',
    'Done from HOD',
    'Payment Pending',
    'Pending',
    'Hold from CFO',
    'Hold from MD',
    'Next Month',
    'In Progress',
    'Cancelled',
    'Cancel from HOD',
    'Cancel from CFO',
    'Cancel from MD',
    'No Need',
    'Custom Status',
  ];

  for (const status of continuingStatuses) {
    const ev = evaluateAdvanceSettlement({ status, advanceDoneAt: start }, day5);
    assert.equal(ev.isEligible, true, `Status "${status}" must remain eligible while advanceDoneAt is set`);
    assert.equal(ev.displayText, 'Advance Done: 19 Dec 2026 | Day-5');
    assert.equal(ev.isDanger, true);
    assert.equal(isFinalDoneStatus(status), false);
    const due = evaluateReminderDue(undefined, ev, day10, 'tab-1');
    assert.equal(due.shouldNotify, true, `Status "${status}" must continue sending reminders`);
  }

  // Final Done stops tracking and reminders immediately
  for (const doneVariant of ['Done', '  done  ', 'DONE']) {
    const evDone = evaluateAdvanceSettlement({ status: doneVariant, advanceDoneAt: start }, day10);
    assert.equal(isFinalDoneStatus(doneVariant), true);
    assert.equal(evDone.isEligible, false);
    assert.equal(evDone.isDanger, false);
    assert.equal(evDone.displayText, null);
    assert.equal(evaluateReminderDue(undefined, evDone, day10, 'tab-1').shouldNotify, false);
  }
});

test('6. Never-advanced tasks without advanceDoneAt remain ineligible outside Advance Done / Payment Approval Ready', () => {
  const day10 = dhakaTimeMs(2026, 12, 28, 12, 0, 0);
  for (const status of ['Draft Ready', 'Pending', 'In Progress', 'Approval in Audit', 'Cancelled', 'No Need', 'Done']) {
    const ev = evaluateAdvanceSettlement({ status, advanceDoneAt: undefined }, day10);
    assert.equal(ev.isEligible, false, `Never-advanced task in "${status}" should not trigger`);
    assert.equal(evaluateReminderDue(undefined, ev, day10, 'tab-1').shouldNotify, false);
  }
  assert.equal(isAdvanceDoneStatus('  advance   done '), true);
  assert.equal(isAdvanceSettlementEligibleStatus('payment approval ready'), true);
  assert.equal(isAdvanceSettlementEligibleTask({ status: 'Approval in Accounts', advanceDoneAt: day10 }), true);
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
  assert.match(dbCode, /isAdvanceSettlementEligibleTask\(mapped\)/, 'subscription must keep tracking non-Done tasks with advanceDoneAt');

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

test('9 & 10. Month-based separation (Dec -> Jan across year boundary) hides old history without stopping ongoing reminders', () => {
  const storage = createMemoryStorage();
  const uid = 'user-month-test';
  const start = dhakaTimeMs(2026, 12, 19, 10, 0, 0);

  // Just before midnight in Asia/Dhaka on Dec 31 (17:59:59 UTC) -> still Dec 2026
  const decEndMs = dhakaTimeMs(2026, 12, 31, 23, 59, 59);
  assert.equal(getDhakaMonthKey(decEndMs), '2026-12');
  const decEval = evaluateAdvanceSettlement({ status: 'Approval in Audit', advanceDoneAt: start }, decEndMs);
  assert.equal(decEval.dayCount, 13);
  const decClaim = tryClaimReminderDispatch({
    uid,
    taskId: 'dec-task-1',
    evaluation: decEval,
    nowMs: decEndMs,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(decClaim?.kind, 'overdue');

  saveNotificationsToHistory(
    uid,
    [
      {
        alertId: `dec-task-1_${decEndMs}_overdue`,
        taskId: 'dec-task-1',
        taskNumber: 1,
        description: 'December Advance',
        monthYear: 'Dec-2026',
        status: 'Approval in Audit',
        formattedDate: '19 Dec 2026',
        dayCount: decEval.dayCount,
        kind: 'overdue',
        title: 'OVERDUE • Task #1 (Day-13)',
        message: ADVANCE_SETTLEMENT_MESSAGE,
        triggeredAtMs: decEndMs,
        generatedMonthKey: '2026-12',
        generatedDateKey: '2026-12-31',
        cycleKey: decClaim.cycleKey,
        deliveredViaSystem: false,
      },
    ],
    storage
  );

  // 1 second later: 01 Jan 2027 00:00:00 BDT (31 Dec 2026 18:00:00 UTC) -> Jan 2027!
  const janStartMs = dhakaTimeMs(2027, 1, 1, 0, 0, 0);
  assert.equal(getDhakaMonthKey(janStartMs), '2027-01');
  assert.equal(formatDhakaMonthLabel('2027-01'), 'Jan 2027');

  // December notifications MUST NOT appear in January
  const janHistoryBefore = loadNotificationsForDhakaMonth(uid, '2027-01', storage);
  assert.equal(janHistoryBefore.length, 0);

  // Even if someone passes a mixed array to filterNotificationsForDhakaMonth, Dec is excluded
  const mixed = [
    ...loadNotificationsForDhakaMonth(uid, '2026-12', storage),
  ];
  assert.equal(filterNotificationsForDhakaMonth(mixed, '2027-01').length, 0);

  // Unfinished December task continues Day-N seamlessly into January (Day-14 from original 19 Dec 2026!)
  const janEval = evaluateAdvanceSettlement({ status: 'Approval in Audit', advanceDoneAt: start }, janStartMs);
  assert.equal(janEval.isEligible, true);
  assert.equal(janEval.dayCount, 14);
  assert.equal(janEval.displayText, 'Advance Done: 19 Dec 2026 | Day-14');

  // Reminder fires cleanly in January once cooldown passes (e.g. 01 Jan 2027 00:05 BDT)
  const janReminderMs = dhakaTimeMs(2027, 1, 1, 0, 5, 0);
  const janClaim = tryClaimReminderDispatch({
    uid,
    taskId: 'dec-task-1',
    evaluation: janEval,
    nowMs: janReminderMs,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(janClaim?.kind, 'overdue');

  saveNotificationsToHistory(
    uid,
    [
      {
        alertId: `dec-task-1_${janReminderMs}_overdue`,
        taskId: 'dec-task-1',
        taskNumber: 1,
        description: 'December Advance',
        monthYear: 'Dec-2026',
        status: 'Approval in Audit',
        formattedDate: '19 Dec 2026',
        dayCount: janEval.dayCount,
        kind: 'overdue',
        title: 'OVERDUE • Task #1 (Day-14)',
        message: ADVANCE_SETTLEMENT_MESSAGE,
        triggeredAtMs: janReminderMs,
        generatedMonthKey: '2027-01',
        generatedDateKey: '2027-01-01',
        cycleKey: janClaim.cycleKey,
        deliveredViaSystem: false,
      },
    ],
    storage
  );

  // January panel shows ONLY the January notification, while December history stays isolated
  const janList = loadNotificationsForDhakaMonth(uid, '2027-01', storage);
  const decList = loadNotificationsForDhakaMonth(uid, '2026-12', storage);
  assert.equal(janList.length, 1);
  assert.equal(janList[0].dayCount, 14);
  assert.equal(decList.length, 1);
  assert.equal(decList[0].dayCount, 13);
});

test('11. Individual dismissal & Dismiss All persist across reload without permanently stopping future reminders', () => {
  const storage = createMemoryStorage();
  const uid = 'user-dismiss-test';
  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);

  // Day-2 daily reminder
  const d2 = dhakaTimeMs(2026, 12, 20, 10, 0, 0);
  const evD2 = evaluateAdvanceSettlement({ status: 'Waiting for CFO Sign', advanceDoneAt: start }, d2);
  const claimD2 = tryClaimReminderDispatch({
    uid,
    taskId: 't-daily',
    evaluation: evD2,
    nowMs: d2,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(claimD2?.kind, 'daily');

  const d2AlertId = `t-daily_${d2}_daily`;
  saveNotificationsToHistory(
    uid,
    [
      {
        alertId: d2AlertId,
        taskId: 't-daily',
        taskNumber: 2,
        description: 'Daily task',
        monthYear: 'Dec-2026',
        status: 'Waiting for CFO Sign',
        formattedDate: '19 Dec 2026',
        dayCount: 2,
        kind: 'daily',
        title: 'Advance Reminder • Task #2 (Day-2)',
        message: ADVANCE_SETTLEMENT_MESSAGE,
        triggeredAtMs: d2,
        generatedMonthKey: '2026-12',
        generatedDateKey: '2026-12-20',
        cycleKey: claimD2.cycleKey,
        deliveredViaSystem: false,
      },
    ],
    storage
  );

  // Dismiss individually
  markNotificationDismissed({
    uid,
    alertId: d2AlertId,
    taskId: 't-daily',
    monthKey: '2026-12',
    cycleKey: claimD2.cycleKey,
    dismissedAtMs: d2 + 5_000,
    storage,
  });

  // Reload inside same cycle -> stays hidden & does NOT re-trigger
  assert.equal(loadNotificationsForDhakaMonth(uid, '2026-12', storage, { excludeDismissed: true }).length, 0);
  const reloadClaimSameDay = tryClaimReminderDispatch({
    uid,
    taskId: 't-daily',
    evaluation: evD2,
    nowMs: d2 + 60_000,
    tabId: 'tab-2',
    storage,
  });
  assert.equal(reloadClaimSameDay, null);

  // Next Asia/Dhaka day (Day-3) -> future reminder MUST still fire!
  const d3 = dhakaTimeMs(2026, 12, 21, 9, 0, 0);
  const evD3 = evaluateAdvanceSettlement({ status: 'Waiting for CFO Sign', advanceDoneAt: start }, d3);
  const claimD3 = tryClaimReminderDispatch({
    uid,
    taskId: 't-daily',
    evaluation: evD3,
    nowMs: d3,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(claimD3?.kind, 'daily');

  // Urgent Day-5: test Dismiss All + 30-min continuation
  const d5 = dhakaTimeMs(2026, 12, 23, 10, 0, 0);
  const evD5 = evaluateAdvanceSettlement({ status: 'Approval in Accounts', advanceDoneAt: start }, d5);
  const c1 = tryClaimReminderDispatch({ uid, taskId: 'u-1', evaluation: evD5, nowMs: d5, tabId: 'tab-1', storage });
  const c2 = tryClaimReminderDispatch({ uid, taskId: 'u-2', evaluation: evD5, nowMs: d5, tabId: 'tab-1', storage });
  assert.equal(c1?.kind, 'urgent');
  assert.equal(c2?.kind, 'urgent');

  saveNotificationsToHistory(
    uid,
    [
      {
        alertId: `u-1_${d5}_urgent`,
        taskId: 'u-1',
        taskNumber: 10,
        description: 'Urgent 1',
        monthYear: 'Dec-2026',
        status: 'Approval in Accounts',
        formattedDate: '19 Dec 2026',
        dayCount: 5,
        kind: 'urgent',
        title: 'URGENT • Task #10 (Day-5)',
        message: ADVANCE_SETTLEMENT_MESSAGE,
        triggeredAtMs: d5,
        generatedMonthKey: '2026-12',
        generatedDateKey: '2026-12-23',
        cycleKey: c1.cycleKey,
        deliveredViaSystem: false,
      },
      {
        alertId: `u-2_${d5}_urgent`,
        taskId: 'u-2',
        taskNumber: 11,
        description: 'Urgent 2',
        monthYear: 'Dec-2026',
        status: 'Approval in Accounts',
        formattedDate: '19 Dec 2026',
        dayCount: 5,
        kind: 'urgent',
        title: 'URGENT • Task #11 (Day-5)',
        message: ADVANCE_SETTLEMENT_MESSAGE,
        triggeredAtMs: d5,
        generatedMonthKey: '2026-12',
        generatedDateKey: '2026-12-23',
        cycleKey: c2.cycleKey,
        deliveredViaSystem: false,
      },
    ],
    storage
  );

  const dismissAllRes = markAllNotificationsDismissedForMonth({
    uid,
    monthKey: '2026-12',
    dismissedAtMs: d5 + 10_000,
    storage,
  });
  assert.equal(dismissAllRes.dismissedAlertIds.length, 2);
  assert.equal(loadNotificationsForDhakaMonth(uid, '2026-12', storage, { excludeDismissed: true }).length, 0);

  // 10 minutes later -> still suppressed in same cycle
  assert.equal(
    tryClaimReminderDispatch({
      uid,
      taskId: 'u-1',
      evaluation: evD5,
      nowMs: d5 + 10 * 60 * 1000,
      tabId: 'tab-2',
      storage,
    }),
    null
  );

  // 30 minutes later -> urgent reminder fires again!
  assert.equal(
    tryClaimReminderDispatch({
      uid,
      taskId: 'u-1',
      evaluation: evD5,
      nowMs: d5 + ADVANCE_URGENT_REPEAT_INTERVAL_MS,
      tabId: 'tab-2',
      storage,
    })?.kind,
    'urgent'
  );
});

test('12. Notification platform compatibility, Android WebView dismiss bridge & older WebView fallback', () => {
  const originalWindow = globalThis.window;

  try {
    // Web browser with denied permission -> returns false so in-app fallback shows
    globalThis.window = { Notification: { permission: 'denied' } };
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

    // Older Android WebView (only AndroidDownloadBridge) -> in_app_only
    globalThis.window = {
      AndroidDownloadBridge: {},
      Notification: { permission: 'granted' },
    };
    assert.equal(getActiveNotificationPlatform(), 'in_app_only');
    assert.equal(getSystemNotificationPermission(), 'unsupported');
    assert.equal(dismissSystemNotification('t1'), false);
    assert.equal(dismissAllSystemNotifications(), false);

    // Android WebView with showNotification but without dismiss methods -> safe fallback
    globalThis.window = {
      AndroidDownloadBridge: {},
      AndroidNotificationBridge: {
        isSupported: () => true,
        getPermissionStatus: () => 'granted',
        showNotification: () => true,
      },
    };
    assert.equal(dismissSystemNotification('t2'), false);
    assert.equal(dismissAllSystemNotifications(), false);

    // Updated Android WebView with full show + dismiss bridge
    let receivedPayload = null;
    const dismissedIds = [];
    let dismissedAllCalled = false;
    globalThis.window = {
      AndroidDownloadBridge: {},
      AndroidNotificationBridge: {
        isSupported: () => true,
        getPermissionStatus: () => 'granted',
        showNotification: (json) => {
          receivedPayload = JSON.parse(json);
          return true;
        },
        dismissNotification: (id) => {
          dismissedIds.push(id);
          return true;
        },
        dismissAllNotifications: () => {
          dismissedAllCalled = true;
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
    assert.equal(dismissSystemNotification('t2'), true);
    assert.deepEqual(dismissedIds, ['t2']);
    assert.equal(dismissAllSystemNotifications(), true);
    assert.equal(dismissedAllCalled, true);
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});

test('13. Deduplication across tabs, daily cadence, 30-min urgent repeat & Electron Desktop isolation', () => {
  const storage = createMemoryStorage();
  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);

  const d1Morning = dhakaTimeMs(2026, 12, 19, 10, 0, 0);
  const evDay1 = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, d1Morning);
  assert.equal(
    tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evDay1, nowMs: d1Morning, tabId: 'tab-1', storage })?.kind,
    'daily'
  );
  // Second tab 2 seconds later -> deduplicated
  assert.equal(
    tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evDay1, nowMs: d1Morning + 2_000, tabId: 'tab-2', storage }),
    null
  );
  // 2 hours later -> still deduplicated
  assert.equal(
    tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evDay1, nowMs: d1Morning + 2 * 60 * 60 * 1000, tabId: 'tab-1', storage }),
    null
  );

  // Day-5 urgent repeat cadence
  const d5 = dhakaTimeMs(2026, 12, 23, 10, 0, 0);
  const evDay5 = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, d5);
  assert.equal(
    tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evDay5, nowMs: d5, tabId: 'tab-1', storage })?.kind,
    'urgent'
  );
  assert.equal(
    tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evDay5, nowMs: d5 + ADVANCE_URGENT_REPEAT_INTERVAL_MS - 60_000, tabId: 'tab-1', storage }),
    null
  );
  assert.equal(
    tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evDay5, nowMs: d5 + ADVANCE_URGENT_REPEAT_INTERVAL_MS, tabId: 'tab-2', storage })?.kind,
    'urgent'
  );

  // Electron Desktop stays completely disabled
  const ctxCode = fs.readFileSync('src/context/AdvanceSettlementContext.tsx', 'utf8');
  assert.match(ctxCode, /const isEnabled = !isDesktopApp\(\);/);
  assert.match(ctxCode, /const activeUid = isEnabled \? currentUser\?\.uid \|\| null : null;/);
});

test('14. Per-user isolation keeps storage keys, history, and BroadcastChannels strictly segregated', () => {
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

  saveNotificationsToHistory(
    'user-a',
    [
      {
        alertId: `shared-task-id_${now}_urgent`,
        taskId: 'shared-task-id',
        taskNumber: 1,
        description: 'User A secret task',
        monthYear: 'Dec-2026',
        status: 'Advance Done',
        formattedDate: '19 Dec 2026',
        dayCount: 5,
        kind: 'urgent',
        title: 'URGENT • Task #1 (Day-5)',
        message: ADVANCE_SETTLEMENT_MESSAGE,
        triggeredAtMs: now,
        generatedMonthKey: '2026-12',
        generatedDateKey: '2026-12-23',
        cycleKey: `urgent_2026-12-23_${now}`,
        deliveredViaSystem: false,
      },
    ],
    storage
  );

  // User B has completely empty dispatch state and monthly history even for the same task ID
  assert.deepEqual(loadDispatchMap('user-b', storage), {});
  assert.deepEqual(loadNotificationsForDhakaMonth('user-b', '2026-12', storage), []);
  assert.equal(
    tryClaimReminderDispatch({
      uid: 'user-b',
      taskId: 'shared-task-id',
      evaluation: ev,
      nowMs: now,
      tabId: 'tab-1',
      storage,
    })?.kind,
    'urgent'
  );
});
