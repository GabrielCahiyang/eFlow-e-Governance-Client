import type { DepartmentBudgetBundle, PettyCashRequest, TaskCashBlocker } from "../types";
import type { WorkflowActiveEntityState } from "../../workflows/types";
import { isCalendarDate } from "../../../shared/calendarDates";
import { formatManilaDate } from "../../../shared/calendarDisplay";
import { isAdminRole } from "../../../shared/roles";
import { getPhilippineCalendarDate, isLiquidationLate } from "./cashWorkflowRules";

function toManilaCalendarDate(value: string): string {
  const trimmed = value.trim();
  if (isCalendarDate(trimmed)) return trimmed;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? getPhilippineCalendarDate(new Date(parsed)) : trimmed;
}

// Terminal requests no longer need to appear in Cash clearance.
export const CASH_COMPLETION_TERMINAL_STATES = ["settled", "rejected", "cancelled"] as const;

export function isCashCompletionError(error: unknown): boolean {
  return error instanceof Error && /settle all (task and subtask|released or reserved) cash before approving/i.test(error.message);
}

/** An approved staffing escalation only clears the task approval gate. */
export function isTaskCashApprovalBlocked({ request, liquidation, settlement }: TaskCashBlocker): boolean {
  return !(request.status === "pending_department_settlement" &&
    liquidation?.status === "pending_department_settlement" &&
    settlement?.headApproved &&
    (!isLiquidationLate(request, liquidation) || liquidation.departmentDecidedAt));
}

type ClearanceData = Pick<DepartmentBudgetBundle, "requests" | "releases" | "liquidations" | "allocationLines">;

export function getTaskCashBlockers(
  taskId: string,
  data: ClearanceData,
  fiscalYears: Map<string, number> = new Map(),
  today = getPhilippineCalendarDate(),
  workflowStates?: Record<string, WorkflowActiveEntityState>,
): TaskCashBlocker[] {
  const todayManila = toManilaCalendarDate(today);
  return data.requests
    .filter((request) => request.taskId === taskId && !CASH_COMPLETION_TERMINAL_STATES.some((status) => status === request.status))
    .map((request) => {
      const wfState = workflowStates?.[request.id] ?? null;
      const requester = request.requesterName || `Requester (${request.requesterId})`;
      const recipient = request.cashRecipientName || request.requesterName || "Cash recipient";
      const leader = request.taskLeaderName ? `${request.taskLeaderName} (Task Leader)` : "Task Leader";
      const line = data.allocationLines.find((item) => item.id === request.allocationLineId);
      const liquidation = data.liquidations.filter((item) => item.requestId === request.id)
        .sort((a, b) => b.version - a.version)[0];
      const scheduled = data.releases.filter((item) => item.requestId === request.id && item.status === "scheduled")
        .sort((a, b) => toManilaCalendarDate(a.scheduledDate).localeCompare(toManilaCalendarDate(b.scheduledDate)));
      const unacknowledged = data.releases.some((item) => item.requestId === request.id && item.status === "released" && !item.acknowledgedAt);
      const fundingLocation = `${request.subtaskId ? "Subtask" : "Task"} details → Funding activity`;
      const blocker: TaskCashBlocker = {
        request, fiscalYear: fiscalYears.get(request.fiscalBudgetId), liquidation,
        sourceLabel: line ? [line.category, line.particular, line.fundSource].filter(Boolean).join(" · ") : undefined,
        stage: request.status.replace(/_/g, " "), owner: wfState?.targetRoleLabel || "Head",
        nextStep: "Check this request's funding record with the assigned approver; its current state still prevents task completion.",
        location: fundingLocation,
      };
      const review = (role: "leader" | "department", recordId: string, location: string) => {
        blocker.reviewTarget = { role, recordId };
        blocker.location = `Reviews → Budget → ${location}`;
      };
      const applyLiveWorkflowApprovalBlocker = () => {
        if (!wfState?.nodeLabel) return false;
        const quorum =
          wfState.approvalPolicy === "all_in_scope" && wfState.approvalsRequired > 1
            ? ` (${wfState.approvalsRecorded} of ${wfState.approvalsRequired} approved)`
            : "";
        Object.assign(blocker, {
          stage: `Awaiting ${wfState.nodeLabel}`,
          owner: wfState.targetRoleLabel || "Assigned approver",
          nextStep: `Waiting on ${wfState.nodeLabel}${wfState.targetRoleLabel ? ` (${wfState.targetRoleLabel})` : ""}${quorum}. Approve or return the cash request; if no longer needed, the requester can cancel it.`,
        });
        review(
          request.status === "pending_leader_review" && wfState.targetRoleKey === "task_lead"
            ? "leader"
            : "department",
          request.id,
          "Task-linked cash requests",
        );
        if (wfState.targetRoleKey === "accounting_staff") {
          blocker.location = "Accounting → Releases & Verification";
        }
        return true;
      };
      switch (request.status) {
        case "draft":
          Object.assign(blocker, { stage: "Unfinished cash request", owner: requester, nextStep: "Finish the request, or cancel it if the cash is no longer needed." });
          break;
        case "pending_leader_review":
          if (!applyLiveWorkflowApprovalBlocker()) {
            Object.assign(blocker, { stage: "Awaiting operational endorsement", owner: leader, nextStep: "Endorse the cash request or return it for correction. No cash has been settled yet." });
            review("leader", request.id, "Task-linked cash requests");
          }
          break;
        case "pending":
        case "pending_department_approval":
          if (!applyLiveWorkflowApprovalBlocker()) {
            Object.assign(blocker, { stage: "Awaiting fiscal authorization", nextStep: "Authorize the cash request or return it for correction. If no longer needed, the requester can cancel it." });
            if (request.status === "pending_department_approval") review("department", request.id, "Task-linked cash requests");
          }
          break;
        case "leader_changes_requested":
        case "department_changes_requested":
          Object.assign(blocker, { stage: "Cash request needs correction", owner: requester, nextStep: "Correct and resubmit the cash request, or cancel it if no longer needed. This is an open request, not settled spending." });
          break;
        case "approved":
        case "scheduled_for_release":
        case "partially_released": {
          const nextScheduled = scheduled[0];
          const nextScheduledLabel = nextScheduled
            ? formatManilaDate(nextScheduled.scheduledDate, nextScheduled.scheduledDate)
            : "";
          Object.assign(blocker, {
            stage: request.status === "partially_released" ? "Cash only partially released" : "Awaiting cash release", owner: "Accounting Staff",
            nextStep: nextScheduled
              ? `Record the ${nextScheduledLabel} cash release${scheduled.length > 1 ? " and remaining scheduled releases" : ""}. The recipient must then submit receipts and any unused cash for settlement.`
              : "Check the cash release schedule with Accounting Staff. Released cash must then be supported by receipts and any unused cash returned for settlement.",
            location: "Office Budget → Releases & Settlement",
          });
          if (nextScheduled && toManilaCalendarDate(nextScheduled.scheduledDate) <= todayManila) {
            review("department", nextScheduled.id, "Cash releases due");
          }
          break;
        }
        case "released":
        case "liquidation_draft":
        case "overdue_liquidation":
        case "changes_requested":
          Object.assign(blocker, {
            stage: request.status === "changes_requested" ? "Receipts need correction" : request.status === "overdue_liquidation" ? "Receipts overdue" : "Awaiting receipts and return",
            owner: recipient,
            nextStep: `${unacknowledged ? "Acknowledge receipt of the released cash. " : ""}${request.status === "changes_requested" ? "Correct and resubmit the receipt package" : "Upload receipts and submit the liquidation"}, including any unused cash to return. It must then be reviewed and settled.`,
          });
          break;
        case "pending_leader_liquidation_review":
          Object.assign(blocker, { stage: "Receipts awaiting Task Leader review", owner: leader, nextStep: "Review and endorse the receipt package so Accounting Staff can settle the cash." });
          blocker.location = "Reviews → Budget → Receipt liquidations";
          if (liquidation?.status === "pending_leader_review") review("leader", liquidation.id, "Receipt liquidations");
          break;
        case "liquidation_submitted":
        case "pending_department_settlement":
          Object.assign(blocker, { stage: "Awaiting final cash settlement", owner: isLiquidationLate(request,liquidation) && !liquidation?.departmentDecidedAt ? "Head" : "Accounting Staff", nextStep: "Accounting verifies the receipts and unused cash. Late packages need independent Head authorization before settlement. Approving work evidence does not settle this cash." });
          blocker.location = "Reviews → Budget → Receipt liquidations";
          if (liquidation?.status === "pending_department_settlement") review("department", liquidation.id, "Receipt liquidations");
          break;
        case "expired":
          Object.assign(blocker, { stage: "Expired request still blocks completion", owner: "Head / system administrator", nextStep: "Reconcile this expired request with the system administrator. The current database completion rule still treats it as open; do not release cash just to clear this error." });
          break;
      }
      return blocker;
    });
}

