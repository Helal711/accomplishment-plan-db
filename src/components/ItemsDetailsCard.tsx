import React, { useState } from 'react';
import { ChevronDown, ClipboardList, Plus, Trash2 } from 'lucide-react';
import {
  EditableItemDetailField,
  EditableItemDetailRow,
  countFilledItemDetailRows,
  getSelectableUnitOptions,
} from '../utils/itemsDetails';

interface ItemsDetailsCardProps {
  rows: EditableItemDetailRow[];
  disabled?: boolean;
  onAddRow: () => void;
  onRemoveRow: (index: number) => void;
  onChangeField: (index: number, field: EditableItemDetailField, value: string) => void;
}

/**
 * Collapsible "Items Details" card used exclusively on New Task and Update Task pages.
 * Collapsed by default; expands to show an editable 5-column table:
 * 1. Sl No | 2. Name of Items | 3. Unit/UoM | 4. Required Qty | 5. Remarks
 */
export const ItemsDetailsCard: React.FC<ItemsDetailsCardProps> = ({
  rows,
  disabled = false,
  onAddRow,
  onRemoveRow,
  onChangeField,
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const filledCount = countFilledItemDetailRows(rows);

  return (
    <section
      data-testid="items-details-card"
      className="w-full min-w-0 rounded-lg border border-gray-200 bg-gray-50/70 overflow-hidden"
    >
      {/* Collapsible Card Header */}
      <button
        type="button"
        onClick={() => setIsExpanded((prev) => !prev)}
        aria-expanded={isExpanded}
        aria-controls="items-details-table-panel"
        data-testid="items-details-toggle-btn"
        className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left bg-gray-50/80 hover:bg-gray-100/80 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2 min-w-0">
          <ClipboardList className="w-4 h-4 text-app-primary flex-shrink-0" aria-hidden="true" />
          <span className="text-xs font-bold text-gray-800 uppercase tracking-wide truncate">
            Items Details
          </span>
          <span
            data-testid="items-details-count-badge"
            className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold border flex-shrink-0 ${
              filledCount > 0
                ? 'bg-blue-50 text-app-primary border-blue-200'
                : 'bg-white text-gray-500 border-gray-200'
            }`}
          >
            {filledCount} {filledCount === 1 ? 'item' : 'items'}
          </span>
        </div>

        <ChevronDown
          className={`w-4 h-4 text-gray-500 flex-shrink-0 transition-transform duration-200 ${
            isExpanded ? 'rotate-180' : ''
          }`}
          aria-hidden="true"
        />
      </button>

      {/* Expandable Table Content */}
      {isExpanded && (
        <div
          id="items-details-table-panel"
          data-testid="items-details-panel"
          className="border-t border-gray-200 bg-white"
        >
          <div className="w-full overflow-x-auto max-h-[420px] overflow-y-auto">
            <table
              data-testid="items-details-table"
              className="w-full min-w-[600px] border-collapse text-left"
            >
              <thead className="sticky top-0 z-10 bg-gray-50 border-b border-gray-200">
                <tr>
                  <th
                    scope="col"
                    className="w-[54px] px-2 py-2 text-[11px] font-bold text-gray-700 text-center whitespace-nowrap"
                  >
                    Sl No
                  </th>
                  <th
                    scope="col"
                    className="min-w-[175px] px-2 py-2 text-[11px] font-bold text-gray-700 whitespace-nowrap"
                  >
                    Name of Items
                  </th>
                  <th
                    scope="col"
                    className="w-[125px] min-w-[120px] px-2 py-2 text-[11px] font-bold text-gray-700 whitespace-nowrap"
                  >
                    Unit/UoM
                  </th>
                  <th
                    scope="col"
                    className="w-[110px] px-2 py-2 text-[11px] font-bold text-gray-700 whitespace-nowrap"
                  >
                    Required Qty
                  </th>
                  <th
                    scope="col"
                    className="min-w-[165px] px-2 py-2 text-[11px] font-bold text-gray-700 whitespace-nowrap"
                  >
                    Remarks
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((row, index) => (
                  <tr
                    key={row.rowKey}
                    data-testid={`items-details-row-${index + 1}`}
                    className="hover:bg-gray-50/50 transition-colors"
                  >
                    {/* 1. Sl No */}
                    <td className="px-2 py-1.5 text-center align-middle">
                      <span
                        data-testid={`item-sl-no-${index + 1}`}
                        className="inline-flex items-center justify-center w-6 h-6 rounded bg-gray-100 text-xs font-semibold text-gray-700 tabular-nums"
                      >
                        {row.slNo}
                      </span>
                    </td>

                    {/* 2. Name of Items */}
                    <td className="px-1.5 py-1.5 align-middle">
                      <input
                        type="text"
                        value={row.itemName}
                        disabled={disabled}
                        onChange={(e) => onChangeField(index, 'itemName', e.target.value)}
                        aria-label={`Item ${row.slNo} Name of Items`}
                        data-testid={`item-name-input-${index + 1}`}
                        placeholder="Item name"
                        className="w-full px-2.5 py-1.5 text-xs sm:text-sm bg-white border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-app-primary/30 focus:border-app-primary disabled:bg-gray-50"
                      />
                    </td>

                    {/* 3. Unit/UoM */}
                    <td className="px-1.5 py-1.5 align-middle">
                      <select
                        value={row.unit}
                        disabled={disabled}
                        onChange={(e) => onChangeField(index, 'unit', e.target.value)}
                        aria-label={`Item ${row.slNo} Unit/UoM`}
                        data-testid={`item-unit-select-${index + 1}`}
                        className={`w-full px-2 py-1.5 text-xs sm:text-sm bg-white border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-app-primary/30 focus:border-app-primary disabled:bg-gray-50 ${
                          row.unit ? 'text-gray-900' : 'text-gray-400'
                        }`}
                      >
                        <option value="" className="text-gray-500">
                          Select Unit
                        </option>
                        {getSelectableUnitOptions(row.unit).map((unitOption, optIdx) => (
                          <option
                            key={`${unitOption}-${optIdx}`}
                            value={unitOption}
                            className="text-gray-900"
                          >
                            {unitOption}
                          </option>
                        ))}
                      </select>
                    </td>

                    {/* 4. Required Qty */}
                    <td className="px-1.5 py-1.5 align-middle">
                      <input
                        type="number"
                        step="any"
                        min="0"
                        inputMode="decimal"
                        value={row.requiredQty}
                        disabled={disabled}
                        onChange={(e) => onChangeField(index, 'requiredQty', e.target.value)}
                        aria-label={`Item ${row.slNo} Required Qty`}
                        data-testid={`item-qty-input-${index + 1}`}
                        placeholder="0"
                        className="w-full px-2.5 py-1.5 text-xs sm:text-sm bg-white border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-app-primary/30 focus:border-app-primary tabular-nums disabled:bg-gray-50"
                      />
                    </td>

                    {/* 5. Remarks + inline Remove row action */}
                    <td className="px-1.5 py-1.5 align-middle">
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={row.remarks}
                          disabled={disabled}
                          onChange={(e) => onChangeField(index, 'remarks', e.target.value)}
                          aria-label={`Item ${row.slNo} Remarks`}
                          data-testid={`item-remarks-input-${index + 1}`}
                          placeholder="Remarks"
                          className="w-full min-w-0 px-2.5 py-1.5 text-xs sm:text-sm bg-white border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-app-primary/30 focus:border-app-primary disabled:bg-gray-50"
                        />
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => onRemoveRow(index)}
                          aria-label={`Remove item row ${row.slNo}`}
                          title="Remove row"
                          data-testid={`remove-item-row-${index + 1}`}
                          className="p-1.5 rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50 transition-colors flex-shrink-0 disabled:opacity-40"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Footer with + Add Item action */}
          <div className="px-3 py-2.5 bg-gray-50/70 border-t border-gray-200 flex items-center justify-between gap-2 flex-wrap">
            <button
              type="button"
              disabled={disabled}
              onClick={onAddRow}
              data-testid="add-item-detail-btn"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-app-primary bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md transition-colors disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Item</span>
            </button>
            <span className="text-[11px] text-gray-400">
              Optional — blank rows are ignored on save
            </span>
          </div>
        </div>
      )}
    </section>
  );
};
