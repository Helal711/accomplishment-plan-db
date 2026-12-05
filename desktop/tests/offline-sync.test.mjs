import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// Compiled CommonJS modules generated into desktop/dist-test before running node --test
const { DesktopLocalStore } = require('../dist-test/desktop/src/db/localStore.js');
const { LocalPayloadCrypto } = require('../dist-test/desktop/src/security/localCrypto.js');
const { DesktopSyncEngine } = require('../dist-test/src/sync/syncEngine.js');
const { computeBackoffMs } = require('../dist-test/src/sync/conflictDetector.js');

function createTempDir(prefix = 'apdb-desktop-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`dpapi-mock:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const str = buf.toString('utf8');
      if (!str.startsWith('dpapi-mock:')) throw new Error('Bad mock DPAPI blob');
      return str.slice('dpapi-mock:'.length);
    },
  };
}

/**
 * In-memory simulated Cloud Firestore transport that faithfully models:
 * - Server-side Tasks collection, Month_Counters, and Master collections
 * - Online/offline network state & real connectivity probes
 * - Idempotent creates by deterministic taskId
 * - Concurrent Web App edits (WITHOUT setting syncRevision, matching real Web App)
 * - Transient failures and crash-after-server-write scenarios
 */
class SimulatedCloudFirestore {
  constructor() {
    this.online = true;
    this.authUid = null;
    this.tasks = new Map();
    this.counters = new Map();
    this.masters = {
      Account_List: new Map(),
      Status_List: new Map(),
      Category_List: new Map(),
    };
    this.createCalls = 0;
    this.updateCalls = 0;
    this.failNextWrite = false;
    this.clockMs = 1_750_000_000_000;
  }

  now() {
    this.clockMs += 1000;
    return this.clockMs;
  }

  // Simulates a Web App user editing a task directly on Firestore (no syncRevision field!)
  simulateWebEdit(taskId, patch) {
    const existing = this.tasks.get(taskId);
    if (!existing) throw new Error(`Task ${taskId} not found in cloud`);
    const updatedAtMs = this.now();
    const updated = {
      ...existing,
      ...patch,
      updatedAtMs,
    };
    this.tasks.set(taskId, updated);
    return updated;
  }

  simulateWebDelete(taskId) {
    this.tasks.delete(taskId);
  }

  createTransport() {
    return {
      isAuthenticatedFor: (uid) => this.authUid === uid,
      probeConnectivity: async () => this.online,
      fetchServerTask: async (taskId) => {
        if (!this.online) throw new Error('offline: unavailable');
        const doc = this.tasks.get(taskId);
        if (!doc) {
          return {
            exists: false,
            id: taskId,
            serverRevision: 0,
            serverUpdatedAtMs: 0,
            rawData: null,
          };
        }
        return {
          exists: true,
          id: taskId,
          serverRevision: typeof doc.syncRevision === 'number' ? doc.syncRevision : 1,
          serverUpdatedAtMs: doc.updatedAtMs || 0,
          rawData: { ...doc },
        };
      },
      createTask: async (taskId, payload, clientOpId) => {
        if (!this.online) throw new Error('offline: unavailable');
        if (this.failNextWrite) {
          this.failNextWrite = false;
          throw new Error('Simulated Firestore write timeout');
        }
        this.createCalls += 1;

        // Idempotent check matching createTaskWithDeterministicId
        const existing = this.tasks.get(taskId);
        if (existing) {
          return {
            id: taskId,
            taskNumber: existing.taskNumber,
            serverRevision: existing.syncRevision || 1,
            serverUpdatedAtMs: existing.updatedAtMs,
            serverPayload: { ...existing },
          };
        }

        const key = `${this.authUid}_${payload.monthYear}`;
        const nextNum = (this.counters.get(key) || 0) + 1;
        this.counters.set(key, nextNum);

        const nowMs = this.now();
        const stored = {
          ...payload,
          id: taskId,
          ownerUid: this.authUid,
          taskNumber: nextNum,
          syncRevision: 1,
          lastClientOpId: clientOpId,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        };
        this.tasks.set(taskId, stored);

        return {
          id: taskId,
          taskNumber: nextNum,
          serverRevision: 1,
          serverUpdatedAtMs: nowMs,
          serverPayload: { ...stored },
        };
      },
      updateTask: async (taskId, payload, nextRevision, clientOpId) => {
        if (!this.online) throw new Error('offline: unavailable');
        if (this.failNextWrite) {
          this.failNextWrite = false;
          throw new Error('Simulated transient Firestore error');
        }
        this.updateCalls += 1;
        const existing = this.tasks.get(taskId);
        if (!existing) throw new Error('Document not found on server');

        const nowMs = this.now();
        const stored = {
          ...existing,
          ...payload,
          id: taskId,
          ownerUid: existing.ownerUid,
          taskNumber: existing.taskNumber,
          syncRevision: nextRevision,
          lastClientOpId: clientOpId,
          updatedAtMs: nowMs,
        };
        this.tasks.set(taskId, stored);

        return {
          serverRevision: nextRevision,
          serverUpdatedAtMs: nowMs,
          serverPayload: { ...stored },
        };
      },
      deleteTask: async (taskId) => {
        if (!this.online) throw new Error('offline: unavailable');
        this.tasks.delete(taskId);
      },
      createMaster: async (col, docId, payload) => {
        if (!this.online) throw new Error('offline: unavailable');
        this.masters[col].set(docId, { ...payload, id: docId, ownerUid: this.authUid });
      },
      updateMaster: async (col, docId, payload) => {
        if (!this.online) throw new Error('offline: unavailable');
        const prev = this.masters[col].get(docId) || {};
        this.masters[col].set(docId, { ...prev, ...payload, id: docId });
      },
      deleteMaster: async (col, docId) => {
        if (!this.online) throw new Error('offline: unavailable');
        this.masters[col].delete(docId);
      },
    };
  }
}

