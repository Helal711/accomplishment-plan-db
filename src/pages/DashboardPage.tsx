import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus, Inbox } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useFirestoreData } from '../context/FirestoreDataContext';
import { getDataRepository } from '../data/repository';
import { TaskItem, AccountItem, StatusItem, CategoryItem, DEFAULT_STATUSES, DEFAULT_MONTHS } from '../types';
import { AppHeader, filterVisibleDashboardStatusCounts } from '../components/AppHeader';
import { TaskCard } from '../components/TaskCard';
import { MonthSelectorModal } from '../components/MonthSelectorModal';
import { StatusManagerModal } from '../components/StatusManagerModal';
import { AccountManagerModal } from '../components/AccountManagerModal';
import { CategoryManagerModal } from '../components/CategoryManagerModal';
import { ExportModal } from '../components/ExportModal';
import { ConfirmDeleteModal } from '../components/ConfirmDeleteModal';
import { DoneStatusConfirmDialog } from '../components/DoneStatusConfirmDialog';
import { ConflictResolutionModal } from '../components/ConflictResolutionModal';
import { DeveloperFooter } from '../components/DeveloperFooter';
import { AdvanceSettlementSummaryBanner } from '../components/AdvanceSettlementAlerts';
import { useSync } from '../context/SyncContext';
import {
  DEFAULT_DASHBOARD_MONTH,
  getCurrentMonthYear,
  getSavedMonthForUser,
  saveMonthForUser,
  getCustomMonthsForUser,
  saveCustomMonthForUser,
} from '../utils/monthUtils';
import {
  clearSearchAndStatusFilters,
  filterTasks,
  formatTaskResultCountLabel,
  isMonthFilterActive,
  matchesMonthFilter,
} from '../utils/taskFilter';
import {
  buildSelectableTaskStatuses,
  isRemovedTaskStatus,
  normalizeStatusKey,
  requiresDoneStatusChangeConfirmation,
} from '../utils/statusOptions';

function buildAvailableMonths(uid: string | undefined | null, activeMonth: string): string[] {
  const custom = getCustomMonthsForUser(uid);
  const current = getCurrentMonthYear();
  const seen = new Set<string>();
  const list: string[] = [];
  for (const m of [activeMonth, DEFAULT_DASHBOARD_MONTH, current, ...DEFAULT_MONTHS, ...custom]) {
    const trimmed = (m || '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      list.push(trimmed);
    }
  }
  return list;
}

