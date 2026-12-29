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
  clearNotificationHistoryForMonth,
  collectTrackedLocalTaskIds,
  evaluateReminderDue,
  filterNotificationsForDhakaMonth,
  getNotificationBroadcastChannelName,
  getNotificationHistoryStorageKey,
  getNotificationStateStorageKey,
  loadAllNotificationHistory,
  loadDispatchMap,
  loadNotificationsForDhakaMonth,
  markAllNotificationsDismissedForMonth,
  markNotificationDismissed,
  pruneNotificationHistoryToActiveMonth,
  removeNotificationsForTasks,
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

function makeHistoryItem({ taskId, taskNumber = 1, description = 'Test Advance', status = 'Advance Done', formattedDate = '19 Dec 2026', dayCount = 5, kind = 'urgent', triggeredAtMs, cycleKey }) {
  const monthKey = getDhakaMonthKey(triggeredAtMs);
  const dateKey = getDhakaDateKey(triggeredAtMs);
  return {
    alertId: `${taskId}_${triggeredAtMs}_${kind}`,
    taskId,
    taskNumber,
    description,
    monthYear: formatDhakaMonthLabel(monthKey).replace(' ', '-'),
    status,
    formattedDate,
    dayCount,
    kind,
    title: buildSettlementNotificationTitle({ kind, taskNumber, dayCount }),
    message: ADVANCE_SETTLEMENT_MESSAGE,
    triggeredAtMs,
    generatedMonthKey: monthKey,
    generatedDateKey: dateKey,
    cycleKey: cycleKey || `${kind}_${dateKey}_${triggeredAtMs}`,
    deliveredViaSystem: false,
    dismissed: false,
  };
}

test('1 & 2. Day count uses Asia/Dhaka calendar boundaries (Day-1 same day, Day-2 at midnight BDT)', () => {
  const advanceDoneAtMs = dhakaTimeMs(2026, 12, 19, 23, 55, 0);
  assert.equal(formatDhakaDateDisplay(advanceDoneAtMs), '19 Dec 2026');
  assert.equal(getDhakaDateKey(advanceDoneAtMs), '2026-12-19');
  assert.equal(getDhakaMonthKey(advanceDoneAtMs), '2026-12');
  assert.equal(formatDhakaMonthLabel('2026-12'), 'Dec 2026');

  const evalDay1 = evaluateAdvanceSettlement(
    { status: 'Advance Done', advanceDoneAt: advanceDoneAtMs },
    dhakaTimeMs(2026, 12, 19, 23, 59, 59)
  );
  assert.equal(evalDay1.dayCount, 1);
  assert.equal(evalDay1.severity, 'normal');
  assert.equal(evalDay1.displayText, 'Advance Done: 19 Dec 2026 | Day-1');

  // 20 Dec 00:00:00 BDT (19 Dec 18:00:00 UTC) -> Day-2
  const evalDay2 = evaluateAdvanceSettlement(
    { status: 'Advance Done', advanceDoneAt: advanceDoneAtMs },
    dhakaTimeMs(2026, 12, 20, 0, 0, 0)
  );
  assert.equal(evalDay2.dayCount, 2);
  assert.equal(evalDay2.displayText, 'Advance Done: 19 Dec 2026 | Day-2');

  const msToMidnight = getMsUntilNextDhakaMidnight(dhakaTimeMs(2026, 12, 19, 23, 59, 0));
  assert.ok(msToMidnight >= 60_000 && msToMidnight <= 62_000, `Expected ~60s, got ${msToMidnight}`);
});

test('3 & 4. Day-1..4 normal, Day-5..9 danger red warning, Day-10+ overdue urgent', () => {
  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);
  for (const [day, expectedDayNum, expectedSeverity, expectedDanger, expectedOverdue] of [
    [19, 1, 'normal', false, false],
    [22, 4, 'normal', false, false],
    [23, 5, 'danger', true, false],
    [27, 9, 'danger', true, false],
    [28, 10, 'overdue', true, true],
    [30, 12, 'overdue', true, true],
  ]) {
    const ev = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, dhakaTimeMs(2026, 12, day, 12, 0, 0));
    assert.equal(ev.dayCount, expectedDayNum);
    assert.equal(ev.severity, expectedSeverity);
    assert.equal(ev.isDanger, expectedDanger);
    assert.equal(ev.isOverdue, expectedOverdue);
  }
});