function createStorePort(store) {
  return {
    getSummary: async (uid) => store.getSyncStatusSummary(uid),
    claimNextOp: async (uid, leaseToken, leaseTtlMs, ignoreBackoff) =>
      store.claimNextQueueOp(uid, leaseToken, leaseTtlMs, ignoreBackoff),
    markOpSynced: async (uid, opId, leaseToken, ack) => {
      store.markQueueOpSynced(uid, opId, leaseToken, ack);
      return { ok: true };
    },
    markOpFailed: async (uid, opId, leaseToken, msg, backoffMs) => {
      store.markQueueOpFailed(uid, opId, leaseToken, msg, backoffMs);
      return { ok: true };
    },
    recordConflict: async (uid, conflict) => store.recordConflict(uid, conflict),
    listOpenConflicts: async (uid) => store.listOpenConflicts(uid),
    resolveConflict: async (uid, conflictId, strategy) =>
      store.resolveConflict(uid, conflictId, strategy),
  };
}

test('Encryption at rest: sensitive payloads are AES-256-GCM encrypted in raw SQLite file & refuses unencrypted production init', () => {
  const dir = createTempDir();
  try {
    // 1. Refuse plaintext storage when OS safeStorage is unavailable and test fallback is NOT enabled
    assert.throws(
      () =>
        LocalPayloadCrypto.initialize({
          userDataDir: dir,
          safeStorage: {
            isEncryptionAvailable: () => false,
            encryptString: () => Buffer.alloc(0),
            decryptString: () => '',
          },
          allowTestFallback: false,
        }),
      /unavailable/i
    );

    // 2. Store task using DPAPI-wrapped DEK and inspect raw SQLite bytes on disk
    const store = new DesktopLocalStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });
    assert.equal(store.encryptionBackend, 'electron_safe_storage_dpapi');

    const secretDesc = 'CONFIDENTIAL_BOILER_PURCHASE_998877';
    const secretSupplier = 'SECRET_VENDOR_XYZ_TRADERS';
    store.createTaskLocal('user-enc', {
      description: secretDesc,
      supplierName: secretSupplier,
      amount: '450,000',
      monthYear: 'Nov-2026',
      status: 'Draft Ready',
    });
    store.close();

    const rawDbBytes = fs.readFileSync(path.join(dir, 'accomplishment-plan-db.sqlite'));
    const rawText = rawDbBytes.toString('utf8');
    assert.equal(rawText.includes(secretDesc), false, 'Plaintext description must NOT exist in SQLite file');
    assert.equal(rawText.includes(secretSupplier), false, 'Plaintext supplier must NOT exist in SQLite file');
    assert.ok(fs.existsSync(path.join(dir, 'vault.key')), 'Wrapped vault key file must exist');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenarios 1-10: Online sync -> Offline read/create/edit -> Accurate offline status -> Reconnect auto-sync with server ack', async () => {
  const dir = createTempDir();
  const cloud = new SimulatedCloudFirestore();
  const uid = 'user-alpha';
  cloud.authUid = uid;

  try {
    const store = new DesktopLocalStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });
    const engine = new DesktopSyncEngine({
      store: createStorePort(store),
      transport: cloud.createTransport(),
    });

    // Online login & initial Firestore snapshot sync into SQLite
    store.recordOnlineLogin({ uid, email: 'alpha@company.com', displayName: 'Alpha', photoURL: null });
    const seedTime = cloud.now();
    const seedTask = {
      id: 'task_seed_1',
      ownerUid: uid,
      taskNumber: 1,
      description: 'Initial Cloud Task',
      amount: '15,000',
      status: 'Pending',
      monthYear: 'Nov-2026',
      syncRevision: 1,
      updatedAtMs: seedTime,
    };
    cloud.tasks.set(seedTask.id, seedTask);
    cloud.counters.set(`${uid}_Nov-2026`, 1);

    store.upsertRemoteTasksSnapshot(uid, 'Nov-2026', [
      {
        id: seedTask.id,
        taskNumber: 1,
        status: 'Pending',
        serverRevision: 1,
        serverUpdatedAtMs: seedTime,
        payload: seedTask,
      },
    ]);

    engine.setActiveUser(uid);
    let snap = await engine.syncNow();
    assert.equal(snap.statusLabel, 'Online - Synced');
    assert.equal(snap.pendingCount, 0);

    // Disconnect internet -> offline reads work from SQLite
    cloud.online = false;
    const offlineTasks = store.listTasks(uid, 'Nov-2026');
    assert.equal(offlineTasks.length, 1);
    assert.equal(offlineTasks[0].payload.description, 'Initial Cloud Task');

    // Create task offline + Edit existing task offline
    const created = store.createTaskLocal(uid, {
      description: 'Offline Created Task',
      amount: '22,000',
      status: 'Draft Ready',
      monthYear: 'Nov-2026',
    });
    store.updateTaskLocal(uid, seedTask.id, {
      description: 'Edited While Offline',
      status: 'In Progress',
    });

    snap = await engine.syncNow();
    assert.equal(snap.statusLabel, 'Offline', 'Must NEVER show Synced while offline');
    assert.equal(snap.pendingCount, 2, 'Pending count must track both offline mutations');

    // Reconnect -> Sync Engine probes real connectivity and pushes both ops FIFO with server ack
    cloud.online = true;
    snap = await engine.syncNow();
    assert.equal(snap.statusLabel, 'Online - Synced');
    assert.equal(snap.pendingCount, 0);
    assert.equal(snap.failedCount, 0);
    assert.equal(cloud.tasks.size, 2);
    assert.equal(cloud.tasks.get(created.task.id).description, 'Offline Created Task');
    assert.equal(cloud.tasks.get(seedTask.id).description, 'Edited While Offline');
    assert.equal(cloud.tasks.get(seedTask.id).status, 'In Progress');

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenarios 11-12: App crash/restart persistence, stale lease recovery, and idempotent deduplication (zero duplicates)', async () => {
  const dir = createTempDir();
  const cloud = new SimulatedCloudFirestore();
  const uid = 'user-crash';
  cloud.authUid = uid;

  try {
    // Session 1: Create task offline, claim lease as if mid-sync, commit on cloud, then "crash" BEFORE SQLite ack!
    const store1 = new DesktopLocalStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });
    store1.recordOnlineLogin({ uid, email: 'crash@company.com', displayName: null, photoURL: null });
    const created = store1.createTaskLocal(uid, {
      description: 'Crash Recovery Task',
      amount: '9,500',
      status: 'Draft Ready',
      monthYear: 'Nov-2026',
    });

    const claimed = store1.claimNextQueueOp(uid, 'lease-before-crash', 30_000, true);
    assert.ok(claimed, 'Operation should be claimed in processing state');
    assert.equal(claimed.status, 'processing');

    // Cloud write succeeds right before crash, but store1 NEVER calls markQueueOpSynced!
    await cloud.createTransport().createTask(claimed.entityId, claimed.payload, claimed.opId);
    assert.equal(cloud.tasks.size, 1);

    // Close DB simulating sudden process termination
    store1.close();

    // Session 2: App restarts -> DesktopLocalStore recovers stale `processing` leases automatically
    const store2 = new DesktopLocalStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });
    const queueAfterRestart = store2.listQueueItems(uid);
    assert.equal(queueAfterRestart.length, 1);
    assert.equal(queueAfterRestart[0].status, 'pending', 'Stale processing op must reset to pending on restart');

    const engine2 = new DesktopSyncEngine({
      store: createStorePort(store2),
      transport: cloud.createTransport(),
    });
    engine2.setActiveUser(uid);
    const snap = await engine2.syncNow();

    assert.equal(snap.statusLabel, 'Online - Synced');
    assert.equal(snap.pendingCount, 0);
    assert.equal(cloud.tasks.size, 1, 'Idempotent retry MUST NOT create duplicate task on server');
    assert.equal(store2.listTasks(uid, 'Nov-2026').length, 1);
    assert.equal(store2.listTasks(uid, 'Nov-2026')[0].syncStatus, 'synced');

    store2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenarios 13-14: Concurrent Web edit (no syncRevision) + Desktop offline edit triggers Conflict Needs Review and resolves safely via keep_local, keep_server, and keep_both', async () => {
  const dir = createTempDir();
  const cloud = new SimulatedCloudFirestore();
  const uid = 'user-conflict';
  cloud.authUid = uid;

  try {
    const store = new DesktopLocalStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });
    const engine = new DesktopSyncEngine({
      store: createStorePort(store),
      transport: cloud.createTransport(),
    });
    store.recordOnlineLogin({ uid, email: 'conflict@company.com', displayName: null, photoURL: null });

    const t0 = cloud.now();
    const baseTasks = ['t_keep_local', 't_keep_server', 't_keep_both', 't_delete_mod'].map(
      (id, idx) => ({
        id,
        ownerUid: uid,
        taskNumber: idx + 1,
        description: `Original Task ${idx + 1}`,
        amount: '10,000',
        status: 'Pending',
        monthYear: 'Nov-2026',
        updatedAtMs: t0,
      })
    );

    for (const t of baseTasks) {
      cloud.tasks.set(t.id, t);
    }
    cloud.counters.set(`${uid}_Nov-2026`, baseTasks.length);

    store.upsertRemoteTasksSnapshot(
      uid,
      'Nov-2026',
      baseTasks.map((t) => ({
        id: t.id,
        taskNumber: t.taskNumber,
        status: t.status,
        serverRevision: 1,
        serverUpdatedAtMs: t0,
        payload: t,
      }))
    );

    // Go offline on Desktop and edit all 4 tasks
    cloud.online = false;
    store.updateTaskLocal(uid, 't_keep_local', { description: 'Desktop Local Override', amount: '12,000' });
    store.updateTaskLocal(uid, 't_keep_server', { description: 'Desktop Discarded Edit', amount: '13,000' });
    store.updateTaskLocal(uid, 't_keep_both', { description: 'Desktop Preserved Copy', amount: '14,000' });
    store.updateTaskLocal(uid, 't_delete_mod', { description: 'Desktop Edit After Cloud Delete' });

    // Meanwhile, Web App modifies first 3 tasks (WITHOUT syncRevision!) and deletes the 4th
    cloud.simulateWebEdit('t_keep_local', { description: 'Web Concurrent Edit 1', amount: '19,000' });
    cloud.simulateWebEdit('t_keep_server', { description: 'Web Authoritative Edit 2', amount: '29,000' });
    cloud.simulateWebEdit('t_keep_both', { description: 'Web Concurrent Edit 3', amount: '39,000' });
    cloud.simulateWebDelete('t_delete_mod');

    // Reconnect and sync -> MUST detect all 4 conflicts and NEVER silently overwrite Web edits!
    cloud.online = true;
    engine.setActiveUser(uid);
    let snap = await engine.syncNow();

    assert.equal(snap.statusLabel, 'Conflict Needs Review');
    assert.equal(snap.conflictCount, 4);
    assert.equal(cloud.tasks.get('t_keep_local').description, 'Web Concurrent Edit 1');
    assert.equal(cloud.tasks.get('t_keep_server').description, 'Web Authoritative Edit 2');
    assert.equal(cloud.tasks.get('t_keep_both').description, 'Web Concurrent Edit 3');

    const byEntity = new Map(snap.openConflicts.map((c) => [c.entityId, c]));
    assert.equal(byEntity.get('t_keep_local').conflictType, 'edit_edit');
    assert.ok(byEntity.get('t_keep_local').changedFields.includes('description'));
    assert.equal(byEntity.get('t_delete_mod').conflictType, 'delete_modify');

    // 1. Resolve t_keep_local -> keep_local pushes local version to cloud
    await engine.resolveConflict(byEntity.get('t_keep_local').conflictId, 'keep_local');
    assert.equal(cloud.tasks.get('t_keep_local').description, 'Desktop Local Override');

    // 2. Resolve t_keep_server -> keep_server applies cloud version locally
    await engine.resolveConflict(byEntity.get('t_keep_server').conflictId, 'keep_server');
    assert.equal(store.getTaskById(uid, 't_keep_server').payload.description, 'Web Authoritative Edit 2');
    assert.equal(cloud.tasks.get('t_keep_server').description, 'Web Authoritative Edit 2');

    // 3. Resolve t_keep_both -> preserves server task AND creates a new Desktop Copy task on cloud!
    await engine.resolveConflict(byEntity.get('t_keep_both').conflictId, 'keep_both');
    assert.equal(cloud.tasks.get('t_keep_both').description, 'Web Concurrent Edit 3');
    const copyTasks = Array.from(cloud.tasks.values()).filter((t) =>
      String(t.description).includes('Desktop Preserved Copy (Desktop Copy)')
    );
    assert.equal(copyTasks.length, 1, 'Keep Both must create and sync separate Desktop Copy task');

    // 4. Resolve t_delete_mod -> keep_server removes local deleted task cleanly
    snap = await engine.resolveConflict(byEntity.get('t_delete_mod').conflictId, 'keep_server');
    assert.equal(store.getTaskById(uid, 't_delete_mod'), null);
    assert.equal(snap.conflictCount, 0);
    assert.equal(snap.statusLabel, 'Online - Synced');

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenario 15: Unknown/future Firestore fields are preserved verbatim through SQLite sync and local updates', async () => {
  const dir = createTempDir();
  const cloud = new SimulatedCloudFirestore();
  const uid = 'user-schema';
  cloud.authUid = uid;

  try {
    const store = new DesktopLocalStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });
    const engine = new DesktopSyncEngine({
      store: createStorePort(store),
      transport: cloud.createTransport(),
    });
    store.recordOnlineLogin({ uid, email: 'schema@company.com', displayName: null, photoURL: null });

    const t0 = cloud.now();
    const futureDoc = {
      id: 'task_future_1',
      ownerUid: uid,
      taskNumber: 1,
      description: 'Task with future fields',
      status: 'Pending',
      monthYear: 'Nov-2026',
      futureAuditCode: 'AUD-2027-99',
      customMetadata: { costCenter: 'CC-404', approvedBy: 'CFO' },
      updatedAtMs: t0,
    };
    cloud.tasks.set(futureDoc.id, futureDoc);

    store.upsertRemoteTasksSnapshot(uid, 'Nov-2026', [
      {
        id: futureDoc.id,
        taskNumber: 1,
        status: 'Pending',
        serverRevision: 1,
        serverUpdatedAtMs: t0,
        payload: futureDoc,
      },
    ]);

    // Edit status locally and sync back to cloud
    store.updateTaskLocal(uid, futureDoc.id, { status: 'In Progress' }, 'task_quick_status');
    engine.setActiveUser(uid);
    const snap = await engine.syncNow();

    assert.equal(snap.statusLabel, 'Online - Synced');
    const syncedCloud = cloud.tasks.get(futureDoc.id);
    assert.equal(syncedCloud.status, 'In Progress');
    assert.equal(syncedCloud.futureAuditCode, 'AUD-2027-99');
    assert.deepEqual(syncedCloud.customMetadata, { costCenter: 'CC-404', approvedBy: 'CFO' });

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenarios 16, 18, 19 & Backoff: Multi-user isolation, offline auth expiry/policy, logout data protection, and retry backoff', async () => {
  const dir = createTempDir();
  const cloud = new SimulatedCloudFirestore();

  try {
    const store = new DesktopLocalStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      offlineMaxAgeDays: 14,
    });

    // 1. Brand-new user cannot unlock offline session
    assert.equal(store.getOfflineUnlockEligibility().allowed, false);

    // 2. User A logs in online, creates task, syncs once
    const loginTime = 1_750_000_000_000;
    store.recordOnlineLogin(
      { uid: 'user-A', email: 'a@company.com', displayName: 'User A', photoURL: null },
      loginTime
    );
    // Before first sync, offline unlock is still blocked
    assert.equal(store.getOfflineUnlockEligibility(loginTime + 1000).allowed, false);

    store.upsertRemoteTasksSnapshot(
      'user-A',
      'Nov-2026',
      [
        {
          id: 'task_a_1',
          taskNumber: 1,
          status: 'Pending',
          serverRevision: 1,
          serverUpdatedAtMs: loginTime,
          payload: { id: 'task_a_1', ownerUid: 'user-A', description: 'User A Private Task', monthYear: 'Nov-2026' },
        },
      ],
      loginTime + 2000
    );

    // After sync & within 14 days -> eligible
    const withinWindow = store.getOfflineUnlockEligibility(loginTime + 5 * 24 * 60 * 60 * 1000);
    assert.equal(withinWindow.allowed, true);
    assert.equal(withinWindow.profile.uid, 'user-A');

    // Past 14-day expiry -> blocked!
    const expired = store.getOfflineUnlockEligibility(loginTime + 15 * 24 * 60 * 60 * 1000);
    assert.equal(expired.allowed, false);
    assert.match(expired.reason, /expired/i);

    // 3. User A makes offline edit -> checkLogoutStatus reports pending count
    store.updateTaskLocal('user-A', 'task_a_1', { description: 'User A Unsynced Edit' });
    const logoutCheck = store.checkLogoutStatus('user-A');
    assert.equal(logoutCheck.pendingCount, 1);

    // User A signs out with Lock (purgeLocalCache = false)
    store.handleUserLogout('user-A', false);
    // Offline auto-unlock must now be disabled so User B cannot unlock User A's data!
    assert.equal(store.getOfflineUnlockEligibility(loginTime + 5000).allowed, false);

    // 4. User B logs in online -> strictly isolated, sees ZERO of User A's tasks or queue items
    store.recordOnlineLogin(
      { uid: 'user-B', email: 'b@company.com', displayName: 'User B', photoURL: null },
      loginTime + 10_000
    );
    assert.equal(store.listTasks('user-B', 'Nov-2026').length, 0);
    assert.equal(store.listQueueItems('user-B').length, 0);
    // User A's pending edit is still safely preserved under ownerUid = user-A
    assert.equal(store.listTasks('user-A', 'Nov-2026')[0].payload.description, 'User A Unsynced Edit');

    // 5. Failed sync triggers exponential backoff & Sync Failed status while preserving local data
    assert.equal(computeBackoffMs(0), 2_000);
    assert.equal(computeBackoffMs(1), 4_000);
    assert.equal(computeBackoffMs(2), 8_000);
    assert.equal(computeBackoffMs(5), 60_000);

    cloud.authUid = 'user-B';
    cloud.online = true;
    cloud.failNextWrite = true;
    store.createTaskLocal('user-B', {
      description: 'Retryable Task B',
      monthYear: 'Nov-2026',
      status: 'Draft Ready',
    });

    const engine = new DesktopSyncEngine({
      store: createStorePort(store),
      transport: cloud.createTransport(),
    });
    engine.setActiveUser('user-B');
    let snap = await engine.syncNow();
    assert.equal(snap.statusLabel, 'Sync Failed');
    assert.equal(snap.failedCount, 1);
    assert.equal(store.listTasks('user-B', 'Nov-2026').length, 1, 'Local task must be preserved on sync failure');

    // Manual Sync Now (ignoreBackoff) retries and succeeds cleanly
    snap = await engine.syncNow({ ignoreBackoff: true });
    assert.equal(snap.statusLabel, 'Online - Synced');
    assert.equal(snap.failedCount, 0);
    assert.equal(snap.pendingCount, 0);

    // Explicit purge logout clears User B's local data completely
    store.handleUserLogout('user-B', true);
    assert.equal(store.listTasks('user-B', 'Nov-2026').length, 0);

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
