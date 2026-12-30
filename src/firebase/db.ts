import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  onSnapshot,
  getDocs,
  serverTimestamp,
  writeBatch,
  runTransaction,
} from 'firebase/firestore';
import { db, auth } from './config';
import {
  TaskItem,
  AccountItem,
  StatusItem,
  CategoryItem,
  DEFAULT_ACCOUNTS,
  DEFAULT_STATUSES,
  DEFAULT_CATEGORIES,
} from '../types';
import { sanitizeSavedItemDetailRows } from '../utils/itemsDetails';
import {
  isAdvanceDoneStatus,
  isAdvanceSettlementEligibleTask,
  isFinalDoneStatus,
  parseAdvanceDoneTimestampMillis,
} from '../utils/advanceSettlement';

/**
 * Diagnostic logger that safely logs collection, operation, auth UID, and payload ownerUid.
 * Never logs credentials, tokens, or passwords.
 */
function logFirestoreOp(collectionName: string, operation: string, payloadOwnerUid?: string, docId?: string) {
  const currentAuthUid = auth.currentUser?.uid || 'UNAUTHENTICATED';
  console.log(
    `[Firestore Diagnostics] Collection: ${collectionName} | Operation: ${operation} | Auth UID: ${currentAuthUid} | Payload ownerUid: ${payloadOwnerUid || 'N/A'}${docId ? ` | Doc ID: ${docId}` : ''}`
  );
}

interface CodedFirestoreError extends Error {
  code?: string;
  originalName?: string;
  cause?: unknown;
}

/**
 * Wraps a Firebase/Firestore error while preserving its original `code`, `message`,
 * `name`, and nested `cause` instead of rewriting unrelated errors to generic messages.
 */
function createPreservedFirestoreError(contextLabel: string, err: unknown): CodedFirestoreError {
  const rawErr = err as { code?: unknown; message?: unknown; name?: unknown; cause?: unknown } | null;
  const code = typeof rawErr?.code === 'string' && rawErr.code.trim() ? rawErr.code.trim() : undefined;
  const rawMessage =
    typeof rawErr?.message === 'string' && rawErr.message.trim()
      ? rawErr.message.trim()
      : err instanceof Error && err.message
        ? err.message
        : String(err || 'Unknown Firestore error');
  const codeSuffix = code && !rawMessage.toLowerCase().includes(code.toLowerCase()) ? ` (${code})` : '';
  const wrapped = new Error(`[${contextLabel}]: ${rawMessage}${codeSuffix}`) as CodedFirestoreError;
  if (code) wrapped.code = code;
  if (typeof rawErr?.name === 'string' && rawErr.name) wrapped.originalName = rawErr.name;
  wrapped.cause = err;
  return wrapped;
}

/**
 * Validates and sanitizes a taskNumber value.
 * Accepts only finite, positive integers (>= 1).
 * Rejects or returns null for null, undefined, empty strings, NaN, Infinity, negative numbers, 0, or non-integer values.
 * Does NOT silently convert invalid numbers into 1.
 */
export function sanitizeTaskNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    num = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(num) || !Number.isInteger(num) || num <= 0) {
    return null;
  }
  return num;
}

/**
 * Deterministically sorts tasks by taskNumber ASC, tie-breaker createdAt, tie-breaker id
 */
export function sortTasksDeterministically(tasks: TaskItem[]): TaskItem[] {
  return [...tasks].sort((a, b) => {
    const aNum = sanitizeTaskNumber(a.taskNumber) ?? 0;
    const bNum = sanitizeTaskNumber(b.taskNumber) ?? 0;
    if (aNum !== bNum) {
      return aNum - bNum;
    }
    const aTime = a.createdAt?.seconds || (typeof a.createdAt === 'number' ? a.createdAt : 0);
    const bTime = b.createdAt?.seconds || (typeof b.createdAt === 'number' ? b.createdAt : 0);
    if (aTime !== bTime) {
      return aTime - bTime;
    }
    return (a.id || '').localeCompare(b.id || '');
  });
}

