import React, { useState, useRef, useEffect } from 'react';
import { Building2, ChevronDown, Trash2, Edit3, AlertTriangle } from 'lucide-react';
import { TaskItem, Priority } from '../types';
import { getStatusColor } from '../utils/statusColors';
import { formatOptionalNumericText, sanitizeOptionalFieldForInput } from '../utils/purchaseAmount';
import { useAdvanceSettlement } from '../context/AdvanceSettlementContext';
import { evaluateAdvanceSettlement } from '../utils/advanceSettlement';

export { getStatusColor };

interface TaskCardProps {
  task: TaskItem;
  serialNumber?: number;
  availableStatuses: string[];
  onCardClick: () => void;
  onStatusChange: (newStatus: string) => void;
  onDeleteClick?: () => void;
  animateEntrance?: boolean;
  entranceDelayMs?: number;
}

export const TaskCard: React.FC<TaskCardProps> = ({
  task,
  serialNumber,
  availableStatuses,
  onCardClick,
  onStatusChange,
  onDeleteClick,
  animateEntrance = false,
  entranceDelayMs = 0,
}) => {
  const [statusDropdownOpen, setStatusDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setStatusDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const formattedAmount = task.amount
    ? task.amount.toLowerCase().endsWith('tk')
      ? task.amount
      : `${task.amount} TK`
    : '0 TK';

  const purchasedAmountValue = formatOptionalNumericText(
    sanitizeOptionalFieldForInput(task.purchasedAmount)
  );
  const trimmedSupplierName = (task.supplierName || '').trim();

  const statusColors = getStatusColor(task.status);
  const { isEnabled: isSettlementEnabled, nowMs } = useAdvanceSettlement();
  const settlementInfo = isSettlementEnabled
    ? evaluateAdvanceSettlement(task, nowMs)
    : null;
  const isDangerCard = Boolean(settlementInfo?.isDanger);

  return (
    <div
      onClick={onCardClick}
      data-advance-severity={
        settlementInfo?.isEligible ? settlementInfo.severity : undefined
      }
      style={
        animateEntrance && entranceDelayMs > 0
          ? { animationDelay: `${entranceDelayMs}ms` }
          : undefined
      }
      className={`task-card-interactive group relative rounded-lg border cursor-pointer p-3 sm:p-3.5 select-none ${
        isDangerCard
          ? 'bg-red-50/90 border-red-400 hover:border-red-600 ring-1 ring-red-200/80'
          : 'bg-white border-app-border hover:border-blue-400'
      } ${animateEntrance ? 'animate-card-enter' : ''}`}
    >
      {/* Row 1: Task Title & Priority Badge */}
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-[14.5px] font-bold text-gray-900 truncate flex-1 leading-snug">
          {serialNumber !== undefined ? serialNumber : task.taskNumber}. {task.description}
        </h4>

        <div className="flex items-center space-x-2 flex-shrink-0">
          <PriorityBadge priority={task.priority} />
        </div>
      </div>

      {/* Row 2: Amount | Payment Mode | Purchased Amount (TK) | Supplier Name & Completion Date */}
      <div className="flex items-center justify-between gap-2 text-[13px] text-gray-600 my-1.5">
        <div className="flex items-center flex-wrap gap-x-1.5 gap-y-0.5 min-w-0 flex-1">
          <span>
            <span>Amount: </span>
            <span className="font-semibold text-gray-800">{formattedAmount}</span>
          </span>
          <span className="text-gray-400">|</span>
          <span>{task.paymentMode || 'Cash'}</span>
          {purchasedAmountValue && (
            <>
              <span className="text-gray-400">|</span>
              <span>
                <span>Purchased Amount (TK): </span>
                <span className="font-semibold text-gray-800">{purchasedAmountValue}</span>
              </span>
            </>
          )}
          {trimmedSupplierName && (
            <>
              <span className="text-gray-400">|</span>
              <span className="break-words">
                <span>Supplier Name: </span>
                <span className="font-semibold text-gray-800">{trimmedSupplierName}</span>
              </span>
            </>
          )}
        </div>

        {task.expectedDate && (
          <span
            title="Completion Date"
            aria-label={`Completion Date: ${task.expectedDate}`}
            className="text-[11px] text-gray-500 hidden sm:inline-block flex-shrink-0"
          >
            📅 {task.expectedDate}
          </span>
        )}
      </div>

      {/* Advance Settlement Countdown / Danger Indicator (Advance Done & Payment Approval Ready only) */}
      {settlementInfo?.isEligible && (
        <div
          data-testid={`task-advance-settlement-${task.id}`}
          className="my-1.5 flex items-center flex-wrap gap-1.5"
        >
          {settlementInfo.hasValidAdvanceDoneDate && settlementInfo.displayText ? (
            <span
              className={`inline-flex items-center gap-1.5 text-[11.5px] font-semibold px-2 py-0.5 rounded-md border max-w-full ${
                settlementInfo.isDanger
                  ? 'bg-red-100 text-red-900 border-red-300'
                  : 'bg-slate-50 text-slate-700 border-slate-200'
              }`}
            >
              {settlementInfo.isDanger && (
                <AlertTriangle
                  data-testid={`task-advance-danger-icon-${task.id}`}
                  className="w-3.5 h-3.5 text-red-600 flex-shrink-0"
                  aria-label={settlementInfo.isOverdue ? 'Overdue advance warning' : 'Urgent advance warning'}
                />
              )}
              <span className="break-words">{settlementInfo.displayText}</span>
              {settlementInfo.isOverdue && (
                <span
                  data-testid={`task-advance-overdue-badge-${task.id}`}
                  className="ml-0.5 text-[9.5px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-red-700 text-white leading-none flex-shrink-0"
                >
                  Overdue
                </span>
              )}
            </span>
          ) : settlementInfo.isLegacyMissingDate ? (
            <span
              data-testid={`task-advance-legacy-missing-${task.id}`}
              className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-md border bg-amber-50 text-amber-800 border-amber-200"
            >
              <span>Advance Done date not recorded (legacy task)</span>
            </span>
          ) : null}
        </div>
      )}

      {/* Row 3: Unit Chip, Account info & Status Pill */}
      <div
        className={`flex items-center justify-between gap-2 mt-2 pt-1 border-t ${
          isDangerCard ? 'border-red-200/80' : 'border-gray-100'
        }`}
      >
        <div className="flex items-center space-x-1.5 flex-wrap gap-y-1">
          {/* Unit chip */}
          <div className="inline-flex items-center space-x-1 bg-unit-bg text-unit-text text-[11.5px] font-medium px-2 py-0.5 rounded">
            <Building2 className="w-3.5 h-3.5" />
            <span>{task.category ? `${task.unit || 'Unit-1'} • ${task.category}` : (task.unit || 'Unit-1')}</span>
          </div>

          {/* Account Code mini badge */}
          {task.accountCode && (
            <span className="text-[10.5px] text-gray-500 font-mono hidden md:inline-block">
              {task.accountCode}
            </span>
          )}
        </div>

        {/* Status Pill with interactive quick dropdown */}
        <div className="flex items-center space-x-2">
          <div className="relative" ref={dropdownRef}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setStatusDropdownOpen(!statusDropdownOpen);
              }}
              style={{
                backgroundColor: statusColors.bg,
                color: statusColors.text,
                borderColor: statusColors.border,
              }}
              className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-full text-xs font-semibold border transition-transform hover:scale-[1.02]"
            >
              <span
                className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                style={{ backgroundColor: statusColors.dot }}
                aria-hidden="true"
              />
              <span>{task.status || 'Draft Ready'}</span>
              <ChevronDown className="w-3 h-3 opacity-75" />
            </button>

            {statusDropdownOpen && (
              <div
                className="absolute right-0 bottom-full mb-1 sm:bottom-auto sm:top-full sm:mt-1 w-48 bg-white rounded-lg shadow-xl border border-gray-200 py-1 z-30 animate-fadeIn max-h-60 overflow-y-auto"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="px-2.5 py-1 text-[10px] font-bold text-gray-400 uppercase tracking-wider">
                  Update Status
                </div>
                {availableStatuses.map((opt) => {
                  const optColors = getStatusColor(opt);
                  const isCurrent = opt.toLowerCase().trim() === (task.status || '').toLowerCase().trim();
                  return (
                    <button
                      key={opt}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onStatusChange(opt);
                        setStatusDropdownOpen(false);
                      }}
                      className={`w-full text-left px-2.5 py-1.5 text-xs transition-colors flex items-center justify-between gap-2 ${
                        isCurrent ? 'bg-gray-50 font-bold' : 'hover:bg-gray-50'
                      }`}
                    >
                      <span
                        style={{
                          backgroundColor: optColors.bg,
                          color: optColors.text,
                          borderColor: optColors.border,
                        }}
                        className="inline-flex items-center space-x-1.5 px-2 py-0.5 rounded-full text-[11px] font-semibold border truncate"
                      >
                        <span
                          className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                          style={{ backgroundColor: optColors.dot }}
                          aria-hidden="true"
                        />
                        <span className="truncate">{opt}</span>
                      </span>
                      {isCurrent && (
                        <span
                          className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                          style={{ backgroundColor: optColors.dot }}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Quick Edit & Delete icons on hover/mobile */}
          <div className="flex items-center space-x-0.5 opacity-80 group-hover:opacity-100 transition-opacity">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onCardClick();
              }}
              title="Edit Task"
              className="p-1 text-gray-400 hover:text-app-primary hover:bg-blue-50 rounded"
            >
              <Edit3 className="w-3.5 h-3.5" />
            </button>
            {onDeleteClick && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteClick();
                }}
                title="Delete Task"
                className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export const PriorityBadge: React.FC<{ priority: Priority | string }> = ({ priority }) => {
  const norm = (priority || '').toLowerCase();
  let dotBg = '#FB8C00';
  let label = 'Med';

  if (norm === 'high') {
    dotBg = '#E53935';
    label = 'High';
  } else if (norm === 'low') {
    dotBg = '#43A047';
    label = 'Low';
  }

  return (
    <div className="inline-flex items-center space-x-1.5">
      <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ backgroundColor: dotBg }}></span>
      <span className="text-xs font-semibold text-gray-700">{label}</span>
    </div>
  );
};