export const DashboardPage: React.FC = () => {
  const { currentUser } = useAuth();
  const sharedData = useFirestoreData();
  const {
    isDesktop,
    snapshot: syncSnapshot,
    resolveConflict,
    isConflictModalOpen,
    closeConflictModal,
  } = useSync();
  const navigate = useNavigate();
  const repo = useMemo(() => getDataRepository(), []);

  const [selectedMonth, setSelectedMonth] = useState<string>(() =>
    getSavedMonthForUser(currentUser?.uid)
  );
  const [availableMonths, setAvailableMonths] = useState<string[]>(() =>
    buildAvailableMonths(currentUser?.uid, getSavedMonthForUser(currentUser?.uid))
  );
  const [localTasks, setLocalTasks] = useState<TaskItem[]>([]);
  const [localAccounts, setLocalAccounts] = useState<AccountItem[]>([]);
  const [localStatuses, setLocalStatuses] = useState<StatusItem[]>([]);
  const [localCategories, setLocalCategories] = useState<CategoryItem[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedStatus, setSelectedStatus] = useState<string | null>(null);
  const [localLoadingTasks, setLocalLoadingTasks] = useState<boolean>(true);

  const tasks = sharedData.enabled ? sharedData.allTasks : localTasks;
  const accounts = sharedData.enabled ? sharedData.accounts : localAccounts;
  const statuses = sharedData.enabled ? sharedData.statuses : localStatuses;
  const categories = sharedData.enabled ? sharedData.categories : localCategories;
  const loadingTasks = sharedData.enabled ? sharedData.loadingTasks : localLoadingTasks;
  const currentUid = currentUser?.uid ?? null;

  // Modals state
  const [showMonthModal, setShowMonthModal] = useState<boolean>(false);
  const [showStatusModal, setShowStatusModal] = useState<boolean>(false);
  const [showAccountModal, setShowAccountModal] = useState<boolean>(false);
  const [showCategoryModal, setShowCategoryModal] = useState<boolean>(false);
  const [showExportModal, setShowExportModal] = useState<boolean>(false);
  const [taskToDelete, setTaskToDelete] = useState<TaskItem | null>(null);
  const [pendingDoneStatusChange, setPendingDoneStatusChange] = useState<{
    taskId: string;
    newStatus: string;
  } | null>(null);
  const [confirmingDoneStatus, setConfirmingDoneStatus] = useState<boolean>(false);
  const [doneStatusError, setDoneStatusError] = useState<string | null>(null);
  const [playInitialEntrance, setPlayInitialEntrance] = useState<boolean>(false);
  const hasCompletedInitialEntranceRef = useRef<boolean>(false);

  // Trigger subtle Dashboard & Task Card entrance only once on initial load (never replay on minor updates)
  useEffect(() => {
    if (!loadingTasks && !hasCompletedInitialEntranceRef.current) {
      hasCompletedInitialEntranceRef.current = true;
      setPlayInitialEntrance(true);
      const timer = window.setTimeout(() => {
        setPlayInitialEntrance(false);
      }, 550);
      return () => window.clearTimeout(timer);
    }
  }, [loadingTasks]);

  // Restore user-scoped month preference or reset when logged out/switched
  useEffect(() => {
    if (!currentUid) {
      setLocalTasks([]);
      setLocalAccounts([]);
      setLocalStatuses([]);
      setLocalCategories([]);
      setSearchQuery('');
      setSelectedStatus(null);
      setLocalLoadingTasks(false);
      const fallbackMonth = DEFAULT_DASHBOARD_MONTH;
      setSelectedMonth(fallbackMonth);
      setAvailableMonths(buildAvailableMonths(null, fallbackMonth));
      return;
    }

    const restoredMonth = getSavedMonthForUser(currentUid);
    setSelectedMonth(restoredMonth);
    setSelectedStatus(null);
    setAvailableMonths(buildAvailableMonths(currentUid, restoredMonth));
  }, [currentUid]);

  // Desktop-only direct repository subscriptions (Web/Android WebView uses shared FirestoreDataContext)
  useEffect(() => {
    if (sharedData.enabled || !currentUid) return;
    setLocalLoadingTasks(true);
    const unsubscribe = repo.subscribeTasks(
      currentUid,
      selectedMonth,
      (fetchedTasks) => {
        setLocalTasks(fetchedTasks);
        setLocalLoadingTasks(false);
      },
      (err) => {
        console.error('Failed to subscribe to tasks:', err);
        setLocalLoadingTasks(false);
      }
    );
    return () => unsubscribe();
  }, [sharedData.enabled, currentUid, selectedMonth, repo]);

  // Desktop-only accounts subscription
  useEffect(() => {
    if (sharedData.enabled || !currentUid) return;
    const unsubscribe = repo.subscribeAccounts(currentUid, (items) => {
      setLocalAccounts(items);
    });
    return () => unsubscribe();
  }, [sharedData.enabled, currentUid, repo]);

  // Desktop-only custom statuses subscription
  useEffect(() => {
    if (sharedData.enabled || !currentUid) return;
    const unsubscribe = repo.subscribeStatuses(currentUid, (items) => {
      setLocalStatuses(items);
    });
    return () => unsubscribe();
  }, [sharedData.enabled, currentUid, repo]);

  // Desktop-only categories subscription
  useEffect(() => {
    if (sharedData.enabled || !currentUid) return;
    const unsubscribe = repo.subscribeCategories(currentUid, (items) => {
      setLocalCategories(items);
    });
    return () => unsubscribe();
  }, [sharedData.enabled, currentUid, repo]);

  // Combined selectable status names (preserving order, case-insensitive deduplication, excluding removed options)
  const availableStatusNames = useMemo(() => {
    const custom = statuses.map((s) => s.statusName);
    return buildSelectableTaskStatuses([...DEFAULT_STATUSES, ...custom]);
  }, [statuses]);

  // Ensure all dashboard counts and cards are strictly scoped to the selected Month/Year
  const monthTasks = useMemo(() => {
    return tasks.filter((t) => matchesMonthFilter(t, selectedMonth));
  }, [tasks, selectedMonth]);

  // Filter selected-month tasks by Status filter and multi-field Search (never matching Month/Year)
  const filteredTasks = useMemo(() => {
    return filterTasks(monthTasks, searchQuery, selectedStatus, selectedMonth);
  }, [monthTasks, searchQuery, selectedStatus, selectedMonth]);

  const defaultMonth = DEFAULT_DASHBOARD_MONTH;
  const hasActiveSearch = searchQuery.trim().length > 0;
  const hasActiveStatusFilter = Boolean(selectedStatus);
  const hasClearableFilter = hasActiveSearch || hasActiveStatusFilter;
  const hasActiveMonthFilter = isMonthFilterActive(selectedMonth, defaultMonth);
  const hasActiveFilter = hasClearableFilter || hasActiveMonthFilter;

  const handleClearFilters = () => {
    const cleared = clearSearchAndStatusFilters({
      searchQuery,
      selectedStatus,
      selectedMonth,
    });
    setSelectedStatus(cleared.selectedStatus);
    setSearchQuery(cleared.searchQuery);
  };

  const resultCountLabel = useMemo(
    () =>
      formatTaskResultCountLabel(
        filteredTasks.length,
        searchQuery,
        selectedStatus,
        selectedMonth,
        defaultMonth
      ),
    [filteredTasks.length, searchQuery, selectedStatus, selectedMonth, defaultMonth]
  );

  const totalCount = monthTasks.length;
  const pendingCount = monthTasks.filter((t) => (t.status || '').toLowerCase() !== 'done').length;

  // Dynamically compute counts for all visible dashboard summary statuses in the selected month
  const statusCounts = useMemo(() => {
    const allStatusCounts = availableStatusNames.map((st) => {
      const count = monthTasks.filter(
        (t) => (t.status || '').toLowerCase().trim() === st.toLowerCase().trim()
      ).length;
      return { name: st, count };
    });
    return filterVisibleDashboardStatusCounts(allStatusCounts);
  }, [availableStatusNames, monthTasks]);

  const handleStatusChange = async (
    taskId: string,
    currentStatus: string,
    newStatus: string
  ) => {
    if (isRemovedTaskStatus(newStatus)) return;
    if (normalizeStatusKey(currentStatus) === normalizeStatusKey(newStatus)) return;

    if (requiresDoneStatusChangeConfirmation(currentStatus, newStatus)) {
      setDoneStatusError(null);
      setPendingDoneStatusChange({ taskId, newStatus });
      return;
    }

    try {
      if (!currentUser) return;
      await repo.quickUpdateTaskStatus(currentUser.uid, taskId, newStatus);
    } catch (err) {
      console.error('Failed to change status:', err);
    }
  };

  const handleCancelDoneStatusChange = () => {
    if (confirmingDoneStatus) return;
    setPendingDoneStatusChange(null);
    setDoneStatusError(null);
  };

  const handleConfirmDoneStatusChange = async () => {
    if (!pendingDoneStatusChange || confirmingDoneStatus || !currentUser) return;
    setConfirmingDoneStatus(true);
    setDoneStatusError(null);
    try {
      await repo.quickUpdateTaskStatus(
        currentUser.uid,
        pendingDoneStatusChange.taskId,
        pendingDoneStatusChange.newStatus
      );
      setPendingDoneStatusChange(null);
    } catch (err: any) {
      console.error('Failed to change status:', err);
      setDoneStatusError(err?.message || 'Failed to update task status. Please try again.');
    } finally {
      setConfirmingDoneStatus(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!taskToDelete) return;
    try {
      await repo.deleteTask(taskToDelete.id, selectedMonth, currentUser?.uid);
      setTaskToDelete(null);
    } catch (err) {
      console.error('Failed to delete task:', err);
    }
  };

  const handleSelectMonth = (month: string) => {
    setSelectedMonth(month);
    setSelectedStatus(null);
    saveMonthForUser(currentUser?.uid, month);
    setAvailableMonths((prev) => {
      if (prev.some((m) => m.toLowerCase() === month.toLowerCase())) return prev;
      return [month, ...prev];
    });
  };

  const handleAddMonth = (newMonth: string) => {
    saveCustomMonthForUser(currentUser?.uid, newMonth);
    handleSelectMonth(newMonth);
  };

  return (
    <div className="min-h-screen bg-gray-50 flex flex-col justify-between">
      <div>
        {/* Header matching corporate blue Android bar */}
        <AppHeader
          selectedMonth={selectedMonth}
          totalCount={totalCount}
          pendingCount={pendingCount}
          statusCounts={statusCounts}
          selectedStatus={selectedStatus}
          onSelectStatus={setSelectedStatus}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          resultCountLabel={resultCountLabel}
          filteredCount={filteredTasks.length}
          loadingTasks={loadingTasks}
          hasActiveFilter={hasActiveFilter}
          hasClearableFilter={hasClearableFilter}
          onClearFilters={handleClearFilters}
          onOpenMonthSelector={() => setShowMonthModal(true)}
          isMonthModalOpen={showMonthModal}
          onOpenExport={() => setShowExportModal(true)}
          onOpenStatusManager={() => setShowStatusModal(true)}
          onOpenAccountManager={() => setShowAccountModal(true)}
          onOpenCategoryManager={() => setShowCategoryModal(true)}
        />

        {/* Content Container with bottom padding for fixed footer & FAB */}
        <main
          className={`max-w-4xl mx-auto px-1.5 sm:px-4 pt-2 pb-20 sm:py-3.5 sm:pb-28 ${
            playInitialEntrance ? 'animate-dashboard-enter' : ''
          }`}
        >
          <AdvanceSettlementSummaryBanner />

          {loadingTasks ? (
            <div className="py-20 text-center">
              <div className="w-8 h-8 border-3 border-app-primary border-t-transparent rounded-full animate-spin mx-auto mb-2"></div>
              <p className="text-xs text-gray-500">Loading tasks for {selectedMonth}...</p>
            </div>
          ) : filteredTasks.length === 0 ? (
            <div className="bg-white rounded-xl border border-gray-200 p-10 text-center shadow-sm my-6">
              <div className="w-12 h-12 rounded-full bg-blue-50 text-app-primary flex items-center justify-center mx-auto mb-3">
                <Inbox className="w-6 h-6" />
              </div>
              <h3 className="text-base font-semibold text-gray-800">
                {hasClearableFilter
                  ? 'No matching tasks found'
                  : `No tasks found for ${selectedMonth}`}
              </h3>
              <p className="text-xs text-gray-500 mt-1 max-w-sm mx-auto">
                {hasClearableFilter
                  ? 'Try clearing the active status filter or adjusting your search terms.'
                  : 'Get started by creating a new task using the blue "+" button.'}
              </p>
              {hasClearableFilter ? (
                <button
                  type="button"
                  onClick={handleClearFilters}
                  className="mt-4 inline-flex items-center space-x-1.5 px-4 py-2 bg-blue-50 hover:bg-blue-100 text-app-primary text-xs font-semibold rounded-lg border border-blue-200 transition-colors"
                >
                  <span>Show All Tasks</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => navigate('/tasks/new', { state: { month: selectedMonth } })}
                  className="mt-4 inline-flex items-center space-x-1.5 px-4 py-2 bg-app-primary hover:bg-app-dark-blue text-white text-xs font-semibold rounded-lg shadow-sm transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  <span>Add First Task</span>
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-1.5 sm:space-y-2.5">
              {filteredTasks.map((task, index) => (
                <TaskCard
                  key={task.id || `${task.taskNumber}-${index}`}
                  task={task}
                  serialNumber={task.taskNumber}
                  availableStatuses={availableStatusNames}
                  animateEntrance={playInitialEntrance}
                  entranceDelayMs={playInitialEntrance ? Math.min(index, 8) * 24 : 0}
                  onCardClick={() => navigate(`/tasks/${task.id}`, { state: { task } })}
                  onStatusChange={(newStatus) =>
                    handleStatusChange(task.id, task.status, newStatus)
                  }
                  onDeleteClick={() => setTaskToDelete(task)}
                />
              ))}
            </div>
          )}
        </main>
      </div>

      {/* Floating Add Task Button (FAB) matching Android, raised above fixed footer */}
      <div className="fixed right-5 bottom-14 z-30">
        <button
          type="button"
          onClick={() => navigate('/tasks/new', { state: { month: selectedMonth } })}
          className="w-14 h-14 rounded-full bg-app-primary hover:bg-app-dark-blue text-white shadow-xl flex items-center justify-center transition-transform hover:scale-105 active:scale-95"
          title="Add New Task"
        >
          <Plus className="w-7 h-7" />
        </button>
      </div>

      {/* Permanently fixed Footer */}
      <DeveloperFooter />

      {/* Modals */}
      <MonthSelectorModal
        isOpen={showMonthModal}
        selectedMonth={selectedMonth}
        availableMonths={availableMonths}
        onSelectMonth={handleSelectMonth}
        onAddMonth={handleAddMonth}
        onClose={() => setShowMonthModal(false)}
      />

      <StatusManagerModal
        isOpen={showStatusModal}
        statuses={statuses}
        onAddStatus={async (name) => {
          if (currentUser) await repo.addStatus(currentUser.uid, name, false);
        }}
        onRemoveStatus={async (id) => {
          if (currentUser) await repo.deleteStatus(currentUser.uid, id);
        }}
        onClose={() => setShowStatusModal(false)}
      />

      <AccountManagerModal
        isOpen={showAccountModal}
        accounts={accounts}
        onAddAccount={async (name, code) => {
          if (currentUser) await repo.addAccount(currentUser.uid, name, code);
        }}
        onUpdateAccount={async (id, name, code) => {
          if (currentUser) await repo.updateAccount(currentUser.uid, id, { accountName: name, accountCode: code });
        }}
        onDeleteAccount={async (id) => {
          if (currentUser) await repo.deleteAccount(currentUser.uid, id);
        }}
        onClose={() => setShowAccountModal(false)}
      />

      <CategoryManagerModal
        isOpen={showCategoryModal}
        categories={categories}
        onAddCategory={async (name) => {
          if (currentUser) await repo.addCategory(currentUser.uid, name);
        }}
        onEditCategory={async (id, name) => {
          if (currentUser) await repo.updateCategory(currentUser.uid, id, name);
        }}
        onDeleteCategory={async (id) => {
          if (currentUser) await repo.deleteCategory(currentUser.uid, id);
        }}
        onClose={() => setShowCategoryModal(false)}
      />

      <ExportModal
        isOpen={showExportModal}
        currentMonth={selectedMonth}
        tasks={filteredTasks}
        onClose={() => setShowExportModal(false)}
      />

      <ConfirmDeleteModal
        isOpen={!!taskToDelete}
        title="Delete Task"
        message={`Are you sure you want to delete Task #${taskToDelete?.taskNumber}: "${taskToDelete?.description}"? This action cannot be undone.`}
        confirmText="Delete Task"
        onConfirm={handleConfirmDelete}
        onCancel={() => setTaskToDelete(null)}
      />

      <DoneStatusConfirmDialog
        isOpen={!!pendingDoneStatusChange}
        isSubmitting={confirmingDoneStatus}
        errorMessage={doneStatusError}
        onCancel={handleCancelDoneStatusChange}
        onConfirm={handleConfirmDoneStatusChange}
      />

      {isDesktop && (
        <ConflictResolutionModal
          isOpen={isConflictModalOpen}
          conflicts={syncSnapshot.openConflicts}
          onResolve={resolveConflict}
          onClose={closeConflictModal}
        />
      )}
    </div>
  );
};
