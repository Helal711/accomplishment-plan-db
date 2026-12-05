import React, { useState } from 'react';
import { AlertTriangle, Lock, LogOut, RefreshCw, Trash2, X } from 'lucide-react';
import { DesktopLogoutCheckResult } from '../data/electronBridge';

interface DesktopLogoutModalProps {
  isOpen: boolean;
  logoutStatus: DesktopLogoutCheckResult;
  onCancel: () => void;
  onSyncFirst: () => Promise<void>;
  onSignOutLock: () => Promise<void>;
  onSignOutPurge: () => Promise<void>;
}

export const DesktopLogoutModal: React.FC<DesktopLogoutModalProps> = ({
  isOpen,
  logoutStatus,
  onCancel,
  onSyncFirst,
  onSignOutLock,
  onSignOutPurge,
}) => {
  const [confirmPurgeChecked, setConfirmPurgeChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  if (!isOpen) return null;

  const totalUnsynced =
    logoutStatus.pendingCount + logoutStatus.failedCount + logoutStatus.conflictCount;
  const hasUnsynced = totalUnsynced > 0;

  const runAction = async (fn: () => Promise<void>) => {
    try {
      setSubmitting(true);
      await fn();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Desktop Sign Out Protection"
    >
      <div className="bg-white rounded-2xl shadow-2xl border border-gray-200 max-w-md w-full overflow-hidden animate-fadeIn">
        <div
          className={`px-5 py-4 border-b flex items-center justify-between gap-2 ${
            hasUnsynced ? 'bg-amber-50 border-amber-200' : 'bg-gray-50 border-gray-200'
          }`}
        >
          <div className="flex items-center gap-2.5">
            {hasUnsynced ? (
              <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0" />
            ) : (
              <LogOut className="w-5 h-5 text-gray-700 flex-shrink-0" />
            )}
            <h2 className="text-sm font-bold text-gray-900">
              {hasUnsynced ? 'Unsynced Offline Changes Detected' : 'Sign Out of Desktop App'}
            </h2>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            className="p-1 text-gray-500 hover:text-gray-800 rounded-md"
            aria-label="Close sign out dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs text-gray-700">
          {hasUnsynced ? (
            <div className="space-y-2">
              <p className="font-medium text-gray-900">
                You currently have{' '}
                <span className="font-bold text-amber-700">{totalUnsynced} unsynced item(s)</span>{' '}
                on this computer ({logoutStatus.pendingCount} pending, {logoutStatus.failedCount}{' '}
                failed, {logoutStatus.conflictCount} conflict).
              </p>
              <p className="text-gray-600">
                Signing out disables offline auto-unlock so another user cannot view your data.
                Choose how to handle your local encrypted changes:
              </p>
            </div>
          ) : (
            <p className="text-gray-600">
              All local changes are synced. Signing out disables offline auto-unlock so the next
              user must authenticate online and cannot view your tasks.
            </p>
          )}

          <div className="space-y-2">
            {hasUnsynced && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void runAction(onSyncFirst)}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-app-primary hover:bg-app-dark-blue text-white font-semibold transition-colors disabled:opacity-50"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Cancel &amp; Sync Now First</span>
              </button>
            )}

            <button
              type="button"
              disabled={submitting}
              onClick={() => void runAction(onSignOutLock)}
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white font-semibold transition-colors disabled:opacity-50"
            >
              <Lock className="w-4 h-4" />
              <span>
                {hasUnsynced
                  ? 'Sign Out & Keep Encrypted Local Changes'
                  : 'Sign Out & Lock Local Session'}
              </span>
            </button>

            <div className="pt-2 border-t border-gray-100 space-y-2">
              <label className="flex items-start gap-2 cursor-pointer select-none text-[11px] text-red-700">
                <input
                  type="checkbox"
                  checked={confirmPurgeChecked}
                  onChange={(e) => setConfirmPurgeChecked(e.target.checked)}
                  className="mt-0.5 rounded border-red-300 text-red-600 focus:ring-red-500"
                />
                <span>
                  {hasUnsynced
                    ? 'I understand that deleting the local cache will permanently discard all unsynced offline changes for my account on this PC.'
                    : 'Also permanently delete my local offline cache from this PC.'}
                </span>
              </label>

              <button
                type="button"
                disabled={submitting || !confirmPurgeChecked}
                onClick={() => void runAction(onSignOutPurge)}
                className="w-full flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Trash2 className="w-4 h-4" />
                <span>Sign Out &amp; Delete Local Cache</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
