import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  CloudOff,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useSync } from '../context/SyncContext';

function formatLastSyncTime(ms: number | null): string {
  if (!ms) return 'Not synced yet';
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return 'Synced';
  }
}

/**
 * Compact, Desktop-only Sync Status Indicator rendered in the Dashboard header bar.
 * Displays all 6 required states clearly without cluttering the Dashboard or altering Web layout:
 * - Online - Synced
 * - Online - Syncing
 * - Offline
 * - Pending Changes
 * - Sync Failed
 * - Conflict Needs Review
 */
export const SyncStatusIndicator: React.FC = () => {
  const { isDesktop, snapshot, syncNow, openConflictModal } = useSync();

  if (!isDesktop) return null;

  const { statusLabel, isSyncing, pendingCount, failedCount, conflictCount, lastSyncedAtMs, lastError } =
    snapshot;

  let badgeClasses = 'bg-emerald-50 text-emerald-700 border-emerald-200';
  let IconComponent = CheckCircle2;

  switch (statusLabel) {
    case 'Online - Syncing':
      badgeClasses = 'bg-blue-50 text-blue-700 border-blue-200';
      IconComponent = RefreshCw;
      break;
    case 'Offline':
      badgeClasses = 'bg-slate-100 text-slate-700 border-slate-300';
      IconComponent = CloudOff;
      break;
    case 'Pending Changes':
      badgeClasses = 'bg-amber-50 text-amber-800 border-amber-200';
      IconComponent = Clock;
      break;
    case 'Sync Failed':
      badgeClasses = 'bg-red-50 text-red-700 border-red-200';
      IconComponent = XCircle;
      break;
    case 'Conflict Needs Review':
      badgeClasses = 'bg-amber-100 text-amber-900 border-amber-400';
      IconComponent = AlertTriangle;
      break;
    case 'Online - Synced':
    default:
      badgeClasses = 'bg-emerald-50 text-emerald-700 border-emerald-200';
      IconComponent = CheckCircle2;
      break;
  }

  const totalQueued = pendingCount + failedCount;

  return (
    <div
      data-testid="desktop-sync-status-indicator"
      className="flex flex-wrap items-center gap-1.5"
    >
      <span
        data-testid="desktop-sync-status-pill"
        title={lastError || `Last sync: ${formatLastSyncTime(lastSyncedAtMs)}`}
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] font-semibold leading-tight ${badgeClasses}`}
      >
        <IconComponent className={`w-3 h-3 flex-shrink-0 ${isSyncing ? 'animate-spin' : ''}`} />
        <span>{statusLabel}</span>
        {totalQueued > 0 && (
          <span
            data-testid="desktop-sync-pending-count"
            className="px-1.5 py-[1px] rounded-full bg-white/90 text-[10px] font-bold border border-current/20 tabular-nums"
          >
            {totalQueued}
          </span>
        )}
      </span>

      <span
        data-testid="desktop-last-synced-time"
        className="text-[10.5px] text-gray-400 font-medium hidden md:inline"
      >
        Last sync: {formatLastSyncTime(lastSyncedAtMs)}
      </span>

      {conflictCount > 0 && (
        <button
          type="button"
          data-testid="desktop-review-conflicts-btn"
          onClick={openConflictModal}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-600 hover:bg-amber-700 text-white text-[10.5px] font-semibold shadow-sm transition-colors"
        >
          <AlertTriangle className="w-3 h-3" />
          <span>Review ({conflictCount})</span>
        </button>
      )}

      <button
        type="button"
        data-testid="desktop-sync-now-btn"
        disabled={isSyncing}
        onClick={() => void syncNow()}
        title="Check connection and synchronize queued changes now"
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white hover:bg-gray-100 text-gray-700 border border-gray-300 text-[10.5px] font-semibold transition-colors disabled:opacity-50"
      >
        <RefreshCw className={`w-3 h-3 ${isSyncing ? 'animate-spin' : ''}`} />
        <span>Sync Now</span>
      </button>
    </div>
  );
};