function mapTaskDocumentData(
  docId: string,
  data: Record<string, any>,
  fallbackUid: string,
  fallbackMonthYear: string = ''
): TaskItem {
  const firstNonEmptyString = (...candidates: unknown[]): string => {
    for (const candidate of candidates) {
      if (candidate === null || candidate === undefined) continue;
      const text = String(candidate).trim();
      if (text.length > 0) return text;
    }
    return '';
  };

  const rawTaskNum = data.taskNumber;
  // Strictly validate taskNumber. If invalid, preserve raw value or default safely without silently converting
  const validatedNum = sanitizeTaskNumber(rawTaskNum);
  const parsedTaskNumber =
    validatedNum ??
    (typeof rawTaskNum === 'number' && Number.isFinite(rawTaskNum) ? Math.floor(rawTaskNum) : 0);

  return {
    id: docId,
    ownerUid: data.ownerUid || fallbackUid,
    taskNumber: parsedTaskNumber,
    description: data.description || '',
    amount: data.amount || '',
    paymentMode: firstNonEmptyString(data.paymentMode, data.payment_mode, data.paymentType) || 'Cash',
    unit: data.unit || 'Unit-1',
    priority: data.priority || 'High',
    status: data.status || 'Draft Ready',
    expectedDate:
      typeof data.expectedDate === 'string'
        ? data.expectedDate
        : firstNonEmptyString(data.expectedDate, data.expected_date),
    accountName: data.accountName || 'Civil Maintenance',
    accountCode: data.accountCode || 'ACC-CM101',
    category: data.category || '',
    remarks: data.remarks || '',
    monthYear: data.monthYear || fallbackMonthYear,
    unitPrice: firstNonEmptyString(data.unitPrice, data.unit_price),
    totalQuantity: firstNonEmptyString(data.totalQuantity, data.total_quantity),
    purchasedAmount: firstNonEmptyString(
      data.purchasedAmount,
      data.purchased_amount,
      data.purchaseAmount,
      data.purchase_amount
    ),
    supplierName: firstNonEmptyString(
      data.supplierName,
      data.supplier_name,
      data.supplier
    ),
    itemsDetails: sanitizeSavedItemDetailRows(data.itemsDetails),
    ...(data.advanceDoneAt !== undefined && data.advanceDoneAt !== null
      ? { advanceDoneAt: data.advanceDoneAt }
      : {}),
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

// Fetch a single task owned by the signed-in user (used as fallback on direct Update Task URL loads)
export async function getTaskById(taskId: string): Promise<TaskItem | null> {
  const currentAuthUid = auth.currentUser?.uid;
  if (!currentAuthUid || !taskId) return null;

  logFirestoreOp('Tasks', 'get', currentAuthUid, taskId);
  const docSnap = await getDoc(doc(db, 'Tasks', taskId));
  if (!docSnap.exists()) return null;

  const data = docSnap.data();
  if (data.ownerUid && data.ownerUid !== currentAuthUid) {
    return null;
  }

  return mapTaskDocumentData(docSnap.id, data, currentAuthUid);
}

// Subscribe to tasks for user and specific month
export function subscribeToTasks(
  uid: string,
  monthYear: string,
  onUpdate: (tasks: TaskItem[]) => void,
  onError?: (error: Error) => void
): () => void {
  if (!uid) {
    onUpdate([]);
    return () => {};
  }

  logFirestoreOp('Tasks', 'subscribe', uid);

  const q = query(
    collection(db, 'Tasks'),
    where('ownerUid', '==', uid),
    where('monthYear', '==', monthYear)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: TaskItem[] = snapshot.docs.map((docSnap) =>
        mapTaskDocumentData(docSnap.id, docSnap.data(), uid, monthYear)
      );

      const sorted = sortTasksDeterministically(items);
      onUpdate(sorted);
    },
    (err) => {
      console.error('[Firestore Diagnostics] Error subscribing to Tasks:', err);
      if (onError) onError(err);
    }
  );
}

export interface AllUserTasksSnapshot {
  allTasks: TaskItem[];
  eligibleSettlementTasks: TaskItem[];
  doneTaskIds: string[];
  fromCache: boolean;
}

/**
 * Single shared listener for ALL tasks owned by the authenticated user (`where('ownerUid', '==', uid)`).
 * Used by `FirestoreDataContext` on Web to power BOTH Dashboard (client-side month filtering)
 * AND Advance Settlement Tracker without opening duplicate `Tasks` listeners.
 */
export function subscribeToAllUserTasks(
  uid: string,
  onUpdate: (payload: AllUserTasksSnapshot) => void,
  onError?: (error: Error) => void
): () => void {
  if (!uid) {
    onUpdate({
      allTasks: [],
      eligibleSettlementTasks: [],
      doneTaskIds: [],
      fromCache: false,
    });
    return () => {};
  }

  logFirestoreOp('Tasks', 'subscribe_all_user_tasks', uid);

  const q = query(collection(db, 'Tasks'), where('ownerUid', '==', uid));

  return onSnapshot(
    q,
    (snapshot) => {
      const allTasks: TaskItem[] = [];
      const eligibleSettlementTasks: TaskItem[] = [];
      const doneTaskIds: string[] = [];
      snapshot.docs.forEach((docSnap) => {
        const data = docSnap.data();
        if (data.ownerUid && data.ownerUid !== uid) return;
        const mapped = mapTaskDocumentData(docSnap.id, data, uid);
        allTasks.push(mapped);
        if (isFinalDoneStatus(mapped.status)) {
          doneTaskIds.push(mapped.id);
        } else if (isAdvanceSettlementEligibleTask(mapped)) {
          eligibleSettlementTasks.push(mapped);
        }
      });
      onUpdate({
        allTasks: sortTasksDeterministically(allTasks),
        eligibleSettlementTasks: sortTasksDeterministically(eligibleSettlementTasks),
        doneTaskIds,
        fromCache: snapshot.metadata.fromCache,
      });
    },
    (err) => {
      console.error('[Firestore Diagnostics] Error subscribing to user tasks:', err);
      if (onError) onError(err);
    }
  );
}

/**
 * Subscribes strictly to the authenticated user's own Advance Settlement tracked tasks
 * across ALL months (using only the single-field `ownerUid` filter so zero composite
 * Firestore indexes are required and case-insensitive status matching works cleanly).
 * Includes any non-`Done` task with a valid `advanceDoneAt` plus legacy tasks still in
 * `Advance Done` or `Payment Approval Ready`.
 */
export function subscribeToAdvanceSettlementTasks(
  uid: string,
  onUpdate: (tasks: TaskItem[]) => void,
  onError?: (error: Error) => void,
  onSnapshotInfo?: (info: { doneTaskIds: string[]; fromCache: boolean }) => void
): () => void {
  return subscribeToAllUserTasks(
    uid,
    ({ eligibleSettlementTasks, doneTaskIds, fromCache }) => {
      onUpdate(eligibleSettlementTasks);
      if (onSnapshotInfo) {
        onSnapshotInfo({ doneTaskIds, fromCache });
      }
    },
    onError
  );
}

// Subscribe to all accounts for user
export function subscribeToAccounts(
  uid: string,
  onUpdate: (accounts: AccountItem[], meta?: { fromCache: boolean }) => void
): () => void {
  if (!uid) {
    onUpdate([], { fromCache: false });
    return () => {};
  }
  logFirestoreOp('Account_List', 'subscribe', uid);

  const q = query(
    collection(db, 'Account_List'),
    where('ownerUid', '==', uid)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: AccountItem[] = snapshot.docs.map((d) => ({
        id: d.id,
        ownerUid: d.data().ownerUid,
        accountName: d.data().accountName || '',
        accountCode: d.data().accountCode || '',
        createdAt: d.data().createdAt,
      }));
      items.sort((a, b) => a.accountName.localeCompare(b.accountName));
      onUpdate(items, { fromCache: snapshot.metadata.fromCache });
    },
    (err) => console.error('[Firestore Diagnostics] Error subscribing to accounts:', err)
  );
}