test('5. Advance Done -> Payment Approval Ready -> intermediate statuses continue until final Done', () => {
  const start = { seconds: Math.floor(dhakaTimeMs(2026, 12, 19, 11, 0, 0) / 1000), nanoseconds: 0 };
  const day10 = dhakaTimeMs(2026, 12, 28, 14, 0, 0);

  for (const status of [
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
  ]) {
    const ev = evaluateAdvanceSettlement({ status, advanceDoneAt: start }, day10);
    assert.equal(ev.isEligible, true, `Status "${status}" must remain eligible`);
    assert.equal(isFinalDoneStatus(status), false);
    assert.equal(evaluateReminderDue(undefined, ev, day10, 'tab-1').shouldNotify, true);
  }

  for (const doneVariant of ['Done', '  done  ', 'DONE']) {
    const evDone = evaluateAdvanceSettlement({ status: doneVariant, advanceDoneAt: start }, day10);
    assert.equal(isFinalDoneStatus(doneVariant), true);
    assert.equal(evDone.isEligible, false);
    assert.equal(evaluateReminderDue(undefined, evDone, day10, 'tab-1').shouldNotify, false);
  }
});

test('6. Never-advanced and legacy tasks without advanceDoneAt remain safe (no fabricated date)', () => {
  const now = dhakaTimeMs(2026, 12, 28, 12, 0, 0);
  for (const status of ['Draft Ready', 'Pending', 'Approval in Audit', 'Cancelled', 'No Need', 'Done']) {
    const ev = evaluateAdvanceSettlement({ status, advanceDoneAt: undefined }, now);
    assert.equal(ev.isEligible, false);
  }
  const legacy = evaluateAdvanceSettlement(
    { status: 'Advance Done', advanceDoneAt: undefined, createdAt: dhakaTimeMs(2026, 11, 1), expectedDate: '10 Nov 2026' },
    now
  );
  assert.equal(legacy.isLegacyMissingDate, true);
  assert.equal(legacy.dayCount, null);
  assert.equal(evaluateReminderDue(undefined, legacy, now, 'tab-1').shouldNotify, false);
  assert.equal(isAdvanceDoneStatus('  advance   done '), true);
  assert.equal(isAdvanceSettlementEligibleStatus('payment approval ready'), true);
  assert.equal(isAdvanceSettlementEligibleTask({ status: 'Approval in Accounts', advanceDoneAt: now }), true);
});

test('7. Timestamp parsing, Firestore rules immutability & db.ts Done status snapshot reporting', () => {
  const ms = dhakaTimeMs(2026, 12, 19, 10, 0, 0);
  assert.equal(parseAdvanceDoneTimestampMillis({ toMillis: () => ms }), ms);
  assert.equal(parseAdvanceDoneTimestampMillis({ seconds: Math.floor(ms / 1000), nanoseconds: 0 }), ms);
  assert.equal(parseAdvanceDoneTimestampMillis({ _seconds: Math.floor(ms / 1000), _nanoseconds: 0 }), ms);
  assert.equal(parseAdvanceDoneTimestampMillis(new Date(ms)), ms);
  assert.equal(parseAdvanceDoneTimestampMillis(ms), ms);
  assert.equal(parseAdvanceDoneTimestampMillis(new Date(ms).toISOString()), ms);

  const dbCode = fs.readFileSync('src/firebase/db.ts', 'utf8');
  assert.match(dbCode, /advanceDoneAt:\s*_ignoredAdvanceDoneAt/);
  assert.match(dbCode, /hasExistingAdvanceDoneAt/);
  assert.match(dbCode, /runTransaction/);
  assert.match(dbCode, /isAdvanceSettlementEligibleTask\(mapped\)/);
  assert.match(dbCode, /isFinalDoneStatus\(mapped\.status\)/);
  assert.match(dbCode, /doneTaskIds/);

  const rulesCode = fs.readFileSync('firestore.rules', 'utf8');
  assert.match(rulesCode, /'advanceDoneAt' in data.*is timestamp/);
  assert.match(rulesCode, /incoming\(\)\.advanceDoneAt == existing\(\)\.advanceDoneAt/);
});

