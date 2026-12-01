import { TaskItemDetailRow } from '../types';

export interface EditableItemDetailRow extends TaskItemDetailRow {
  rowKey: string;
}

export type EditableItemDetailField = 'itemName' | 'unit' | 'requiredQty' | 'remarks';

/**
 * Predefined Unit/UoM dropdown options for the Items Details table,
 * sorted in ascending alphabetical order (A–Z) while preserving exact
 * spelling, capitalization, and all 32 entries (including both "Nos" entries).
 */
export const ITEM_UNIT_OPTIONS: readonly string[] = [
  'Bag',
  'Book',
  'Box',
  'Can',
  'Cartoon',
  'Cft',
  'Coil',
  'Cylinder',
  'Day',
  'Drum',
  'Ea',
  'Ft.',
  'Gallon',
  'Gram',
  'Inches',
  'Job',
  'Kg',
  'Litter',
  'Meter',
  'Nos',
  'Nos',
  'Pack',
  'Pair',
  'Pcs',
  'Pkt',
  'Rft',
  'Role',
  'Roll',
  'Set',
  'Sft',
  'Truck',
  'Yard',
] as const;

/**
 * Returns the selectable Unit/UoM options for a row in ascending A–Z order.
 * Preserves any previously saved custom/legacy unit value so Update Task always restores it.
 */
export function getSelectableUnitOptions(currentUnit?: string): string[] {
  const trimmed = String(currentUnit ?? '').trim();
  if (trimmed && !ITEM_UNIT_OPTIONS.includes(trimmed)) {
    return [...ITEM_UNIT_OPTIONS, trimmed].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
  }
  return [...ITEM_UNIT_OPTIONS];
}

let nextRowKeyCounter = 1;

function generateRowKey(): string {
  nextRowKeyCounter += 1;
  return `item_row_${nextRowKeyCounter}_${Date.now()}`;
}

/**
 * Creates a single blank editable Items Details row with the given sequential Sl No.
 */
export function createBlankItemDetailRow(slNo: number = 1): EditableItemDetailRow {
  return {
    rowKey: generateRowKey(),
    slNo,
    itemName: '',
    unit: '',
    requiredQty: '',
    remarks: '',
  };
}

/**
 * Returns true if the row contains any user-entered content in any editable column.
 * Ensures rows with partial user input are never discarded.
 */
export function isMeaningfulItemDetailRow(
  row: Pick<TaskItemDetailRow, 'itemName' | 'unit' | 'requiredQty' | 'remarks'>
): boolean {
  return (
    String(row.itemName ?? '').trim().length > 0 ||
    String(row.unit ?? '').trim().length > 0 ||
    String(row.requiredQty ?? '').trim().length > 0 ||
    String(row.remarks ?? '').trim().length > 0
  );
}

/**
 * Re-assigns sequential Sl No values (1, 2, 3, ...) based on row order.
 */
export function renumberItemDetailRows<T extends { slNo: number }>(rows: T[]): T[] {
  return rows.map((row, idx) => ({
    ...row,
    slNo: idx + 1,
  }));
}

/**
 * Safely parses and sanitizes stored Firestore itemsDetails arrays from existing or legacy tasks.
 * Never throws on missing, null, or malformed fields.
 */
export function sanitizeSavedItemDetailRows(raw: unknown): TaskItemDetailRow[] {
  if (!Array.isArray(raw)) return [];

  const parsed: TaskItemDetailRow[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const itemName = obj.itemName != null ? String(obj.itemName).trim() : '';
    const unit = obj.unit != null ? String(obj.unit).trim() : '';
    const requiredQty = obj.requiredQty != null ? String(obj.requiredQty).trim() : '';
    const remarks = obj.remarks != null ? String(obj.remarks).trim() : '';

    if (
      !isMeaningfulItemDetailRow({
        itemName,
        unit,
        requiredQty,
        remarks,
      })
    ) {
      continue;
    }

    parsed.push({
      slNo: parsed.length + 1,
      itemName,
      unit,
      requiredQty,
      remarks,
    });
  }

  return parsed;
}

/**
 * Initializes editable form rows:
 * - New Task (or existing task with no saved itemsDetails): starts with exactly 1 blank row (Sl No 1).
 * - Existing Task with saved itemsDetails: loads all saved rows sequentially numbered 1..N.
 */
export function initEditableItemDetailRows(
  savedRows?: TaskItemDetailRow[] | null
): EditableItemDetailRow[] {
  const sanitized = sanitizeSavedItemDetailRows(savedRows);
  if (sanitized.length === 0) {
    return [createBlankItemDetailRow(1)];
  }
  return sanitized.map((row, idx) => ({
    rowKey: generateRowKey(),
    slNo: idx + 1,
    itemName: row.itemName,
    unit: row.unit,
    requiredQty: row.requiredQty,
    remarks: row.remarks,
  }));
}

/**
 * Appends a new blank row and sequentially renumbers all rows.
 */
export function addItemDetailRow(rows: EditableItemDetailRow[]): EditableItemDetailRow[] {
  const next = [...rows, createBlankItemDetailRow(rows.length + 1)];
  return renumberItemDetailRows(next);
}

/**
 * Updates a single editable field on the target row without mutating existing state.
 */
export function updateItemDetailRow(
  rows: EditableItemDetailRow[],
  index: number,
  field: EditableItemDetailField,
  value: string
): EditableItemDetailRow[] {
  if (index < 0 || index >= rows.length) return rows;
  return rows.map((row, idx) => (idx === index ? { ...row, [field]: value } : row));
}

/**
 * Removes the row at `index` and sequentially renumbers remaining rows.
 * If the last remaining row is removed, resets to a single clean blank row (Sl No 1)
 * so the table always remains ready for entry while still saving as empty if untouched.
 */
export function removeItemDetailRow(
  rows: EditableItemDetailRow[],
  index: number
): EditableItemDetailRow[] {
  if (index < 0 || index >= rows.length) return rows;
  const remaining = rows.filter((_, idx) => idx !== index);
  if (remaining.length === 0) {
    return [createBlankItemDetailRow(1)];
  }
  return renumberItemDetailRows(remaining);
}

/**
 * Prepares editable UI rows for Firestore persistence:
 * - Excludes completely empty rows.
 * - Preserves every row that has any user-entered content.
 * - Trims strings and sequentially numbers Sl No (1..N).
 */
export function prepareItemDetailRowsForSave(
  rows: EditableItemDetailRow[]
): TaskItemDetailRow[] {
  const meaningful = rows.filter((row) => isMeaningfulItemDetailRow(row));
  return meaningful.map((row, idx) => ({
    slNo: idx + 1,
    itemName: String(row.itemName ?? '').trim(),
    unit: String(row.unit ?? '').trim(),
    requiredQty: String(row.requiredQty ?? '').trim(),
    remarks: String(row.remarks ?? '').trim(),
  }));
}

/**
 * Counts how many rows currently contain any user-entered content.
 */
export function countFilledItemDetailRows(rows: EditableItemDetailRow[]): number {
  return rows.filter((row) => isMeaningfulItemDetailRow(row)).length;
}

/**
 * Canonical serialization for dirty-checking / unsaved-changes snapshots.
 */
export function serializeItemDetailsForSnapshot(
  rows: Pick<TaskItemDetailRow, 'slNo' | 'itemName' | 'unit' | 'requiredQty' | 'remarks'>[]
): string {
  const normalized = sanitizeSavedItemDetailRows(rows);
  return JSON.stringify(normalized);
}
