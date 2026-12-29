import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  Bell,
  BellOff,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Info,
  Trash2,
  X,
} from 'lucide-react';
import { useAdvanceSettlement } from '../context/AdvanceSettlementContext';
import { ADVANCE_SETTLEMENT_MESSAGE } from '../utils/advanceSettlement';

/**
 * In-app reminder toast stack shown cleanly whenever a daily, urgent (Day-5+),
 * or overdue (Day-10+) Advance Settlement reminder triggers for the current
 * Asia/Dhaka calendar month.
 * Also serves as the guaranteed fallback when browser or Android WebView system
 * notifications are denied or unsupported.
 */
export const AdvanceSettlementToastStack: React.FC = () => {
  const { isEnabled, activeToasts, dismissToast, dismissAllToasts } = useAdvanceSettlement();
  const navigate = useNavigate();

  if (!isEnabled || activeToasts.length === 0) return null;

  return (
    <div
      data-testid="advance-settlement-toast-stack"
      aria-live="polite"
      className="fixed bottom-14 left-2 right-2 sm:left-4 sm:right-auto sm:w-[400px] z-50 flex flex-col gap-2 pointer-events-none"
    >
      {activeToasts.length > 1 && (
        <div className="flex justify-end pointer-events-auto">
          <button
            type="button"
            data-testid="advance-dismiss-all-toasts-btn"
            onClick={dismissAllToasts}
            className="text-[11px] font-semibold text-gray-700 bg-white/95 hover:bg-gray-100 border border-gray-300 px-2.5 py-1 rounded-full shadow-sm transition-colors"
          >
            Dismiss all ({activeToasts.length})
          </button>
        </div>
      )}

      {activeToasts.map((alert) => {
        const isDanger = alert.kind === 'urgent' || alert.kind === 'overdue';
        const isOverdue = alert.kind === 'overdue';

        return (
          <div
            key={alert.alertId}
            role={isDanger ? 'alert' : 'status'}
            data-testid={`advance-reminder-toast-${alert.taskId}`}
            data-month-key={alert.generatedMonthKey}
            className={`pointer-events-auto rounded-xl border shadow-xl p-3 animate-toast-enter ${
              isDanger
                ? 'bg-red-50 border-red-400 text-red-950'
                : 'bg-blue-50 border-blue-300 text-blue-950'
            }`}
          >
            <div className="flex items-start gap-2.5">
              <div
                className={`mt-0.5 flex-shrink-0 w-7 h-7 rounded-full flex items-center justify-center ${
                  isDanger ? 'bg-red-100 text-red-600' : 'bg-blue-100 text-blue-600'
                }`}
              >
                {isDanger ? (
                  <AlertTriangle className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Bell className="w-4 h-4" aria-hidden="true" />
                )}
              </div>

              <div className="flex-1 min-w-0">
                <div className="flex items-center flex-wrap gap-1.5 mb-0.5">
                  <span
                    className={`text-[11px] font-bold uppercase tracking-wide ${
                      isDanger ? 'text-red-700' : 'text-blue-700'
                    }`}
                  >
                    {isOverdue ? 'Overdue' : isDanger ? 'Urgent' : 'Settlement Reminder'}
                  </span>
                  <span
                    className={`text-[10.5px] font-bold px-1.5 py-0.5 rounded-full ${
                      isDanger ? 'bg-red-600 text-white' : 'bg-blue-600 text-white'
                    }`}
                  >
                    Day-{alert.dayCount}
                  </span>
                </div>

                <p className="text-xs font-bold truncate">
                  #{alert.taskNumber}. {alert.description}
                </p>

                <p className="text-[11px] opacity-80 mt-0.5">
                  Advance Done: {alert.formattedDate}
                  {alert.monthYear ? ` • ${alert.monthYear}` : ''}
                </p>

                <p
                  className={`text-xs font-semibold mt-1 leading-snug ${
                    isDanger ? 'text-red-800' : 'text-blue-900'
                  }`}
                >
                  {alert.message}
                </p>

                <div className="flex items-center gap-2 mt-2">
                  <button
                    type="button"
                    onClick={() => {
                      dismissToast(alert.alertId);
                      navigate(`/tasks/${alert.taskId}`);
                    }}
                    className={`text-[11px] font-semibold px-2.5 py-1 rounded-md transition-colors ${
                      isDanger
                        ? 'bg-red-600 hover:bg-red-700 text-white'
                        : 'bg-blue-600 hover:bg-blue-700 text-white'
                    }`}
                  >
                    Open Task
                  </button>
                  <button
                    type="button"
                    onClick={() => dismissToast(alert.alertId)}
                    className={`text-[11px] font-semibold px-2 py-1 rounded-md transition-colors ${
                      isDanger
                        ? 'text-red-800 hover:bg-red-100'
                        : 'text-blue-800 hover:bg-blue-100'
                    }`}
                  >
                    Dismiss
                  </button>
                </div>
              </div>

              <button
                type="button"
                data-testid={`advance-dismiss-toast-btn-${alert.taskId}`}
                onClick={() => dismissToast(alert.alertId)}
                aria-label="Dismiss notification"
                title="Dismiss notification"
                className={`p-1.5 rounded-md flex-shrink-0 transition-colors ${
                  isDanger
                    ? 'text-red-600 hover:bg-red-100'
                    : 'text-blue-600 hover:bg-blue-100'
                }`}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
};

/**
 * Compact Dashboard banner summarizing active Advance Settlement countdowns,
 * Day-5+ danger / Day-10+ overdue tasks, current Asia/Dhaka month notification list
 * with individual & Dismiss-All controls, legacy tasks missing `advanceDoneAt`,
 * and the single user-initiated notification permission action.
 */
export const AdvanceSettlementSummaryBanner: React.FC = () => {
  const {
    isEnabled,
    currentMonthKey,
    currentMonthLabel,
    activeCountdownTasks,
    dangerTasks,
    overdueTasks,
    legacyMissingDateTasks,
    monthNotifications,
    currentMonthHistoryCount,
    dismissNotification,
    dismissAllNotifications,
    clearMonthHistory,
    permissionState,
    notificationPlatform,
    shouldShowEnablePrompt,
    enableSystemNotifications,
    dismissPermissionPrompt,
  } = useAdvanceSettlement();
  const [expanded, setExpanded] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [isClearingHistory, setIsClearingHistory] = useState(false);
  const [clearSuccessMessage, setClearSuccessMessage] = useState<string | null>(null);
  const successTimerRef = useRef<number | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    return () => {
      if (successTimerRef.current !== null) {
        window.clearTimeout(successTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    // Reset dialog and feedback cleanly if the active Asia/Dhaka month rolls over
    setConfirmClearOpen(false);
    setClearSuccessMessage(null);
  }, [currentMonthKey]);

  useEffect(() => {
    if (!confirmClearOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isClearingHistory) {
        setConfirmClearOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [confirmClearOpen, isClearingHistory]);

  const handleConfirmClearHistory = () => {
    if (isClearingHistory) return;
    setIsClearingHistory(true);
    try {
      clearMonthHistory(currentMonthKey);
      setConfirmClearOpen(false);
      setClearSuccessMessage(`Notification history for ${currentMonthLabel} has been cleared.`);
      if (successTimerRef.current !== null) {
        window.clearTimeout(successTimerRef.current);
      }
      successTimerRef.current = window.setTimeout(() => {
        setClearSuccessMessage(null);
        successTimerRef.current = null;
      }, 4000);
    } finally {
      setIsClearingHistory(false);
    }
  };

  if (!isEnabled) return null;
  if (
    activeCountdownTasks.length === 0 &&
    legacyMissingDateTasks.length === 0 &&
    monthNotifications.length === 0 &&
    currentMonthHistoryCount === 0 &&
    !clearSuccessMessage &&
    !confirmClearOpen
  ) {
    return null;
  }

  const hasDanger = dangerTasks.length > 0;
  const hasOverdue = overdueTasks.length > 0;

  return (
    <section
      data-testid="advance-settlement-summary-banner"
      aria-label="Advance Settlement Alerts"
      className={`mb-2 sm:mb-3 rounded-xl border p-2.5 sm:p-3 transition-colors ${
        hasDanger
          ? 'bg-red-50 border-red-300 text-red-950'
          : activeCountdownTasks.length > 0
            ? 'bg-blue-50/80 border-blue-200 text-blue-950'
            : 'bg-amber-50 border-amber-200 text-amber-950'
      }`}
    >
      <div className="flex items-start sm:items-center justify-between gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          data-testid="advance-settlement-banner-toggle"
          className="flex items-center gap-2 text-left min-w-0 flex-1"
        >
          <span
            className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 ${
              hasDanger
                ? 'bg-red-100 text-red-600'
                : activeCountdownTasks.length > 0
                  ? 'bg-blue-100 text-blue-600'
                  : 'bg-amber-100 text-amber-700'
            }`}
          >
            {hasDanger ? (
              <AlertTriangle className="w-4 h-4" aria-hidden="true" />
            ) : activeCountdownTasks.length > 0 ? (
              <Clock className="w-4 h-4" aria-hidden="true" />
            ) : (
              <Info className="w-4 h-4" aria-hidden="true" />
            )}
          </span>

          <div className="min-w-0">
            <div className="flex items-center flex-wrap gap-1.5">
              <span className="text-xs font-bold">
                Advance Settlement Tracker ({activeCountdownTasks.length})
              </span>
              {hasOverdue && (
                <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded-full bg-red-700 text-white">
                  {overdueTasks.length} Overdue
                </span>
              )}
              {!hasOverdue && hasDanger && (
                <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded-full bg-red-600 text-white">
                  {dangerTasks.length} Urgent (Day-5+)
                </span>
              )}
              {monthNotifications.length > 0 && (
                <span
                  data-testid="advance-month-notification-count"
                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-white/90 text-gray-800 border border-black/15"
                >
                  {monthNotifications.length} {monthNotifications.length === 1 ? 'Alert' : 'Alerts'} ({currentMonthLabel})
                </span>
              )}
              {legacyMissingDateTasks.length > 0 && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300">
                  {legacyMissingDateTasks.length} Missing Date
                </span>
              )}
            </div>
            {hasDanger && (
              <p className="text-[11px] font-medium text-red-800 mt-0.5 leading-snug">
                {ADVANCE_SETTLEMENT_MESSAGE}
              </p>
            )}
          </div>
        </button>

        <div className="flex items-center gap-1.5 flex-shrink-0">
          {shouldShowEnablePrompt && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="enable-advance-notifications-btn"
                onClick={() => void enableSystemNotifications()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-app-primary hover:bg-app-dark-blue text-white transition-colors"
              >
                <Bell className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Enable Alerts</span>
              </button>
              <button
                type="button"
                onClick={dismissPermissionPrompt}
                aria-label="Dismiss notification permission prompt"
                title="Not now"
                className="p-1 rounded-md text-gray-500 hover:bg-black/5 transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            aria-label={expanded ? 'Collapse settlement alerts' : 'Expand settlement alerts'}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold hover:bg-black/5 transition-colors"
          >
            <span className="hidden sm:inline">{expanded ? 'Hide' : 'Details'}</span>
            {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {expanded && (
        <div
          data-testid="advance-settlement-banner-details"
          className="mt-2.5 pt-2.5 border-t border-black/10 space-y-2.5"
        >
          {/* Current Asia/Dhaka Month Notification Panel */}
          <div
            data-testid="advance-monthly-notifications-panel"
            data-month-key={currentMonthKey}
            className="rounded-lg border border-black/10 bg-white/80 p-2 space-y-1.5"
          >
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="inline-flex items-center gap-1.5 text-[11px] font-bold text-gray-800">
                <Bell className="w-3.5 h-3.5 text-app-primary" aria-hidden="true" />
                <span>Notifications • {currentMonthLabel}</span>
              </div>
              <div className="flex items-center flex-wrap gap-1.5">
                {monthNotifications.length > 0 && (
                  <button
                    type="button"
                    data-testid="advance-dismiss-all-notifications-btn"
                    onClick={dismissAllNotifications}
                    className="text-[10.5px] font-semibold text-gray-700 hover:text-gray-900 hover:bg-gray-100 px-2 py-0.5 rounded border border-gray-300 transition-colors"
                  >
                    Dismiss all ({monthNotifications.length})
                  </button>
                )}
                {currentMonthHistoryCount > 0 && (
                  <button
                    type="button"
                    data-testid="advance-clear-history-btn"
                    disabled={isClearingHistory}
                    onClick={() => setConfirmClearOpen(true)}
                    aria-label={`Clear notification history for ${currentMonthLabel}`}
                    className="inline-flex items-center gap-1 text-[10.5px] font-semibold text-red-700 bg-white hover:bg-red-50 disabled:opacity-50 disabled:cursor-not-allowed px-2 py-0.5 rounded border border-red-300 transition-colors"
                  >
                    <Trash2 className="w-3 h-3" aria-hidden="true" />
                    <span>Clear History</span>
                  </button>
                )}
              </div>
            </div>

            {clearSuccessMessage && (
              <div
                role="status"
                aria-live="polite"
                data-testid="advance-clear-history-success"
                className="flex items-center gap-1.5 rounded-md border border-green-200 bg-green-50 px-2 py-1 text-[11px] font-medium text-green-800"
              >
                <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0 text-green-600" aria-hidden="true" />
                <span>{clearSuccessMessage}</span>
              </div>
            )}

            {monthNotifications.length === 0 ? (
              <p className="text-[11px] text-gray-500">
                No active notifications for {currentMonthLabel}.
              </p>
            ) : (
              <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
                {monthNotifications.map((alert) => {
                  const isDanger = alert.kind === 'urgent' || alert.kind === 'overdue';
                  return (
                    <div
                      key={alert.alertId}
                      data-testid={`advance-panel-notification-${alert.taskId}`}
                      data-month-key={alert.generatedMonthKey}
                      className={`rounded-md border px-2 py-1.5 flex items-start gap-2 text-[11px] ${
                        isDanger
                          ? 'bg-red-50/90 border-red-200 text-red-950'
                          : 'bg-blue-50/70 border-blue-200 text-blue-950'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => navigate(`/tasks/${alert.taskId}`)}
                        className="flex-1 min-w-0 text-left"
                      >
                        <div className="font-semibold truncate">
                          #{alert.taskNumber}. {alert.description}
                        </div>
                        <div className="opacity-80 flex items-center flex-wrap gap-x-1.5">
                          <span>Advance Done: {alert.formattedDate}</span>
                          <span>•</span>
                          <span className={isDanger ? 'font-bold text-red-700' : 'font-semibold'}>
                            Day-{alert.dayCount}
                          </span>
                          <span>•</span>
                          <span>{alert.status}</span>
                        </div>
                      </button>
                      <button
                        type="button"
                        data-testid={`advance-dismiss-panel-btn-${alert.taskId}`}
                        onClick={() => dismissNotification(alert.alertId)}
                        aria-label={`Dismiss notification for task #${alert.taskNumber}`}
                        title="Dismiss notification"
                        className={`p-1 rounded flex-shrink-0 transition-colors ${
                          isDanger
                            ? 'text-red-600 hover:bg-red-100'
                            : 'text-blue-600 hover:bg-blue-100'
                        }`}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {activeCountdownTasks.length > 0 && (
            <div className="space-y-1.5" data-testid="advance-active-tracked-tasks">
              <div className="text-[10.5px] font-bold uppercase tracking-wide opacity-75 px-0.5">
                Active Unsettled Tasks ({activeCountdownTasks.length})
              </div>
              {activeCountdownTasks.map(({ task, evaluation }) => (
                <button
                  key={task.id}
                  type="button"
                  onClick={() => navigate(`/tasks/${task.id}`, { state: { task } })}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg border text-xs flex items-center justify-between gap-2 transition-colors ${
                    evaluation.isDanger
                      ? 'bg-white border-red-300 hover:border-red-500 text-red-900'
                      : 'bg-white border-blue-200 hover:border-blue-400 text-gray-900'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold truncate">
                      #{task.taskNumber}. {task.description}
                    </div>
                    <div className="text-[11px] opacity-80 flex items-center flex-wrap gap-x-1.5">
                      <span>{evaluation.displayText}</span>
                      <span>•</span>
                      <span>{task.status}</span>
                      {task.monthYear && (
                        <>
                          <span>•</span>
                          <span>{task.monthYear}</span>
                        </>
                      )}
                    </div>
                  </div>
                  {evaluation.isOverdue ? (
                    <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-red-700 text-white flex-shrink-0">
                      Overdue
                    </span>
                  ) : evaluation.isDanger ? (
                    <AlertTriangle className="w-4 h-4 text-red-600 flex-shrink-0" aria-hidden="true" />
                  ) : null}
                </button>
              ))}
            </div>
          )}

          {legacyMissingDateTasks.length > 0 && (
            <div
              data-testid="legacy-missing-advance-date-notice"
              className="rounded-lg border border-amber-300 bg-amber-50/90 p-2 text-[11px] text-amber-900"
            >
              <div className="font-bold flex items-center gap-1.5">
                <Info className="w-3.5 h-3.5 text-amber-700 flex-shrink-0" aria-hidden="true" />
                <span>Legacy records missing Advance Done date ({legacyMissingDateTasks.length})</span>
              </div>
              <p className="mt-0.5 opacity-90">
                No date was invented for these older tasks. Please review them manually:
              </p>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {legacyMissingDateTasks.map(({ task }) => (
                  <button
                    key={task.id}
                    type="button"
                    onClick={() => navigate(`/tasks/${task.id}`, { state: { task } })}
                    className="px-2 py-0.5 rounded bg-white border border-amber-300 hover:border-amber-500 font-semibold text-amber-900 transition-colors"
                  >
                    #{task.taskNumber} ({task.monthYear || 'N/A'})
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center justify-between flex-wrap gap-2 text-[10.5px] opacity-80 pt-0.5">
            <span className="inline-flex items-center gap-1">
              {permissionState === 'granted' && notificationPlatform !== 'in_app_only' ? (
                <>
                  <Bell className="w-3 h-3" aria-hidden="true" />
                  <span>
                    System alerts enabled (
                    {notificationPlatform === 'android_webview' ? 'Android' : 'Browser'}).
                  </span>
                </>
              ) : (
                <>
                  <BellOff className="w-3 h-3" aria-hidden="true" />
                  <span>
                    {permissionState === 'denied'
                      ? 'System alerts blocked — showing in-app reminders.'
                      : notificationPlatform === 'in_app_only'
                        ? 'System notifications unavailable — showing in-app reminders.'
                        : 'Reminders show in-app until system alerts are enabled.'}
                  </span>
                </>
              )}
            </span>
            <span>Urgent Day-5+ alerts repeat every 30 min while the app is open.</span>
          </div>
        </div>
      )}

      {confirmClearOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-advance-history-title"
          aria-describedby="clear-advance-history-message"
          data-testid="advance-clear-history-dialog"
          onClick={() => {
            if (!isClearingHistory) setConfirmClearOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm animate-fadeIn"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl max-w-sm w-full p-5 shadow-2xl border border-gray-100"
          >
            <div className="flex items-center space-x-3 text-red-600 mb-3">
              <div className="w-10 h-10 rounded-full bg-red-100 flex items-center justify-center flex-shrink-0">
                <AlertTriangle className="w-5 h-5" aria-hidden="true" />
              </div>
              <h3
                id="clear-advance-history-title"
                className="text-base font-semibold text-gray-900"
              >
                Clear Notification History?
              </h3>
            </div>

            <p
              id="clear-advance-history-message"
              className="text-sm text-gray-600 mb-5 leading-relaxed"
            >
              Are you sure you want to clear all Advance Settlement Tracker notification history for {currentMonthLabel}? This action cannot be undone.
            </p>

            <div className="flex items-center justify-end space-x-2.5">
              <button
                type="button"
                data-testid="advance-clear-history-cancel-btn"
                disabled={isClearingHistory}
                onClick={() => setConfirmClearOpen(false)}
                className="px-4 py-2 text-sm font-medium text-gray-700 bg-gray-100 hover:bg-gray-200 disabled:opacity-50 rounded-lg transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="advance-clear-history-confirm-btn"
                disabled={isClearingHistory}
                onClick={handleConfirmClearHistory}
                className="px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg shadow-sm transition-colors"
              >
                {isClearingHistory ? 'Clearing...' : 'Clear History'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