test('Issue 1 (Tests 1-4): Dec-2026 history never appears in Jan-2027, pruned on rollover, while unfinished Dec task continues in Jan', () => {
  const storage = createMemoryStorage();
  const uid = 'user-month-rollover';
  const start = dhakaTimeMs(2026, 12, 19, 10, 0, 0);
  const decEndMs = dhakaTimeMs(2026, 12, 31, 23, 59, 59);
  const janStartMs = dhakaTimeMs(2027, 1, 1, 0, 0, 0);
  const janReminderMs = dhakaTimeMs(2027, 1, 1, 0, 5, 0);

  // Save a valid Dec-2026 notification + simulate a corrupted mis-bucketed Dec entry sitting inside "2027-01"
  const decItem = makeHistoryItem({ taskId: 'dec-task-1', dayCount: 13, kind: 'overdue', triggeredAtMs: decEndMs });
  storage.setItem(
    getNotificationHistoryStorageKey(uid),
    JSON.stringify({
      '2026-12': [decItem],
      '2027-01': [
        { ...decItem, alertId: 'corrupted_leak_id', generatedMonthKey: '2027-01' }, // triggeredAtMs is STILL Dec 2026!
      ],
    })
  );

  // Also record Dec dispatch state for the unfinished task
  const decEval = evaluateAdvanceSettlement({ status: 'Approval in Audit', advanceDoneAt: start }, decEndMs);
  assert.equal(decEval.dayCount, 13);
  tryClaimReminderDispatch({ uid, taskId: 'dec-task-1', evaluation: decEval, nowMs: decEndMs, tabId: 'tab-1', storage });

  // Rollover into Jan 2027: loader rejects corrupted mis-bucketed Dec entry AND prune removes 2026-12 from storage
  assert.equal(loadNotificationsForDhakaMonth(uid, '2027-01', storage).length, 0);
  const memoryHistory = { '2026-12': [decItem] };
  const pruned = pruneNotificationHistoryToActiveMonth(uid, '2027-01', storage, memoryHistory);
  assert.deepEqual(pruned, {});
  assert.deepEqual(memoryHistory, {});
  assert.equal(storage.getItem(getNotificationHistoryStorageKey(uid)), null);
  assert.deepEqual(loadAllNotificationHistory(uid, storage), {});
  assert.equal(filterNotificationsForDhakaMonth([decItem], '2027-01').length, 0);

  // Unfinished December task continues Day-N seamlessly into January (Day-14 from original 19 Dec 2026!)
  const janEval = evaluateAdvanceSettlement({ status: 'Approval in Audit', advanceDoneAt: start }, janStartMs);
  assert.equal(janEval.isEligible, true);
  assert.equal(janEval.dayCount, 14);
  assert.equal(janEval.displayText, 'Advance Done: 19 Dec 2026 | Day-14');

  // January reminder fires normally and appears in Jan-2027 history
  const janClaim = tryClaimReminderDispatch({ uid, taskId: 'dec-task-1', evaluation: janEval, nowMs: janReminderMs, tabId: 'tab-1', storage });
  assert.equal(janClaim?.kind, 'overdue');

  const janItem = makeHistoryItem({ taskId: 'dec-task-1', dayCount: 14, kind: 'overdue', triggeredAtMs: janReminderMs, cycleKey: janClaim.cycleKey });
  saveNotificationsToHistory(uid, [janItem, decItem], storage, memoryHistory, '2027-01');

  const janList = loadNotificationsForDhakaMonth(uid, '2027-01', storage);
  assert.equal(janList.length, 1);
  assert.equal(janList[0].dayCount, 14);
  assert.equal(janList[0].generatedMonthKey, '2027-01');
  // Dec-2026 was strictly rejected and never re-inserted
  assert.equal(loadAllNotificationHistory(uid, storage)['2026-12'], undefined);
});

