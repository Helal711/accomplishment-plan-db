/**
 * Pure, deterministic conflict detection and retry backoff utilities for the Desktop Sync Engine.
 *
 * Important design decision:
 * Existing Web App edits do not set `syncRevision`. Therefore, conflict detection NEVER relies
 * solely on `syncRevision` — it checks:
 *   1. Whether the document was deleted on the server (`delete_modify` conflict),
 *   2. Whether `serverRevision > baseRevision` (concurrent Desktop edit),
 *   3. Whether `serverUpdatedAtMs > baseUpdatedAtMs` (concurrent Web or Desktop edit), AND
 *   4. Canonical field-level comparison between `basePayload` and live `serverPayload` (catches
 *      any Web edit even if timestamps are coarse or `syncRevision` is absent).
 *
 * If the server's actual business fields are identical to `basePayload` (no semantic drift),
 * no false conflict is raised. If the server's business fields are already identical to `localPayload`
 * (e.g. retried write after crash), it is treated as convergent/idempotent rather than a conflict.
 */

const IGNORED_COMPARISON_KEYS = new Set([
  'id',
  'ownerUid',
  'createdAt',
  'updatedAt',
  'createdAtMs',
  'updatedAtMs',
  'syncRevision',
  'lastClientOpId',
  'syncStatus',
]);

export interface ConflictDetectionInput {
  basePayload: Record<string, unknown> | null;
  baseRevision: number;
  baseUpdatedAtMs: number;
  localPayload: Record<string, unknown>;
  serverExists: boolean;
  serverRevision: number;
  serverUpdatedAtMs: number;
  serverPayload: Record<string, unknown> | null;
  opClientId: string;
}

export interface ConflictDetectionResult {
  hasConflict: boolean;
  alreadyAppliedOnServer: boolean;
  conflictType: 'edit_edit' | 'delete_modify' | null;
  changedFields: string[];
}

function stableNormalize(value: unknown): unknown {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stableNormalize(item));
  }
  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      if (IGNORED_COMPARISON_KEYS.has(key)) continue;
      sorted[key] = stableNormalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return String(value);
}

export function extractBusinessSnapshot(
  payload: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  if (!payload) return {};
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(payload).sort()) {
    if (IGNORED_COMPARISON_KEYS.has(key)) continue;
    const normalized = stableNormalize(payload[key]);
    // Treat absent optional empty strings/arrays identically so Web vs Desktop normalization stays clean
    if (normalized === '' || (Array.isArray(normalized) && normalized.length === 0)) {
      continue;
    }
    result[key] = normalized;
  }
  return result;
}

export function computeTaskContentFingerprint(
  payload: Record<string, unknown> | null | undefined
): string {
  return JSON.stringify(extractBusinessSnapshot(payload));
}

export function computeDiffFields(
  a: Record<string, unknown> | null | undefined,
  b: Record<string, unknown> | null | undefined
): string[] {
  const snapA = extractBusinessSnapshot(a);
  const snapB = extractBusinessSnapshot(b);
  const allKeys = new Set([...Object.keys(snapA), ...Object.keys(snapB)]);
  const changed: string[] = [];

  for (const key of Array.from(allKeys).sort()) {
    if (JSON.stringify(snapA[key] ?? null) !== JSON.stringify(snapB[key] ?? null)) {
      changed.push(key);
    }
  }
  return changed;
}

export function detectTaskConflict(input: ConflictDetectionInput): ConflictDetectionResult {
  // 1. Deleted on server while edited offline on Desktop -> delete_modify conflict
  if (!input.serverExists || !input.serverPayload) {
    return {
      hasConflict: true,
      alreadyAppliedOnServer: false,
      conflictType: 'delete_modify',
      changedFields: ['deletedOnServer'],
    };
  }

  // 2. Idempotency check: if this exact clientOpId already committed on server (crash-before-ack retry)
  if (
    typeof input.serverPayload.lastClientOpId === 'string' &&
    input.serverPayload.lastClientOpId === input.opClientId
  ) {
    return {
      hasConflict: false,
      alreadyAppliedOnServer: true,
      conflictType: null,
      changedFields: [],
    };
  }

  const baseFp = computeTaskContentFingerprint(input.basePayload);
  const localFp = computeTaskContentFingerprint(input.localPayload);
  const serverFp = computeTaskContentFingerprint(input.serverPayload);

  // 3. If server already matches local payload identically, no conflict exists
  if (localFp === serverFp) {
    return {
      hasConflict: false,
      alreadyAppliedOnServer: true,
      conflictType: null,
      changedFields: [],
    };
  }

  // 4. Detect concurrent server modification via revision, timestamp, OR direct content diff against base
  const revisionAdvanced =
    input.baseRevision > 0 && input.serverRevision > input.baseRevision;
  const timestampAdvanced =
    input.baseUpdatedAtMs > 0 && input.serverUpdatedAtMs > input.baseUpdatedAtMs + 500;
  const contentDivergedFromBase = Boolean(input.basePayload) && serverFp !== baseFp;

  if (revisionAdvanced || timestampAdvanced || contentDivergedFromBase) {
    // Even if a timestamp bumped without changing any business field (e.g., task renumber only),
    // verify whether server actually changed fields compared to base or local
    const serverChangedVsBase = input.basePayload
      ? computeDiffFields(input.basePayload, input.serverPayload)
      : computeDiffFields(input.localPayload, input.serverPayload);

    if (serverChangedVsBase.length === 0 && input.basePayload) {
      return {
        hasConflict: false,
        alreadyAppliedOnServer: false,
        conflictType: null,
        changedFields: [],
      };
    }

    const combinedChangedFields = Array.from(
      new Set([
        ...serverChangedVsBase,
        ...computeDiffFields(input.localPayload, input.serverPayload),
      ])
    ).sort();

    return {
      hasConflict: true,
      alreadyAppliedOnServer: false,
      conflictType: 'edit_edit',
      changedFields: combinedChangedFields,
    };
  }

  return {
    hasConflict: false,
    alreadyAppliedOnServer: false,
    conflictType: null,
    changedFields: [],
  };
}

/**
 * Exponential backoff delay for retryable sync errors:
 * Attempt 0 -> 2s, 1 -> 4s, 2 -> 8s, 3 -> 16s, 4 -> 32s, 5+ -> capped at 60s.
 */
export function computeBackoffMs(previousAttempts: number): number {
  const safeAttempts = Math.max(0, Math.floor(previousAttempts));
  const baseMs = 2_000 * Math.pow(2, Math.min(safeAttempts, 5));
  return Math.min(baseMs, 60_000);
}
