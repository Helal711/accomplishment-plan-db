import React, { useState } from 'react';
import { AlertTriangle, Check, Cloud, Copy, Laptop, X } from 'lucide-react';
import { DesktopConflictRecord } from '../data/electronBridge';

interface ConflictResolutionModalProps {
  isOpen: boolean;
  conflicts: DesktopConflictRecord[];
  onResolve: (
    conflictId: string,
    strategy: 'keep_local' | 'keep_server' | 'keep_both'
  ) => Promise<void>;
  onClose: () => void;
}

const FIELD_LABELS: Record<string, string> = {
  description: 'Description',
  amount: 'Budget Amount',
  status: 'Task Status',
  priority: 'Priority',
  paymentMode: 'Payment Mode',
  unit: 'Factory Unit',
  expectedDate: 'Completion Date',
  accountName: 'Account Name',
  accountCode: 'Account Code',
  category: 'Category',
  remarks: 'Remarks',
  unitPrice: 'Unit Price',
  totalQuantity: 'Total Quantity',
  purchasedAmount: 'Purchased Amount',
  supplierName: 'Supplier Name',
  itemsDetails: 'Items Details',
  deletedOnServer: 'Document Status',
};

function formatFieldValue(field: string, payload: Record<string, unknown> | null): string {
  if (!payload) return '— (Deleted on server)';
  const val = payload[field];
  if (val === undefined || val === null || val === '') return '—';
  if (field === 'itemsDetails' && Array.isArray(val)) {
    return `${val.length} item row(s)`;
  }
  if (typeof val === 'object') {
    return JSON.stringify(val);
  }
  return String(val);
}

export const ConflictResolutionModal: React.FC<ConflictResolutionModalProps> = ({
  isOpen,
  conflicts,
  onResolve,
  onClose,
}) => {
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const activeConflict = conflicts[0] || null;

  const handleAction = async (
    conflictId: string,
    strategy: 'keep_local' | 'keep_server' | 'keep_both'
  ) => {
    try {
      setError(null);
      setResolvingId(conflictId);
      await onResolve(conflictId, strategy);
    } catch (err: any) {
      setError(err?.message || 'Failed to resolve conflict. Please try again.');
    } finally {
      setResolvingId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Sync Conflict Resolution"
    >
      <div className="bg-white rounded-2xl shadow-2xl border border-gray-200 max-w-3xl w-full max-h-[88vh] flex flex-col overflow-hidden animate-fadeIn">
        {/* Header */}
        <div className="px-5 py-4 bg-amber-50 border-b border-amber-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-full bg-amber-100 text-amber-700 flex items-center justify-center flex-shrink-0">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold text-gray-900">
                Sync Conflict Requires Review ({conflicts.length})
              </h2>
              <p className="text-xs text-amber-800">
                This task was changed on both this Desktop app and the Cloud Web app. Choose how to
                resolve without losing your work.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-500 hover:text-gray-800 hover:bg-amber-100 transition-colors"
            aria-label="Close conflict review"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto flex-1 space-y-4">
          {error && (
            <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-xs">
              {error}
            </div>
          )}

          {!activeConflict ? (
            <div className="py-10 text-center space-y-2">
              <div className="w-11 h-11 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto">
                <Check className="w-6 h-6" />
              </div>
              <p className="text-sm font-semibold text-gray-800">All conflicts resolved</p>
              <p className="text-xs text-gray-500">
                Your local desktop database and Cloud Firestore are now ready to sync cleanly.
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 bg-gray-50 border border-gray-200 rounded-xl px-4 py-2.5">
                <div className="text-xs text-gray-700">
                  <span className="font-bold text-gray-900">
                    Task #{String(activeConflict.localPayload.taskNumber || '—')}
                  </span>
                  <span className="mx-2 text-gray-300">|</span>
                  <span>{String(activeConflict.localPayload.monthYear || '')}</span>
                  <span className="mx-2 text-gray-300">|</span>
                  <span className="font-medium text-amber-700">
                    {activeConflict.conflictType === 'delete_modify'
                      ? 'Deleted on Server / Modified Locally'
                      : 'Concurrent Edit (Desktop vs. Server)'}
                  </span>
                </div>
                <span className="text-[11px] text-gray-500 font-mono">
                  Local Rev {activeConflict.localRevision} vs Server Rev {activeConflict.serverRevision}
                </span>
              </div>

              {/* Field-by-field comparison table */}
              <div className="border border-gray-200 rounded-xl overflow-hidden">
                <div className="grid grid-cols-12 bg-gray-100 text-[11px] font-bold text-gray-600 uppercase tracking-wide border-b border-gray-200">
                  <div className="col-span-3 px-3 py-2">Field</div>
                  <div className="col-span-4 px-3 py-2 flex items-center gap-1.5 text-blue-700">
                    <Laptop className="w-3.5 h-3.5" />
                    <span>Local Desktop Version</span>
                  </div>
                  <div className="col-span-5 px-3 py-2 flex items-center gap-1.5 text-emerald-700">
                    <Cloud className="w-3.5 h-3.5" />
                    <span>Cloud Server Version</span>
                  </div>
                </div>

                <div className="divide-y divide-gray-100 text-xs">
                  {(activeConflict.changedFields.length > 0
                    ? activeConflict.changedFields
                    : ['description', 'status', 'amount', 'remarks']
                  ).map((field) => (
                    <div key={field} className="grid grid-cols-12 items-start">
                      <div className="col-span-3 px-3 py-2.5 font-semibold text-gray-700 bg-gray-50/70">
                        {FIELD_LABELS[field] || field}
                      </div>
                      <div className="col-span-4 px-3 py-2.5 text-gray-900 bg-blue-50/30 break-words">
                        {formatFieldValue(field, activeConflict.localPayload)}
                      </div>
                      <div className="col-span-5 px-3 py-2.5 text-gray-900 bg-emerald-50/30 break-words">
                        {formatFieldValue(field, activeConflict.serverPayload)}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Resolution Actions */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={resolvingId === activeConflict.conflictId}
                  onClick={() => handleAction(activeConflict.conflictId, 'keep_local')}
                  className="flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-lg bg-app-primary hover:bg-app-dark-blue text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                >
                  <Laptop className="w-4 h-4" />
                  <span>Keep Local Version</span>
                </button>

                <button
                  type="button"
                  disabled={resolvingId === activeConflict.conflictId}
                  onClick={() => handleAction(activeConflict.conflictId, 'keep_server')}
                  className="flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                >
                  <Cloud className="w-4 h-4" />
                  <span>Keep Server Version</span>
                </button>

                <button
                  type="button"
                  disabled={resolvingId === activeConflict.conflictId}
                  onClick={() => handleAction(activeConflict.conflictId, 'keep_both')}
                  className="flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-lg bg-white hover:bg-gray-50 text-gray-800 border border-gray-300 text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                >
                  <Copy className="w-4 h-4 text-app-primary" />
                  <span>Keep Both (Save Copy)</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