test('Issue 2 (Tests 5-10): Done task permanently purges history & dispatch state across reload, rollover, tasks, and users', () => {
  const storage = createMemoryStorage();
  const uidA = 'user-a';
  const uidB = 'user-b';
  const decMs = dhakaTimeMs(2026, 12, 23, 10, 0, 0);
  const janMs = dhakaTimeMs(2027, 1, 2, 10, 0, 0);
  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);

  const evDec = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, decMs);
  // Seed User A with Task 1 (will become Done) and Task 2 (stays open), across both Dec & Jan
  tryClaimReminderDispatch({ uid: uidA, taskId: 'task-done', evaluation: evDec, nowMs: decMs, tabId: 'tab-1', storage });
  tryClaimReminderDispatch({ uid: uidA, taskId: 'task-open', evaluation: evDec, nowMs: decMs, tabId: 'tab-1', storage });

  const memHistoryA = {};
  const memDispatchA = { ...loadDispatchMap(uidA, storage) };
  saveNotificationsToHistory(
    uidA,
    [
      makeHistoryItem({ taskId: 'task-done', taskNumber: 1, dayCount: 5, triggeredAtMs: decMs }),
      makeHistoryItem({ taskId: 'task-done', taskNumber: 1, dayCount: 15, kind: 'overdue', triggeredAtMs: janMs }),
      makeHistoryItem({ taskId: 'task-open', taskNumber: 2, dayCount: 5, triggeredAtMs: decMs }),
      makeHistoryItem({ taskId: 'task-open', taskNumber: 2, dayCount: 15, kind: 'overdue', triggeredAtMs: janMs }),
    ],
    storage,
    memHistoryA
  );

  // Seed User B with the SAME taskId ('task-done') to verify strict per-user isolation
  tryClaimReminderDispatch({ uid: uidB, taskId: 'task-done', evaluation: evDec, nowMs: decMs, tabId: 'tab-1', storage });
  saveNotificationsToHistory(
    uidB,
    [makeHistoryItem({ taskId: 'task-done', taskNumber: 9, dayCount: 15, kind: 'overdue', triggeredAtMs: janMs })],
    storage
  );

  // Complete 'task-done' for User A
  const res = removeNotificationsForTasks({
    uid: uidA,
    taskIds: ['task-done'],
    storage,
    memoryDispatchFallback: memDispatchA,
    memoryHistoryFallback: memHistoryA,
  });

  assert.equal(res.removedHistoryCount, 2);
  assert.equal(res.removedDispatchCount, 1);
  assert.deepEqual(res.removedTaskIds, ['task-done']);

  // Reload simulation: 'task-done' is completely absent from ALL months and dispatch state
  const reloadedA = loadAllNotificationHistory(uidA, storage);
  assert.equal(reloadedA['2026-12'].some((n) => n.taskId === 'task-done'), false);
  assert.equal(reloadedA['2027-01'].some((n) => n.taskId === 'task-done'), false);
  assert.equal(loadDispatchMap(uidA, storage)['task-done'], undefined);
  assert.equal(memDispatchA['task-done'], undefined);
  assert.equal(collectTrackedLocalTaskIds(reloadedA, loadDispatchMap(uidA, storage)).includes('task-done'), false);

  // Month rollover simulation: pruning to Jan-2027 keeps only 'task-open', never resurrects 'task-done'
  const afterRolloverA = pruneNotificationHistoryToActiveMonth(uidA, '2027-01', storage, memHistoryA);
  assert.equal(afterRolloverA['2027-01'].length, 1);
  assert.equal(afterRolloverA['2027-01'][0].taskId, 'task-open');
  assert.equal(loadDispatchMap(uidA, storage)['task-open'] !== undefined, true);

  // User B's data for the exact same taskId is 100% untouched!
  assert.equal(loadNotificationsForDhakaMonth(uidB, '2027-01', storage).length, 1);
  assert.equal(loadDispatchMap(uidB, storage)['task-done'] !== undefined, true);

  // Cross-tab cleanup message & StorageEvent handling exist in AdvanceSettlementContext
  const ctxCode = fs.readFileSync('src/context/AdvanceSettlementContext.tsx', 'utf8');
  assert.match(ctxCode, /type: 'tasks_cleaned_up'/);
  assert.match(ctxCode, /msg\.type === 'tasks_cleaned_up'/);
  assert.match(ctxCode, /pruneNotificationHistoryToActiveMonth/);
  assert.match(ctxCode, /dismissSystemNotification\(taskId\)/);
});