// Subscribe to all custom statuses for user
export function subscribeToStatuses(
  uid: string,
  onUpdate: (statuses: StatusItem[], meta?: { fromCache: boolean }) => void
): () => void {
  if (!uid) {
    onUpdate([], { fromCache: false });
    return () => {};
  }
  logFirestoreOp('Status_List', 'subscribe', uid);

  const q = query(
    collection(db, 'Status_List'),
    where('ownerUid', '==', uid)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: StatusItem[] = snapshot.docs.map((d) => ({
        id: d.id,
        ownerUid: d.data().ownerUid,
        statusName: d.data().statusName || '',
        isDefault: !!d.data().isDefault,
        createdAt: d.data().createdAt,
      }));
      onUpdate(items, { fromCache: snapshot.metadata.fromCache });
    },
    (err) => console.error('[Firestore Diagnostics] Error subscribing to statuses:', err)
  );
}

// Subscribe to all categories for user
export function subscribeToCategories(
  uid: string,
  onUpdate: (categories: CategoryItem[], meta?: { fromCache: boolean }) => void
): () => void {
  if (!uid) {
    onUpdate([], { fromCache: false });
    return () => {};
  }
  logFirestoreOp('Category_List', 'subscribe', uid);

  const q = query(
    collection(db, 'Category_List'),
    where('ownerUid', '==', uid)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: CategoryItem[] = snapshot.docs.map((d) => ({
        id: d.id,
        ownerUid: d.data().ownerUid,
        categoryName: d.data().categoryName || '',
        createdAt: d.data().createdAt,
        updatedAt: d.data().updatedAt,
      }));
      items.sort((a, b) => a.categoryName.localeCompare(b.categoryName));
      onUpdate(items, { fromCache: snapshot.metadata.fromCache });
    },
    (err) => console.error('[Firestore Diagnostics] Error subscribing to categories:', err)
  );
}

/**
 * Get next sequential task number for a given user and month.
 * Reads Month_Counters first; falls back to querying Tasks if counter document is missing.
 * Propagates errors instead of silently returning 1.
 */
export async function getNextTaskNumber(uid: string, monthYear: string): Promise<number> {
  const counterId = `${uid}_${monthYear}`;
  const counterRef = doc(db, 'Month_Counters', counterId);
  const counterSnap = await getDoc(counterRef);

  if (counterSnap.exists()) {
    const lastNum = counterSnap.data().lastTaskNumber;
    if (typeof lastNum === 'number' && lastNum >= 0) {
      return lastNum + 1;
    }
  }

  // Fallback to checking existing tasks in database
  const q = query(
    collection(db, 'Tasks'),
    where('ownerUid', '==', uid),
    where('monthYear', '==', monthYear)
  );
  const snap = await getDocs(q);
  if (snap.empty) return 1;

  let maxNum = 0;
  snap.docs.forEach((d) => {
    const num = d.data().taskNumber;
    if (typeof num === 'number' && num > maxNum) {
      maxNum = num;
    }
  });

  return maxNum + 1;
}

/**
 * Add a new task with concurrency-safe sequential serial number using a Firestore transaction
 * coordinated with the shared Month_Counters counter document (Month_Counters/{uid_monthYear}).
 * Guarantees that concurrent deletions or additions allocate correct sequential numbers without stale gaps.
 */