export function canOpenCashBlockerReview(
  blocker: TaskCashBlocker,
  userId?: string,
  role?: string,
  options?: {
    can?: (permission: string) => boolean;
    workflowState?: WorkflowActiveEntityState | null;
  },
): boolean {
  if (!userId || !blocker.reviewTarget || !blocker.fiscalYear || isAdminRole(role)) return false;
  const request: PettyCashRequest = blocker.request;
  // Navigation mirrors existing queue visibility; the decision RPC / workflow token remains the authority.
  if (blocker.reviewTarget.recordId === blocker.liquidation?.id) {
    if (userId === request.cashRecipientId || userId === request.requesterId) return false;
  } else if (blocker.reviewTarget.recordId === request.id && userId === request.requesterId) {
    return false;
  }
  if (blocker.reviewTarget.recordId === request.id && options?.workflowState) {
    return Boolean(options.workflowState.canAct && options.workflowState.tokenId);
  }
  if (blocker.reviewTarget.role === "leader") return request.taskLeaderId === userId;
  if (blocker.reviewTarget.recordId === blocker.liquidation?.id) {
    const canSettle =
      typeof options?.can === "function"
        ? options.can("accounting.settle_liquidation")
        : role === "accounting_staff";
    const canHeadEscalation =
      (role === "head" ||
        (typeof options?.can === "function" && options.can("navigation.department_budgets"))) &&
      Boolean(
        blocker.settlement?.headNotified ||
          blocker.settlement?.headApproved ||
          (isLiquidationLate(request, blocker.liquidation) && !blocker.liquidation.departmentDecidedAt),
      );
    return canSettle || canHeadEscalation;
  }
  if (blocker.reviewTarget.recordId !== request.id) {
    return typeof options?.can === "function"
      ? options.can("accounting.release_cash")
      : role === "accounting_staff";
  }
  if (typeof options?.can === "function") {
    return (
      options.can("accounting.release_cash") ||
      options.can("navigation.department_budgets") ||
      options.can("navigation.accounting_overview") ||
      role === "head"
    );
  }
  return role === "head" || role === "accounting_staff";
}