test('Individual dismissal & Dismiss All persist across reload without permanently stopping future reminders', () => {
  const storage = createMemoryStorage();
  const uid = 'user-dismiss-test';
  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);

  const d2 = dhakaTimeMs(2026, 12, 20, 10, 0, 0);
  const evD2 = evaluateAdvanceSettlement({ status: 'Waiting for CFO Sign', advanceDoneAt: start }, d2);
  const claimD2 = tryClaimReminderDispatch({ uid, taskId: 't-daily', evaluation: evD2, nowMs: d2, tabId: 'tab-1', storage });
  assert.equal(claimD2?.kind, 'daily');

  const d2Item = makeHistoryItem({ taskId: 't-daily', dayCount: 2, kind: 'daily', triggeredAtMs: d2, cycleKey: claimD2.cycleKey });
  saveNotificationsToHistory(uid, [d2Item], storage);

  markNotificationDismissed({
    uid,
    alertId: d2Item.alertId,
    taskId: 't-daily',
    monthKey: '2026-12',
    cycleKey: claimD2.cycleKey,
    dismissedAtMs: d2 + 5_000,
    storage,
  });

  assert.equal(loadNotificationsForDhakaMonth(uid, '2026-12', storage, { excludeDismissed: true }).length, 0);
  assert.equal(
    tryClaimReminderDispatch({ uid, taskId: 't-daily', evaluation: evD2, nowMs: d2 + 60_000, tabId: 'tab-2', storage }),
    null
  );

  // Next day fires normally
  const d3 = dhakaTimeMs(2026, 12, 21, 9, 0, 0);
  const evD3 = evaluateAdvanceSettlement({ status: 'Waiting for CFO Sign', advanceDoneAt: start }, d3);
  assert.equal(
    tryClaimReminderDispatch({ uid, taskId: 't-daily', evaluation: evD3, nowMs: d3, tabId: 'tab-1', storage })?.kind,
    'daily'
  );

  // Urgent Day-5 Dismiss All + 30-min continuation
  const d5 = dhakaTimeMs(2026, 12, 23, 10, 0, 0);
  const evD5 = evaluateAdvanceSettlement({ status: 'Approval in Accounts', advanceDoneAt: start }, d5);
  const c1 = tryClaimReminderDispatch({ uid, taskId: 'u-1', evaluation: evD5, nowMs: d5, tabId: 'tab-1', storage });
  const c2 = tryClaimReminderDispatch({ uid, taskId: 'u-2', evaluation: evD5, nowMs: d5, tabId: 'tab-1', storage });
  saveNotificationsToHistory(
    uid,
    [
      makeHistoryItem({ taskId: 'u-1', dayCount: 5, kind: 'urgent', triggeredAtMs: d5, cycleKey: c1.cycleKey }),
      makeHistoryItem({ taskId: 'u-2', dayCount: 5, kind: 'urgent', triggeredAtMs: d5, cycleKey: c2.cycleKey }),
    ],
    storage
  );

  const dismissAllRes = markAllNotificationsDismissedForMonth({ uid, monthKey: '2026-12', dismissedAtMs: d5 + 10_000, storage });
  assert.equal(dismissAllRes.dismissedAlertIds.length, 2);
  assert.equal(loadNotificationsForDhakaMonth(uid, '2026-12', storage, { excludeDismissed: true }).length, 0);
  assert.equal(
    tryClaimReminderDispatch({ uid, taskId: 'u-1', evaluation: evD5, nowMs: d5 + ADVANCE_URGENT_REPEAT_INTERVAL_MS, tabId: 'tab-2', storage })?.kind,
    'urgent'
  );
});