export async function addTask(task: Omit<TaskItem, 'id'>): Promise<string> {
  const currentAuthUid = auth.currentUser?.uid;
  if (!currentAuthUid) {
    throw new Error('Authentication required: Firebase user is not signed in.');
  }

  logFirestoreOp('Tasks', 'create_transaction_start', currentAuthUid);

  const counterId = `${currentAuthUid}_${task.monthYear}`;
  const counterRef = doc(db, 'Month_Counters', counterId);
  const newTaskRef = doc(collection(db, 'Tasks'));
  const MISSING_COUNTER_SENTINEL = '__APDB_MISSING_COUNTER_BOOTSTRAP__';

  // Prepare sanitized payload once outside the transaction (never accept caller advanceDoneAt)
  const sanitizedTaskPayload: Record<string, unknown> = Object.fromEntries(
    Object.entries(task).filter(([, value]) => value !== undefined)
  );
  if ('itemsDetails' in sanitizedTaskPayload) {
    const cleanedItems = sanitizeSavedItemDetailRows(sanitizedTaskPayload.itemsDetails);
    if (cleanedItems.length > 0) {
      sanitizedTaskPayload.itemsDetails = cleanedItems;
    } else {
      delete sanitizedTaskPayload.itemsDetails;
    }
  }
  delete sanitizedTaskPayload.advanceDoneAt;
  if (isAdvanceDoneStatus(String(sanitizedTaskPayload.status || ''))) {
    sanitizedTaskPayload.advanceDoneAt = serverTimestamp();
  }

  let allocatedTaskNumber = 1;

  const executeCreateTransaction = async (bootstrapBaseline: number | null) => {
    await runTransaction(db, async (transaction) => {
      const freshCounterSnap = await transaction.get(counterRef);
      let counterLast = 0;

      if (freshCounterSnap.exists()) {
        const raw = freshCounterSnap.data().lastTaskNumber;
        const sanitized = sanitizeTaskNumber(raw);
        counterLast =
          sanitized ?? (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0);
      } else if (bootstrapBaseline !== null) {
        counterLast = bootstrapBaseline;
      } else {
        throw new Error(MISSING_COUNTER_SENTINEL);
      }

      allocatedTaskNumber = counterLast + 1;

      // 1. Create task document inside transaction
      transaction.set(newTaskRef, {
        ...sanitizedTaskPayload,
        ownerUid: currentAuthUid,
        taskNumber: allocatedTaskNumber,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      // 2. Increment / initialize counter document inside transaction atomically
      transaction.set(
        counterRef,
        {
          ownerUid: currentAuthUid,
          monthYear: task.monthYear,
          lastTaskNumber: allocatedTaskNumber,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
    });
  };

  // Fast path: single read of Month_Counters inside runTransaction (saves 1 read per task creation).
  // Only falls back to bootstrapping from existing month Tasks if Month_Counters does not exist yet.
  try {
    await executeCreateTransaction(null);
  } catch (err: any) {
    if (err?.message === MISSING_COUNTER_SENTINEL) {
      let bootstrapBaseline = 0;
      try {
        const q = query(
          collection(db, 'Tasks'),
          where('ownerUid', '==', currentAuthUid),
          where('monthYear', '==', task.monthYear)
        );
        const existingSnap = await getDocs(q);
        let maxFound = 0;
        existingSnap.docs.forEach((d) => {
          const sanitized = sanitizeTaskNumber(d.data().taskNumber);
          if (sanitized !== null && sanitized > maxFound) maxFound = sanitized;
        });
        bootstrapBaseline = maxFound;
        console.log(`[Firestore Diagnostics] Tasks query bootstrap success. maxFound: ${maxFound}`);
      } catch (queryErr: unknown) {
        console.error(`[Firestore Diagnostics] Error querying Tasks for ownerUid: ${currentAuthUid}:`, queryErr);
        throw createPreservedFirestoreError('Tasks query error', queryErr);
      }

      try {
        await executeCreateTransaction(bootstrapBaseline);
      } catch (retryErr: unknown) {
        console.error('[Firestore Diagnostics] Error executing addTask transaction:', retryErr);
        throw createPreservedFirestoreError('Transaction save error', retryErr);
      }
    } else {
      console.error('[Firestore Diagnostics] Error executing addTask transaction:', err);
      throw createPreservedFirestoreError('Transaction save error', err);
    }
  }

  logFirestoreOp('Tasks', 'create_transaction_success', currentAuthUid, newTaskRef.id);
  return newTaskRef.id;
}

// Update an existing task preserving serial number and ownerUid
export async function updateTask(
  taskId: string,
  updates: Partial<TaskItem>
): Promise<void> {
  const currentAuthUid = auth.currentUser?.uid;
  if (!currentAuthUid) {
    throw new Error('Authentication required: Firebase user is not signed in.');
  }

  logFirestoreOp('Tasks', 'update', currentAuthUid, taskId);

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { id, ownerUid, taskNumber, advanceDoneAt: _ignoredAdvanceDoneAt, ...rawUpdates } = updates;
  const dataToUpdate: Record<string, unknown> = Object.fromEntries(
    Object.entries(rawUpdates).filter(([, value]) => value !== undefined)
  );
  if ('itemsDetails' in dataToUpdate) {
    dataToUpdate.itemsDetails = sanitizeSavedItemDetailRows(dataToUpdate.itemsDetails);
  }
  const docRef = doc(db, 'Tasks', taskId);

  // Safe conditional write-once stamp when setting status to Advance Done.
  // Never overwrites an existing advanceDoneAt timestamp and preserves all unknown/custom fields.
  if (typeof dataToUpdate.status === 'string' && isAdvanceDoneStatus(dataToUpdate.status)) {
    await runTransaction(db, async (transaction) => {
      const freshSnap = await transaction.get(docRef);
      if (!freshSnap.exists()) {
        throw new Error('Task not found.');
      }
      const freshData = freshSnap.data();
      if (freshData.ownerUid && freshData.ownerUid !== currentAuthUid) {
        throw new Error('Permission denied: You do not own this task document.');
      }
      const hasExistingAdvanceDoneAt =
        parseAdvanceDoneTimestampMillis(freshData.advanceDoneAt) !== null;

      transaction.update(docRef, {
        ...dataToUpdate,
        ownerUid: currentAuthUid,
        ...(!hasExistingAdvanceDoneAt ? { advanceDoneAt: serverTimestamp() } : {}),
        updatedAt: serverTimestamp(),
      });
    });
    return;
  }

  await updateDoc(docRef, {
    ...dataToUpdate,
    ownerUid: currentAuthUid,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Delete task, sequentially renumber remaining tasks for that month without gaps,
 * and synchronize the Month_Counters counter document using a safe transaction.
 * Handles concurrency with simultaneous task creations using retry.
 */
export async function deleteTask(taskId: string, monthYear?: string, ownerUid?: string): Promise<void> {
  const currentAuthUid = auth.currentUser?.uid || ownerUid;
  if (!currentAuthUid) {
    throw new Error('Authentication required to delete task.');
  }

  logFirestoreOp('Tasks', 'delete', currentAuthUid, taskId);

  // Verify target task exists and belongs to the authenticated user before proceeding
  const targetDocRef = doc(db, 'Tasks', taskId);
  const targetSnap = await getDoc(targetDocRef);
  if (!targetSnap.exists()) {
    // Document already deleted or does not exist
    return;
  }

  const targetData = targetSnap.data();
  if (targetData.ownerUid && targetData.ownerUid !== currentAuthUid) {
    throw new Error('Permission denied: You do not own this task document.');
  }

  const targetMonth = monthYear || targetData.monthYear;
  if (!targetMonth) {
    throw new Error('Task monthYear is required for deletion and renumbering.');
  }

  const counterId = `${currentAuthUid}_${targetMonth}`;
  const counterRef = doc(db, 'Month_Counters', counterId);

  const maxAttempts = 3;
  let lastError: Error | null = null;

  // Retry loop in case concurrent addTask commits while fetching tasks
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const q = query(
      collection(db, 'Tasks'),
      where('ownerUid', '==', currentAuthUid),
      where('monthYear', '==', targetMonth)
    );
    const snap = await getDocs(q);

    const targetExists = snap.docs.some((d) => d.id === taskId);
    if (!targetExists) {
      // Document was already removed concurrently
      return;
    }

    const remainingDocs = snap.docs
      .filter((d) => d.id !== taskId)
      .map((d) => ({ id: d.id, ...d.data() } as TaskItem));

    const sortedRemaining = sortTasksDeterministically(remainingDocs);

    try {
      await runTransaction(db, async (transaction) => {
        // All reads must occur before any writes
        const counterSnap = await transaction.get(counterRef);
        if (counterSnap.exists()) {
          const raw = counterSnap.data().lastTaskNumber;
          const currentLast = sanitizeTaskNumber(raw) ?? (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0);
          // If counter has advanced past our query count, a concurrent addTask occurred
          if (currentLast > snap.docs.length) {
            throw new Error('CONCURRENCY_CONFLICT_RETRY');
          }
        }

        // 1. Delete target task inside transaction
        transaction.delete(targetDocRef);

        // 2. Renumber remaining tasks sequentially 1..N
        sortedRemaining.forEach((task, index) => {
          const correctNumber = index + 1;
          if (task.taskNumber !== correctNumber) {
            transaction.update(doc(db, 'Tasks', task.id), {
              taskNumber: correctNumber,
              updatedAt: serverTimestamp(),
            });
          }
        });

        // 3. Synchronize counter to exact remaining count
        const newLast = sortedRemaining.length;
        transaction.set(counterRef, {
          ownerUid: currentAuthUid,
          monthYear: targetMonth,
          lastTaskNumber: newLast,
          updatedAt: serverTimestamp(),
        }, { merge: true });
      });

      logFirestoreOp('Tasks', 'delete_and_renumber_success', currentAuthUid, taskId);
      return;
    } catch (err: any) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (err?.message === 'CONCURRENCY_CONFLICT_RETRY' && attempt < maxAttempts - 1) {
        console.warn(`[deleteTask] Concurrency conflict detected (attempt ${attempt + 1}/${maxAttempts}); re-fetching and retrying...`);
        continue;
      }
      throw err;
    }
  }

  // Exhaustion of retries must throw an error rather than silently succeeding
  throw new Error(`Failed to delete and renumber task after ${maxAttempts} attempts: ${lastError?.message || 'Transaction aborted'}`);
}

// Quick status change with atomic write-once advanceDoneAt stamping
export async function quickUpdateTaskStatus(
  taskId: string,
  newStatus: string
): Promise<void> {
  const currentAuthUid = auth.currentUser?.uid;
  if (!currentAuthUid) throw new Error('Authentication required.');

  logFirestoreOp('Tasks', 'quickUpdateStatus', currentAuthUid, taskId);
  const docRef = doc(db, 'Tasks', taskId);

  if (isAdvanceDoneStatus(newStatus)) {
    await runTransaction(db, async (transaction) => {
      const freshSnap = await transaction.get(docRef);
      if (!freshSnap.exists()) {
        throw new Error('Task not found.');
      }
      const freshData = freshSnap.data();
      if (freshData.ownerUid && freshData.ownerUid !== currentAuthUid) {
        throw new Error('Permission denied: You do not own this task document.');
      }
      const hasExistingAdvanceDoneAt =
        parseAdvanceDoneTimestampMillis(freshData.advanceDoneAt) !== null;

      transaction.update(docRef, {
        status: newStatus,
        ...(!hasExistingAdvanceDoneAt ? { advanceDoneAt: serverTimestamp() } : {}),
        updatedAt: serverTimestamp(),
      });
    });
    return;
  }

  await updateDoc(docRef, {
    status: newStatus,
    updatedAt: serverTimestamp(),
  });
}

// Account CRUD
export async function addAccount(
  uid: string,
  accountName: string,
  accountCode: string
): Promise<string> {
  logFirestoreOp('Account_List', 'create', uid);
  const docRef = await addDoc(collection(db, 'Account_List'), {
    ownerUid: uid,
    accountName: accountName.trim(),
    accountCode: accountCode.trim(),
    createdAt: serverTimestamp(),
  });
  return docRef.id;
}

export async function updateAccount(
  accountId: string,
  updates: { accountName?: string; accountCode?: string }
): Promise<void> {
  const currentAuthUid = auth.currentUser?.uid;
  logFirestoreOp('Account_List', 'update', currentAuthUid, accountId);
  const docRef = doc(db, 'Account_List', accountId);
  await updateDoc(docRef, updates);
}

export async function deleteAccount(accountId: string): Promise<void> {
  const currentAuthUid = auth.currentUser?.uid;
  logFirestoreOp('Account_List', 'delete', currentAuthUid, accountId);
  const docRef = doc(db, 'Account_List', accountId);
  await deleteDoc(docRef);
}

// Status CRUD
export async function addStatus(
  uid: string,
  statusName: string,
  isDefault: boolean = false
): Promise<string> {
  logFirestoreOp('Status_List', 'create', uid);
  const docRef = await addDoc(collection(db, 'Status_List'), {
    ownerUid: uid,
    statusName: statusName.trim(),
    isDefault,
    createdAt: serverTimestamp(),
  });
  return docRef.id;
}

export async function deleteStatus(statusId: string): Promise<void> {
  const currentAuthUid = auth.currentUser?.uid;
  logFirestoreOp('Status_List', 'delete', currentAuthUid, statusId);
  const docRef = doc(db, 'Status_List', statusId);
  await deleteDoc(docRef);
}

export async function addCategory(
  uid: string,
  categoryName: string
): Promise<string> {
  logFirestoreOp('Category_List', 'create', uid);
  const docRef = await addDoc(collection(db, 'Category_List'), {
    ownerUid: uid,
    categoryName: categoryName.trim(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return docRef.id;
}

export async function updateCategory(
  categoryId: string,
  categoryName: string
): Promise<void> {
  const currentAuthUid = auth.currentUser?.uid;
  logFirestoreOp('Category_List', 'update', currentAuthUid, categoryId);
  const docRef = doc(db, 'Category_List', categoryId);
  await updateDoc(docRef, {
    categoryName: categoryName.trim(),
    updatedAt: serverTimestamp(),
  });
}

export async function deleteCategory(categoryId: string): Promise<void> {
  const currentAuthUid = auth.currentUser?.uid;
  logFirestoreOp('Category_List', 'delete', currentAuthUid, categoryId);
  const docRef = doc(db, 'Category_List', categoryId);
  await deleteDoc(docRef);
}

/**
 * Initialize workspace for newly registered user.
 * Uses atomic chunked writeBatch operations to eliminate slow sequential requests.
 */
export async function initializeUserWorkspace(uid: string): Promise<void> {
  if (!uid) return;
  logFirestoreOp('Workspace', 'initialize', uid);

  try {
    const qAcc = query(collection(db, 'Account_List'), where('ownerUid', '==', uid));
    const accSnap = await getDocs(qAcc);
    const isNewUser = accSnap.empty;

    const existingAccountNames = new Set(
      accSnap.docs.map((d) => (d.data().accountName || '').toLowerCase().trim())
    );

    // 1. Seed accounts in batches of 100
    const accountsToAdd = DEFAULT_ACCOUNTS.filter(
      (a) => !existingAccountNames.has(a.accountName.toLowerCase().trim())
    );

    if (accountsToAdd.length > 0) {
      const batchSize = 100;
      for (let i = 0; i < accountsToAdd.length; i += batchSize) {
        const chunk = accountsToAdd.slice(i, i + batchSize);
        const batch = writeBatch(db);
        chunk.forEach((acc) => {
          const newDocRef = doc(collection(db, 'Account_List'));
          batch.set(newDocRef, {
            ownerUid: uid,
            accountName: acc.accountName,
            accountCode: acc.accountCode,
            createdAt: serverTimestamp(),
          });
        });
        await batch.commit();
      }
    }

    // 2. Check and seed missing default statuses
    const qStatus = query(collection(db, 'Status_List'), where('ownerUid', '==', uid));
    const statusSnap = await getDocs(qStatus);
    const existingStatuses = new Set(
      statusSnap.docs.map((d) => (d.data().statusName || '').toLowerCase().trim())
    );

    const statusesToAdd = DEFAULT_STATUSES.filter(
      (st) => !existingStatuses.has(st.toLowerCase().trim())
    );

    if (statusesToAdd.length > 0) {
      const batch = writeBatch(db);
      statusesToAdd.forEach((st) => {
        const newDocRef = doc(collection(db, 'Status_List'));
        batch.set(newDocRef, {
          ownerUid: uid,
          statusName: st,
          isDefault: true,
          createdAt: serverTimestamp(),
        });
      });
      await batch.commit();
    }

    // 3. Check and seed missing default categories
    const qCat = query(collection(db, 'Category_List'), where('ownerUid', '==', uid));
    const catSnap = await getDocs(qCat);
    const existingCategories = new Set(
      catSnap.docs.map((d) => (d.data().categoryName || '').toLowerCase().trim())
    );

    const categoriesToAdd = DEFAULT_CATEGORIES.filter(
      (cat) => !existingCategories.has(cat.toLowerCase().trim())
    );

    if (categoriesToAdd.length > 0) {
      const batch = writeBatch(db);
      categoriesToAdd.forEach((cat) => {
        const newDocRef = doc(collection(db, 'Category_List'));
        batch.set(newDocRef, {
          ownerUid: uid,
          categoryName: cat,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      });
      await batch.commit();
    }

    // 4. Seed initial sample tasks for Nov-2026 if this is a brand new user
    if (isNewUser) {
      const sampleTasks = [
        {
          ownerUid: uid,
          taskNumber: 1,
          description: 'Civil Maintenance material...',
          amount: '13,000',
          paymentMode: 'Cash',
          unit: 'Unit-1',
          priority: 'High' as const,
          status: 'Draft Ready',
          expectedDate: '17 Nov 2026',
          accountName: 'Civil Maintenance',
          accountCode: 'ACC-CM101',
          remarks: 'Purchase orders submitted to procurement desk for bricks, cement and joint filler.',
          monthYear: 'Nov-2026',
        },
        {
          ownerUid: uid,
          taskNumber: 2,
          description: 'Air Conditioner maintenance...',
          amount: '125,500',
          paymentMode: 'Bank',
          unit: 'Unit-1',
          priority: 'Low' as const,
          status: 'Done',
          expectedDate: '10 Nov 2026',
          accountName: 'Air Conditioning',
          accountCode: 'ACC-AC205',
          remarks: 'Annual HVAC gas charging, coil cleaning, and thermostat inspection completed.',
          monthYear: 'Nov-2026',
        },
        {
          ownerUid: uid,
          taskNumber: 3,
          description: 'Raw Material transport logistics...',
          amount: '45,000',
          paymentMode: 'Bank',
          unit: 'Unit-1',
          priority: 'Med' as const,
          status: 'Advance Ready',
          expectedDate: '19 Nov 2026',
          accountName: 'Factory Logistics',
          accountCode: 'ACC-FL508',
          remarks: 'Truck freight advance for 3 containers arriving at Chittagong port depot.',
          monthYear: 'Nov-2026',
        },
        {
          ownerUid: uid,
          taskNumber: 4,
          description: 'Fire Extinguisher refill & inspection...',
          amount: '18,500',
          paymentMode: 'Cash',
          unit: 'Unit-2',
          priority: 'High' as const,
          status: 'Pending',
          expectedDate: '22 Nov 2026',
          accountName: 'Safety & Security',
          accountCode: 'ACC-SS602',
          remarks: 'Mandatory safety compliance testing for CO2 and foam cylinders in Unit-2.',
          monthYear: 'Nov-2026',
        },
        {
          ownerUid: uid,
          taskNumber: 5,
          description: 'Packaging cartons bundle delivery...',
          amount: '34,200',
          paymentMode: 'Cash',
          unit: 'Unit-2',
          priority: 'Med' as const,
          status: 'Done',
          expectedDate: '08 Nov 2026',
          accountName: 'Commercial Seal',
          accountCode: 'ACC-CS309',
          remarks: '1,000 corrugated 5-ply cartons received and stacked in warehouse.',
          monthYear: 'Nov-2026',
        },
      ];

      const taskBatch = writeBatch(db);
      sampleTasks.forEach((t) => {
        const newDocRef = doc(collection(db, 'Tasks'));
        taskBatch.set(newDocRef, {
          ...t,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      });

      // Initialize Month_Counters document for Nov-2026
      const counterId = `${uid}_Nov-2026`;
      const counterRef = doc(db, 'Month_Counters', counterId);
      taskBatch.set(counterRef, {
        ownerUid: uid,
        monthYear: 'Nov-2026',
        lastTaskNumber: 5,
        updatedAt: serverTimestamp(),
      });

      await taskBatch.commit();
    }

    logFirestoreOp('Workspace', 'initialize_success', uid);
  } catch (err) {
    console.error('[Firestore Diagnostics] Error initializing user workspace:', err);
  }
}

// ============================================================================
// Additive Desktop Hybrid Sync Helpers (Web App behavior remains unchanged)
// ============================================================================

export function extractTimestampMillis(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts === 'object') {
    const obj = ts as { toMillis?: () => number; seconds?: number; nanoseconds?: number };
    if (typeof obj.toMillis === 'function') {
      try {
        return obj.toMillis();
      } catch {
        // fallback below
      }
    }
    if (typeof obj.seconds === 'number' && Number.isFinite(obj.seconds)) {
      const nanos = typeof obj.nanoseconds === 'number' ? obj.nanoseconds : 0;
      return Math.floor(obj.seconds * 1000 + nanos / 1_000_000);
    }
  }
  return 0;
}

export interface ServerTaskDocumentResult {
  exists: boolean;
  id: string;
  serverRevision: number;
  serverUpdatedAtMs: number;
  rawData: Record<string, unknown> | null;
}

/**
 * Verifies live Cloud Firestore server reachability using `getDocFromServer` rather than
 * relying solely on `navigator.onLine`. Uses the existing `Month_Counters` collection where
 * signed-in users are permitted to `get` a non-existent user-scoped probe ID cleanly.
 */
export async function probeFirestoreConnectivity(uid: string): Promise<boolean> {
  const activeUid = auth.currentUser?.uid || uid;
  if (!activeUid) return false;
  try {
    const probeRef = doc(db, 'Month_Counters', `${activeUid}__connectivity_probe`);
    await getDocFromServer(probeRef);
    return true;
  } catch (err: any) {
    const code = String(err?.code || '').toLowerCase();
    // Permission errors still prove server roundtrip, whereas unavailable/network errors mean offline
    if (code === 'permission-denied') {
      return true;
    }
    return false;
  }
}

/**
 * Fetches the authoritative live Cloud Firestore document from server (bypassing SDK cache),
 * preserving all known AND unknown/future fields verbatim.
 */
export async function fetchServerTaskDocument(taskId: string): Promise<ServerTaskDocumentResult> {
  const currentAuthUid = auth.currentUser?.uid;
  if (!currentAuthUid) {
    throw new Error('Authentication required: Firebase user is not signed in.');
  }

  const snap = await getDocFromServer(doc(db, 'Tasks', taskId));
  if (!snap.exists()) {
    return {
      exists: false,
      id: taskId,
      serverRevision: 0,
      serverUpdatedAtMs: 0,
      rawData: null,
    };
  }

  const data = snap.data() as Record<string, unknown>;
  if (data.ownerUid && data.ownerUid !== currentAuthUid) {
    throw new Error('Permission denied: Task belongs to a different user.');
  }

  const serverRevision =
    typeof data.syncRevision === 'number' && Number.isFinite(data.syncRevision)
      ? Math.floor(data.syncRevision)
      : 1;
  const serverUpdatedAtMs =
    extractTimestampMillis(data.updatedAt) || extractTimestampMillis(data.createdAt) || 0;

  return {
    exists: true,
    id: snap.id,
    serverRevision,
    serverUpdatedAtMs,
    rawData: {
      ...data,
      id: snap.id,
      updatedAtMs: serverUpdatedAtMs,
      createdAtMs: extractTimestampMillis(data.createdAt),
    },
  };
}

/**
 * Idempotent task creation with a pre-generated deterministic Firestore document ID and `clientOpId`.
 * Guarantees zero duplicate tasks even if the Desktop app crashes after Firestore commits
 * but before SQLite records the server acknowledgement.
 */
export async function createTaskWithDeterministicId(
  taskId: string,
  taskPayload: Record<string, unknown>,
  clientOpId: string
): Promise<{
  id: string;
  taskNumber: number;
  serverRevision: number;
  serverUpdatedAtMs: number;
  serverPayload: Record<string, unknown>;
}> {
  const currentAuthUid = auth.currentUser?.uid;
  if (!currentAuthUid) {
    throw new Error('Authentication required: Firebase user is not signed in.');
  }

  const monthYear = String(taskPayload.monthYear || '').trim();
  if (!monthYear) {
    throw new Error('Task monthYear is required.');
  }

  const taskRef = doc(db, 'Tasks', taskId);
  const counterRef = doc(db, 'Month_Counters', `${currentAuthUid}_${monthYear}`);

  // Fast idempotency check against live server before entering counter bootstrap
  const existingServer = await fetchServerTaskDocument(taskId);
  if (existingServer.exists && existingServer.rawData) {
    const existingTaskNum = sanitizeTaskNumber(existingServer.rawData.taskNumber) ?? 1;
    return {
      id: taskId,
      taskNumber: existingTaskNum,
      serverRevision: existingServer.serverRevision,
      serverUpdatedAtMs: existingServer.serverUpdatedAtMs,
      serverPayload: existingServer.rawData,
    };
  }

  // Bootstrap Month_Counters baseline if missing
  let bootstrapBaseline: number | null = null;
  const counterSnap = await getDoc(counterRef);
  if (!counterSnap.exists()) {
    const q = query(
      collection(db, 'Tasks'),
      where('ownerUid', '==', currentAuthUid),
      where('monthYear', '==', monthYear)
    );
    const existingSnap = await getDocs(q);
    let maxFound = 0;
    existingSnap.docs.forEach((d) => {
      const sanitized = sanitizeTaskNumber(d.data().taskNumber);
      if (sanitized !== null && sanitized > maxFound) maxFound = sanitized;
    });
    bootstrapBaseline = maxFound;
  }

  let allocatedTaskNumber = 1;

  await runTransaction(db, async (transaction) => {
    const existingInTx = await transaction.get(taskRef);
    if (existingInTx.exists()) {
      const existingData = existingInTx.data();
      allocatedTaskNumber = sanitizeTaskNumber(existingData.taskNumber) ?? 1;
      return;
    }

    const freshCounterSnap = await transaction.get(counterRef);
    let counterLast = 0;
    if (freshCounterSnap.exists()) {
      const raw = freshCounterSnap.data().lastTaskNumber;
      const sanitized = sanitizeTaskNumber(raw);
      counterLast =
        sanitized ??
        (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0);
    } else if (bootstrapBaseline !== null) {
      counterLast = bootstrapBaseline;
    }

    allocatedTaskNumber = counterLast + 1;

    const {
      id: _id,
      syncStatus: _syncStatus,
      createdAt: _cAt,
      updatedAt: _uAt,
      createdAtMs: _cMs,
      updatedAtMs: _uMs,
      ...rest
    } = taskPayload;

    const sanitizedPayload: Record<string, unknown> = Object.fromEntries(
      Object.entries(rest).filter(([, value]) => value !== undefined)
    );
    if ('itemsDetails' in sanitizedPayload) {
      const cleanedItems = sanitizeSavedItemDetailRows(sanitizedPayload.itemsDetails);
      if (cleanedItems.length > 0) {
        sanitizedPayload.itemsDetails = cleanedItems;
      } else {
        delete sanitizedPayload.itemsDetails;
      }
    }

    transaction.set(taskRef, {
      ...sanitizedPayload,
      ownerUid: currentAuthUid,
      monthYear,
      taskNumber: allocatedTaskNumber,
      syncRevision: 1,
      lastClientOpId: clientOpId,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    transaction.set(
      counterRef,
      {
        ownerUid: currentAuthUid,
        monthYear,
        lastTaskNumber: allocatedTaskNumber,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  });

  // Read back authoritative server document so SQLite records verified server timestamps & payload
  const ackDoc = await fetchServerTaskDocument(taskId);
  return {
    id: taskId,
    taskNumber: allocatedTaskNumber,
    serverRevision: ackDoc.serverRevision || 1,
    serverUpdatedAtMs: ackDoc.serverUpdatedAtMs || Date.now(),
    serverPayload: ackDoc.rawData || {
      ...taskPayload,
      id: taskId,
      ownerUid: currentAuthUid,
      taskNumber: allocatedTaskNumber,
      syncRevision: 1,
      lastClientOpId: clientOpId,
    },
  };
}

/**
 * Updates an existing Firestore task document with `syncRevision` and `lastClientOpId`,
 * preserving unknown fields and reading back authoritative server metadata for acknowledgement.
 */
export async function updateTaskWithServerAck(
  taskId: string,
  payload: Record<string, unknown>,
  nextRevision: number,
  clientOpId: string
): Promise<{
  serverRevision: number;
  serverUpdatedAtMs: number;
  serverPayload: Record<string, unknown>;
}> {
  const currentAuthUid = auth.currentUser?.uid;
  if (!currentAuthUid) {
    throw new Error('Authentication required: Firebase user is not signed in.');
  }

  const {
    id: _id,
    ownerUid: _ownerUid,
    taskNumber: _taskNumber,
    syncStatus: _syncStatus,
    advanceDoneAt: _advanceDoneAt,
    createdAt: _cAt,
    updatedAt: _uAt,
    createdAtMs: _cMs,
    updatedAtMs: _uMs,
    ...rest
  } = payload;

  const dataToUpdate: Record<string, unknown> = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== undefined)
  );
  if ('itemsDetails' in dataToUpdate) {
    dataToUpdate.itemsDetails = sanitizeSavedItemDetailRows(dataToUpdate.itemsDetails);
  }

  await updateDoc(doc(db, 'Tasks', taskId), {
    ...dataToUpdate,
    ownerUid: currentAuthUid,
    syncRevision: nextRevision,
    lastClientOpId: clientOpId,
    updatedAt: serverTimestamp(),
  });

  const ackDoc = await fetchServerTaskDocument(taskId);
  return {
    serverRevision: ackDoc.serverRevision || nextRevision,
    serverUpdatedAtMs: ackDoc.serverUpdatedAtMs || Date.now(),
    serverPayload: ackDoc.rawData || {
      ...dataToUpdate,
      id: taskId,
      ownerUid: currentAuthUid,
      syncRevision: nextRevision,
      lastClientOpId: clientOpId,
    },
  };
}

/**
 * Idempotent master record creation with deterministic document ID (`setDoc` with merge)
 * so retries never create duplicate Account, Status, or Category records.
 */
export async function createMasterWithDeterministicId(
  collectionName: 'Account_List' | 'Status_List' | 'Category_List',
  docId: string,
  payload: Record<string, unknown>
): Promise<void> {
  const currentAuthUid = auth.currentUser?.uid;
  if (!currentAuthUid) {
    throw new Error('Authentication required: Firebase user is not signed in.');
  }

  const { id: _id, createdAt: _cAt, updatedAt: _uAt, ...rest } = payload;
  const cleaned = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== undefined)
  );

  await setDoc(
    doc(db, collectionName, docId),
    {
      ...cleaned,
      ownerUid: currentAuthUid,
      createdAt: serverTimestamp(),
      ...(collectionName === 'Category_List' ? { updatedAt: serverTimestamp() } : {}),
    },
    { merge: true }
  );
}

/**
 * Subscribes to raw Firestore task documents (preserving all unknown/future fields and
 * server revisions/timestamps) for Desktop SQLite snapshot reconciliation.
 */
export function subscribeToRawTasksSnapshot(
  uid: string,
  monthYear: string,
  onUpdate: (
    records: Array<{
      id: string;
      taskNumber: number;
      status: string;
      serverRevision: number;
      serverUpdatedAtMs: number;
      payload: Record<string, unknown>;
    }>
  ) => void,
  onError?: (error: Error) => void
): () => void {
  if (!uid) {
    return () => {};
  }

  const q = query(
    collection(db, 'Tasks'),
    where('ownerUid', '==', uid),
    where('monthYear', '==', monthYear)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      // Only reconcile confirmed server snapshots (never push unconfirmed SDK local writes as synced)
      if (snapshot.metadata.fromCache && snapshot.metadata.hasPendingWrites) {
        return;
      }

      const records = snapshot.docs.map((docSnap) => {
        const raw = docSnap.data() as Record<string, unknown>;
        const mapped = mapTaskDocumentData(docSnap.id, raw, uid, monthYear);
        const serverRevision =
          typeof raw.syncRevision === 'number' && Number.isFinite(raw.syncRevision)
            ? Math.floor(raw.syncRevision)
            : 1;
        const serverUpdatedAtMs =
          extractTimestampMillis(raw.updatedAt) || extractTimestampMillis(raw.createdAt) || 0;

        // Spread `raw` FIRST so any unknown/future Firestore fields are preserved alongside normalized known fields
        const fullPayload: Record<string, unknown> = {
          ...raw,
          ...mapped,
          id: docSnap.id,
          ownerUid: mapped.ownerUid,
          syncRevision: serverRevision,
          createdAtMs: extractTimestampMillis(raw.createdAt),
          updatedAtMs: serverUpdatedAtMs,
        };
        delete fullPayload.createdAt;
        delete fullPayload.updatedAt;

        return {
          id: docSnap.id,
          taskNumber: mapped.taskNumber,
          status: mapped.status,
          serverRevision,
          serverUpdatedAtMs,
          payload: fullPayload,
        };
      });

      onUpdate(records);
    },
    (err) => {
      if (onError) onError(err);
    }
  );
}