test('Test 11. Android WebView native notifications cancel properly when a task becomes Done & older APKs degrade safely', () => {
  const originalWindow = globalThis.window;
  try {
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

    // Older Android WebView without AndroidNotificationBridge
    globalThis.window = { AndroidDownloadBridge: {}, Notification: { permission: 'granted' } };
    assert.equal(getActiveNotificationPlatform(), 'in_app_only');
    assert.equal(getSystemNotificationPermission(), 'unsupported');
    assert.equal(dismissSystemNotification('t1'), false);
    assert.equal(dismissAllSystemNotifications(), false);

    // Updated Android WebView with full show + dismiss bridge
    const cancelledIds = [];
    let cancelledAll = false;
    globalThis.window = {
      AndroidDownloadBridge: {},
      AndroidNotificationBridge: {
        isSupported: () => true,
        getPermissionStatus: () => 'granted',
        showNotification: () => true,
        dismissNotification: (id) => {
          cancelledIds.push(id);
          return true;
        },
        dismissAllNotifications: () => {
          cancelledAll = true;
          return true;
        },
      },
    };
    assert.equal(dismissSystemNotification('task-done-android'), true);
    assert.deepEqual(cancelledIds, ['task-done-android']);
    assert.equal(dismissAllSystemNotifications(), true);
    assert.equal(cancelledAll, true);
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});

test('Test 12. Existing notification timing, multi-tab dedup, Electron Desktop isolation & per-user storage isolation', () => {
  const storage = createMemoryStorage();
  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);

  // Day-1 dedup across tabs
  const d1 = dhakaTimeMs(2026, 12, 19, 10, 0, 0);
  const evD1 = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, d1);
  assert.equal(tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evD1, nowMs: d1, tabId: 'tab-1', storage })?.kind, 'daily');
  assert.equal(tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evD1, nowMs: d1 + 2_000, tabId: 'tab-2', storage }), null);

  // Day-5 30-min urgent repeat
  const d5 = dhakaTimeMs(2026, 12, 23, 10, 0, 0);
  const evD5 = evaluateAdvanceSettlement({ status: 'Advance Done', advanceDoneAt: start }, d5);
  assert.equal(tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evD5, nowMs: d5, tabId: 'tab-1', storage })?.kind, 'urgent');
  assert.equal(tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evD5, nowMs: d5 + ADVANCE_URGENT_REPEAT_INTERVAL_MS - 60_000, tabId: 'tab-1', storage }), null);
  assert.equal(tryClaimReminderDispatch({ uid: 'user-a', taskId: 'task-1', evaluation: evD5, nowMs: d5 + ADVANCE_URGENT_REPEAT_INTERVAL_MS, tabId: 'tab-2', storage })?.kind, 'urgent');

  // Per-user keys isolated
  assert.notEqual(getNotificationStateStorageKey('user-a'), getNotificationStateStorageKey('user-b'));
  assert.notEqual(getNotificationHistoryStorageKey('user-a'), getNotificationHistoryStorageKey('user-b'));
  assert.notEqual(getNotificationBroadcastChannelName('user-a'), getNotificationBroadcastChannelName('user-b'));

  // Electron Desktop stays completely disabled
  const ctxCode = fs.readFileSync('src/context/AdvanceSettlementContext.tsx', 'utf8');
  assert.match(ctxCode, /const isEnabled = !isDesktopApp\(\);/);
  assert.match(ctxCode, /const activeUid = isEnabled \? currentUser\?\.uid \|\| null : null;/);
});

test('Manual Clear History (Tests 1-10): clears only target month, keeps other months/users/dispatch records intact, continues future reminders, syncs cross-tab, cancels Android native', () => {
  const storage = createMemoryStorage();
  const uidA = 'user-clear-a';
  const uidB = 'user-clear-b';
  const start = dhakaTimeMs(2026, 12, 19, 9, 0, 0);

  const decMs = dhakaTimeMs(2026, 12, 23, 10, 0, 0);
  const janMs = dhakaTimeMs(2027, 1, 5, 10, 0, 0);
  const febMs = dhakaTimeMs(2027, 2, 2, 10, 0, 0);

  // Seed active dispatch record in Jan-2027 (Day-18 overdue)
  const evJan = evaluateAdvanceSettlement({ status: 'Approval in Audit', advanceDoneAt: start }, janMs);
  assert.equal(evJan.isOverdue, true);
  const janClaim = tryClaimReminderDispatch({
    uid: uidA,
    taskId: 'open-task-1',
    evaluation: evJan,
    nowMs: janMs,
    tabId: 'tab-1',
    storage,
  });
  assert.equal(janClaim?.kind, 'overdue');

  // Seed Dec-2026, Jan-2027 (1 active + 1 already dismissed), and Feb-2027 history for User A
  const decItem = makeHistoryItem({ taskId: 'open-task-1', dayCount: 5, kind: 'urgent', triggeredAtMs: decMs });
  const janActive = makeHistoryItem({ taskId: 'open-task-1', dayCount: 18, kind: 'overdue', triggeredAtMs: janMs, cycleKey: janClaim.cycleKey });
  const janDismissed = {
    ...makeHistoryItem({ taskId: 'open-task-2', taskNumber: 2, dayCount: 18, kind: 'overdue', triggeredAtMs: janMs + 1_000 }),
    dismissed: true,
    dismissedAtMs: janMs + 2_000,
  };
  const febItem = makeHistoryItem({ taskId: 'open-task-1', dayCount: 46, kind: 'overdue', triggeredAtMs: febMs });

  const memHistoryA = {};
  saveNotificationsToHistory(uidA, [decItem, janActive, janDismissed, febItem], storage, memHistoryA);

  // Seed Jan-2027 history for User B
  saveNotificationsToHistory(
    uidB,
    [makeHistoryItem({ taskId: 'open-task-1', taskNumber: 5, dayCount: 18, kind: 'overdue', triggeredAtMs: janMs })],
    storage
  );

  // Clear ONLY Jan-2027 history for User A
  const result = clearNotificationHistoryForMonth({
    uid: uidA,
    monthKey: '2027-01',
    storage,
    memoryHistoryFallback: memHistoryA,
  });

  // 1. All Jan-2027 entries (active + dismissed) are permanently removed
  assert.equal(result.clearedCount, 2);
  assert.deepEqual(new Set(result.clearedTaskIds), new Set(['open-task-1', 'open-task-2']));
  assert.equal(loadNotificationsForDhakaMonth(uidA, '2027-01', storage).length, 0);
  assert.equal(memHistoryA['2027-01'], undefined);

  // 2. Dec-2026 and Feb-2027 remain completely unchanged
  assert.equal(loadNotificationsForDhakaMonth(uidA, '2026-12', storage).length, 1);
  assert.equal(loadNotificationsForDhakaMonth(uidA, '2027-02', storage).length, 1);

  // 4. Dispatch record for unfinished task remains completely intact after manual Clear History
  const dispatchAfterClear = loadDispatchMap(uidA, storage);
  assert.ok(dispatchAfterClear['open-task-1'], 'Dispatch record must remain intact after Clear History');
  assert.equal(dispatchAfterClear['open-task-1'].lastUrgentSentAtMs, janMs);

  // 5. Reload simulation: cleared Jan-2027 history does not reappear
  assert.equal(loadAllNotificationHistory(uidA, storage)['2027-01'], undefined);

  // 3. Immediately (5 min later) does not spam duplicate; 30 min later next scheduled urgent reminder fires & records normally
  assert.equal(
    tryClaimReminderDispatch({
      uid: uidA,
      taskId: 'open-task-1',
      evaluation: evJan,
      nowMs: janMs + 5 * 60 * 1000,
      tabId: 'tab-2',
      storage,
    }),
    null
  );
  const nextClaim = tryClaimReminderDispatch({
    uid: uidA,
    taskId: 'open-task-1',
    evaluation: evJan,
    nowMs: janMs + ADVANCE_URGENT_REPEAT_INTERVAL_MS,
    tabId: 'tab-2',
    storage,
  });
  assert.equal(nextClaim?.kind, 'overdue');
  saveNotificationsToHistory(
    uidA,
    [makeHistoryItem({ taskId: 'open-task-1', dayCount: 18, kind: 'overdue', triggeredAtMs: janMs + ADVANCE_URGENT_REPEAT_INTERVAL_MS, cycleKey: nextClaim.cycleKey })],
    storage,
    memHistoryA
  );
  assert.equal(loadNotificationsForDhakaMonth(uidA, '2027-01', storage).length, 1);

  // 7. User B's Jan-2027 history is completely unaffected
  assert.equal(loadNotificationsForDhakaMonth(uidB, '2027-01', storage).length, 1);

  // 6, 8, 9, 10. Verify cross-tab history_cleared sync, confirmation copy, Android cancel calls, Done cleanup & Electron isolation
  const ctxCode = fs.readFileSync('src/context/AdvanceSettlementContext.tsx', 'utf8');
  assert.match(ctxCode, /type: 'history_cleared'/);
  assert.match(ctxCode, /msg\.type === 'history_cleared'/);
  assert.match(ctxCode, /dismissAllSystemNotifications\(\)/);
  assert.match(ctxCode, /type: 'tasks_cleaned_up'/);
  assert.match(ctxCode, /const isEnabled = !isDesktopApp\(\);/);

  const uiCode = fs.readFileSync('src/components/AdvanceSettlementAlerts.tsx', 'utf8');
  assert.match(uiCode, /Clear Notification History\?/);
  assert.match(uiCode, /Are you sure you want to clear all Advance Settlement Tracker notification history for \{currentMonthLabel\}\? This action cannot be undone\./);
  assert.match(uiCode, /disabled=\{isClearingHistory\}/);
});
