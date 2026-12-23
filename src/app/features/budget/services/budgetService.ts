import {budgetReportRead} from './budgetReportReads';
import { supabase } from "../../../../lib/supabase";
import type { AccountingAccount, BudgetLineInput, DepartmentBudgetBundle, GeneralJournalEntry, JournalAdjustmentLineInput, ReceiptDraft, SubtaskAllocationContext, TaskFundingContext } from "../types";
import { mapAdjustment, mapAllocation, mapAllocationLine, mapBudgetLine, mapBudgetSummary, mapCommitment, mapLedger, mapLiquidation, mapReceipt, mapRelease, mapRequest } from "./budgetMappers";
import { assertCashNeededByIsCurrentOrFuture } from "../selectors/cashWorkflowRules";
import { fetchBudgetSections } from "./budgetSectionService";
import { mapTaskCashPools } from "./workCashAssignmentService";
import {liquidationInputError} from '../validation/financialValidation';
import { assertActionActor } from '../../../shared/actionActor';
import { registerAuthCacheReset } from '../../../shared/authCacheReset';
import { toCentavos } from '../../../shared/currency';
import { compressImageFile } from '../../../shared/imageCompression';
import { isCommandId } from '../../../shared/pendingActionStore';

const throwIf = (error: { message: string; code?: string } | null) => { if (error) throw Object.assign(new Error(error.message), { code: error.code }); };

export async function fetchDepartmentFiscalYears(orgId: string) {
  const { data, error } = await supabase.from("department_fiscal_budgets")
    .select("fiscal_year,status,approved_amount")
    .eq("org_id", orgId)
    .order("fiscal_year", { ascending: false });
  throwIf(error);
  return (data || []).map((row) => ({
    year: Number(row.fiscal_year),
    status: String(row.status),
    amount: Number(row.approved_amount || 0),
  }));
}

export async function fetchDepartmentBudgetBundle(orgId: string, fiscalYear: number): Promise<DepartmentBudgetBundle> {
  const summaryResult = await supabase.rpc("department_budget_summary", { p_org_id: orgId, p_fiscal_year: fiscalYear });
  if (summaryResult.error) {
    if (/not found|schema cache/i.test(summaryResult.error.message)) throw new Error("Apply the office budget migration, then refresh this page.");
    throw Object.assign(new Error(summaryResult.error.message), { code: summaryResult.error.code, status: summaryResult.status });
  }
  if(summaryResult.data&&(Array.isArray(summaryResult.data)||!summaryResult.data.id||!summaryResult.data.orgId))throw new Error('Office financial scope could not be verified. Retry budget facts.');
  const summary = summaryResult.data ? mapBudgetSummary(summaryResult.data as Record<string, unknown>) : null;
  const sectionData = await fetchBudgetSections(orgId, fiscalYear);
  if (!summary) return { ...sectionData, summary: null, lines: [], commitments: [], allocations: [], allocationLines: [], requests: [], requestAttachments: [], releases: [], liquidations: [], ledger: [], adjustments: [] };
  const [linesResult, commitmentsResult, requestsResult, ledgerResult, adjustmentsResult] = await Promise.all([
    budgetReportRead(()=>supabase.from("department_budget_lines").select("*",{count:"exact"}).eq("fiscal_budget_id", summary.id).order("position").order("id",{ascending:true}), undefined, "position", true),
    budgetReportRead(()=>supabase.from("budget_commitments").select("*",{count:"exact"}).eq("fiscal_budget_id", summary.id).order("created_at", { ascending: false }).order("id",{ascending:true}), undefined, "created_at", false),
    budgetReportRead(()=>supabase.from("petty_cash_requests").select("*",{count:"exact"}).eq("fiscal_budget_id", summary.id).order("created_at", { ascending: false }).order("id",{ascending:true}), undefined, "created_at", false),
    supabase.from("budget_ledger_entries").select("*", { count: "exact" }).eq("fiscal_budget_id", summary.id).order("created_at", { ascending: false }).order("id", { ascending: true }).range(0, 9),
    budgetReportRead(()=>supabase.from("department_budget_adjustments").select("*",{count:"exact"}).eq("fiscal_budget_id", summary.id).order("created_at", { ascending: false }).order("id",{ascending:true}), undefined, "created_at", false),
  ]);
  [linesResult.error, commitmentsResult.error, requestsResult.error, ledgerResult.error].forEach(throwIf);
  if (adjustmentsResult.error && !isMissingSchemaObject(adjustmentsResult.error.message)) throwIf(adjustmentsResult.error);
  const commitments = (commitmentsResult.data || []).map((row) => mapCommitment(row as Record<string, unknown>));
  const commitmentIds = commitments.map((item) => item.id);
  const requestRows = (requestsResult.data || []) as Array<Record<string, unknown>>;
  const profileIds = uniqueIds(requestRows.flatMap((row) => [row.requester_id, row.task_leader_id, row.cash_recipient_id]));
  const taskIds = uniqueIds(requestRows.map((row) => row.task_id));
  const subtaskIds = uniqueIds(requestRows.map((row) => row.subtask_id));
  const [profilesResult, tasksResult, requestSubtasksResult] = await Promise.all([
    profileIds.length ? budgetReportRead(selected=>supabase.from("profiles").select("id,full_name,role",{count:"exact"}).in("id", selected).order("id",{ascending:true}), profileIds) : Promise.resolve({ data: [], error: null }),
    taskIds.length ? budgetReportRead(selected=>supabase.from("tasks").select("id,title",{count:"exact"}).in("id", selected).order("id",{ascending:true}), taskIds) : Promise.resolve({ data: [], error: null }),
    subtaskIds.length ? budgetReportRead(selected=>supabase.from("subtasks").select("id,title",{count:"exact"}).in("id", selected).order("id",{ascending:true}), subtaskIds) : Promise.resolve({ data: [], error: null }),
  ]);
  throwIf(profilesResult.error); throwIf(tasksResult.error); throwIf(requestSubtasksResult.error);
  const profileById = rowMap(profilesResult.data || []);
  const taskById = rowMap(tasksResult.data || []);
  const requestSubtaskById = rowMap(requestSubtasksResult.data || []);
  // Accounting may read the funding record without operational task access.
  // Direct-work commitments already carry the authorized work title; proposal
  // titles can span several tasks and must never masquerade as a task name.
  const directWorkByCommitment = new Map((commitmentsResult.data || [])
    .filter(row => row.funding_kind === "direct_work" && row.title)
    .map(row => [String(row.id), { title: String(row.title) }]));
  const requests = requestRows.map((row) => mapRequest({
    ...row,
    requester: profileById.get(String(row.requester_id || "")),
    task_leader: profileById.get(String(row.task_leader_id || "")),
    cash_recipient: profileById.get(String(row.cash_recipient_id || "")),
    task: taskById.get(String(row.task_id || "")) ?? directWorkByCommitment.get(String(row.commitment_id || "")),
    subtask: requestSubtaskById.get(String(row.subtask_id || "")),
  }));
  const requestIds = requests.map((item) => item.id);
  const [allocationsResult, liquidationsResult, releasesResult, requestAttachmentsResult] = await Promise.all([
    commitmentIds.length ? budgetReportRead(selected=>supabase.from("work_budget_allocations").select("*",{count:"exact"}).in("commitment_id", selected).order("requested_at", { ascending: false }).order("id",{ascending:true}), commitmentIds, "requested_at", false) : Promise.resolve({ data: [], error: null }),
    requestIds.length ? budgetReportRead(selected=>supabase.from("petty_cash_liquidations").select("*",{count:"exact"}).in("request_id", selected).order("submitted_at", { ascending: false }).order("id",{ascending:true}), requestIds, "submitted_at", false) : Promise.resolve({ data: [], error: null }),
    requestIds.length ? budgetReportRead(selected=>supabase.from("petty_cash_releases").select("*",{count:"exact"}).in("request_id", selected).order("scheduled_date", { ascending: false }).order("id",{ascending:true}), requestIds, "scheduled_date", false) : Promise.resolve({ data: [], error: null }),
    requestIds.length ? budgetReportRead(selected=>supabase.from("petty_cash_request_attachments").select("*",{count:"exact"}).in("request_id", selected).order("created_at", { ascending: false }).order("id",{ascending:true}), requestIds, "created_at", false) : Promise.resolve({ data: [], error: null }),
  ]);
  throwIf(allocationsResult.error); throwIf(liquidationsResult.error); throwIf(releasesResult.error);
  if (requestAttachmentsResult.error && !isMissingSchemaObject(requestAttachmentsResult.error.message)) throwIf(requestAttachmentsResult.error);
  const allocationRows = (allocationsResult.data || []) as Array<Record<string, unknown>>;
  const allocationSubtaskIds = uniqueIds(allocationRows.map((row) => row.subtask_id));
  const allocationSubtasksResult = allocationSubtaskIds.length
    ? await budgetReportRead(selected=>supabase.from("subtasks").select("id,title,assigned_to_ids",{count:"exact"}).in("id", selected).order("id",{ascending:true}), allocationSubtaskIds)
    : { data: [], error: null };
  throwIf(allocationSubtasksResult.error);
  const allocationSubtaskById = rowMap(allocationSubtasksResult.data || []);
  const allocations = allocationRows.map((row) => mapAllocation({
    ...row,
    subtask: allocationSubtaskById.get(String(row.subtask_id || "")),
  }));
  const allocationIds = allocations.map((item) => item.id);
  const allocationLinesResult = allocationIds.length
    ? await budgetReportRead(selected=>supabase.from("work_budget_allocation_lines").select("*",{count:"exact"}).in("allocation_id", selected).order("position").order("id",{ascending:true}), allocationIds, "position", true)
    : { data: [], error: null };
  throwIf(allocationLinesResult.error);
  const liquidationRows = liquidationsResult.data || [];
  const liquidationIds = liquidationRows.map((row) => String((row as Record<string, unknown>).id));
  const receiptsResult = liquidationIds.length
    ? await budgetReportRead(selected=>supabase.from("petty_cash_receipts").select("*",{count:"exact"}).in("liquidation_id", selected).order("id",{ascending:true}), liquidationIds)
    : { data: [], error: null };
  throwIf(receiptsResult.error);
  const receiptIds = (receiptsResult.data || []).map(r=>String(r.id));
  const [cashLinesResult,itemsResult] = await Promise.all([
    requestIds.length ? budgetReportRead(selected => supabase.from("petty_cash_request_lines").select("*", { count: "exact" }).in("request_id", selected).order("request_id", { ascending: true }).order("allocation_line_id", { ascending: true }), requestIds) : Promise.resolve({data:[],error:null}),
    receiptIds.length ? budgetReportRead(selected => supabase.from("petty_cash_receipt_items").select("*", { count: "exact" }).in("receipt_id", selected).order("position").order("id", { ascending: true }), receiptIds, "position", true) : Promise.resolve({data:[],error:null}),
  ]);
  // Missing item tables remain compatible with pre-itemized deployments. Once
  // the server advertises that capability, every itemized source must load
  // completely; a missing or partially read table cannot become an empty report.
  for (const result of [cashLinesResult, itemsResult]) {
    if (result.error && (sectionData.itemizedCashAvailable || !isMissingSchemaObject(result.error.message))) throwIf(result.error);
  }
  requests.forEach(r=>{r.fundingLines=(cashLinesResult.data||[]).filter(l=>l.request_id===r.id).map(l=>({allocationLineId:String(l.allocation_line_id),amount:Number(l.amount),sourceName:String((allocationLinesResult.data||[]).find(s=>s.id===l.allocation_line_id)?.category||"Approved source")}));});
  const receipts = (receiptsResult.data || []).map(row=>({...mapReceipt(row as Record<string,unknown>),items:(itemsResult.data||[]).filter(i=>i.receipt_id===row.id).map(i=>({id:String(i.id),allocationLineId:String(i.allocation_line_id),quantity:Number(i.quantity),unit:String(i.unit),particular:String(i.particular),purpose:String(i.purpose),amount:Number(i.amount),accountName:String(i.account_name),accountLabel:i.account_label?String(i.account_label):undefined}))}));
  return {
    ...sectionData,
    summary,
    lines: (linesResult.data || []).map((row) => mapBudgetLine(row as Record<string, unknown>)),
    commitments,
    allocations,
    allocationLines: (allocationLinesResult.data || []).map((row) => mapAllocationLine(row as Record<string, unknown>)),
    requests,
    requestAttachments: requestAttachmentsResult.error ? [] : (requestAttachmentsResult.data || []).map((row) => ({
      id: String(row.id), requestId: String(row.request_id), fileName: String(row.file_name || "Attachment"),
      filePath: String(row.file_path || ""), mimeType: String(row.mime_type || "application/octet-stream"),
      fileSize: Number(row.file_size || 0), createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : 0,
    })),
    releases: (releasesResult.data || []).map((row) => mapRelease(row as Record<string, unknown>)),
    liquidations: liquidationRows.map((row) => mapLiquidation(row as Record<string, unknown>, receipts)),
    ledger: (ledgerResult.data || []).map((row) => mapLedger(row as Record<string, unknown>)),
    ledgerCount: typeof ledgerResult.count === "number" ? ledgerResult.count : undefined,
    adjustments: adjustmentsResult.error ? [] : (adjustmentsResult.data || []).map((row) => mapAdjustment(row as Record<string, unknown>)),
    schemaWarnings: adjustmentsResult.error ? ["The latest fiscal controls update has not been applied to the live system."] : [],
  };
}
export async function saveDepartmentFiscalBudget(input: {
  orgId: string; fiscalYear: number; pettyCashLimit: number; requestLimit: number;
  liquidationDueDays?: number; allowReceiptLimitOverride?: boolean;
  threshold: number; notes: string; lines: BudgetLineInput[];
}) {
  const { data, error } = await supabase.rpc("save_department_fiscal_budget_v2", {
    p_org_id: input.orgId, p_fiscal_year: input.fiscalYear,
    p_daily_release_limit: input.pettyCashLimit, p_per_receipt_limit: input.requestLimit,
    p_liquidation_due_days: input.liquidationDueDays ?? 15,
    p_allow_receipt_limit_override: input.allowReceiptLimitOverride ?? false,
    p_underutilization_threshold: input.threshold, p_notes: input.notes,
    p_lines: input.lines.map((line, position) => ({ ...line, position })),
  });
  throwIf(error); return String(data);
}

export async function lockDepartmentFiscalBudget(budgetId: string) {
  const { error } = await supabase.rpc("lock_department_fiscal_budget", { p_budget_id: budgetId }); throwIf(error);
}

export async function createWorkBudgetAllocation(input: { taskId: string; subtaskId?: string; amount: number; reason: string }) {
  const { data, error } = await supabase.rpc("create_work_budget_allocation", {
    p_task_id: input.taskId, p_subtask_id: input.subtaskId || null, p_amount: input.amount, p_reason: input.reason,
  }); throwIf(error); return String(data);
}

export async function createSubtaskBudgetAllocation(input: { taskId: string; subtaskId: string; parentAllocationLineId?: string; amount: number; reason: string }) {
  const { data, error } = await supabase.rpc("create_subtask_budget_allocation", {
    p_task_id: input.taskId, p_subtask_id: input.subtaskId,
    p_parent_allocation_line_id: input.parentAllocationLineId || null,
    p_amount: input.amount, p_reason: input.reason,
  }); throwIf(error); return String(data);
}

export async function decideWorkBudgetAllocation(id: string, approve: boolean, reason: string) {
  const { error } = await supabase.rpc("decide_work_budget_allocation", { p_allocation_id: id, p_approve: approve, p_reason: reason }); throwIf(error);
}

export async function createPettyCashRequest(input: { allocationId: string; amount: number; purpose: string; neededBy?: string }) {
  assertCashNeededByIsCurrentOrFuture(input.neededBy);
  const { data, error } = await supabase.rpc("create_petty_cash_request", {
    p_allocation_id: input.allocationId, p_amount: input.amount, p_purpose: input.purpose, p_needed_by: input.neededBy || null,
  }); throwIf(error); return String(data);
}

export async function fetchTaskFundingContext(taskId: string, subtaskId?: string): Promise<TaskFundingContext> {
  const { data, error } = await supabase.rpc("get_task_funding_context", {
    p_task_id: taskId,
    p_subtask_id: subtaskId || null,
  });
  throwIf(error);
  const row = (data || {}) as Record<string, unknown>;
  const cap = row.cap && typeof row.cap === "object" ? row.cap as Record<string, unknown> : undefined;
  const lines = Array.isArray(row.lines) ? row.lines as Array<Record<string, unknown>> : [];
  const subtaskBudget = Array.isArray(row.subtaskBudgets)
    ? row.subtaskBudgets.find(item => item?.id === subtaskId)
    : undefined;
  return {
    funded: Boolean(row.funded),
    supportsItemizedCash: Boolean(row.supportsItemizedCash),
    fiscalYear: row.fiscalYear ? Number(row.fiscalYear) : undefined,
    fundingOrgId: row.fundingOrgId ? String(row.fundingOrgId) : undefined,
    taskId: String(row.taskId || taskId),
    subtaskId: row.subtaskId ? String(row.subtaskId) : undefined,
    taskAllocationId: row.taskAllocationId ? String(row.taskAllocationId) : undefined,
    taskBudget: Number(row.taskBudget || 0),
    available: Number(row.available || 0),
    taskLeaderId: row.taskLeaderId ? String(row.taskLeaderId) : undefined,
    distribution: row.distribution as TaskFundingContext["distribution"],
    canManageDistribution: row.canManageDistribution === true,
    subtaskBudgets: Array.isArray(row.subtaskBudgets) ? row.subtaskBudgets as TaskFundingContext["subtaskBudgets"] : undefined,
    parentSources: Array.isArray(row.parentSources) ? row.parentSources as TaskFundingContext["parentSources"] : undefined,
    cashPools: mapTaskCashPools(row.cashPools),
    subtaskBudgetBlocked: subtaskBudget?.blocked === true,
    cap: cap ? {
      id: String(cap.id), amount: Number(cap.amount || 0), available: Number(cap.available || 0),
      allocationLineId: String(cap.allocationLineId || ""), reason: String(cap.reason || ""),
    } : undefined,
    lines: lines.map((line) => ({
      id: String(line.id), expenseClass: String(line.expenseClass || ""),
      category: String(line.category || ""), particular: String(line.particular || ""),
      fundSource: String(line.fundSource || ""), amount: Number(line.amount || 0),
      available: Number(line.available || 0),
    })),
  };
}

export async function fetchSubtaskAllocationContext(taskId: string, subtaskId: string): Promise<SubtaskAllocationContext> {
  const { data, error } = await supabase.rpc("m7_work_allocation_context", { p_task: taskId, p_node: subtaskId });
  if (error?.code === "42501") return { canAllocate: false, reason: "access_unavailable", lines: [] };
  if (error?.code === "PGRST202") return { canAllocate: false, reason: "service_unavailable", lines: [] };
  if (error) throw new Error("Could not check the Task’s funding. Try again to refresh the available balance.");
  if (data?.canAllocate === false) {
    return { canAllocate: false, reason: typeof data.reason === "string" ? data.reason : undefined, lines: [] };
  }
  if (data?.canAllocate !== true || !Array.isArray(data.lines) || data.lines.some((line: Record<string, unknown>) =>
    !line || typeof line.id !== "string" || typeof line.name !== "string" ||
    typeof line.available !== "number" || !Number.isFinite(line.available) || line.available < 0
  )) throw new Error("Task funding sources could not be verified.");
  return { canAllocate: true, lines: data.lines };
}

export async function createContextualCashRequest(input: {
  taskId: string;
  subtaskId?: string;
  allocationLineId: string;
  amount: number;
  purpose: string;
  neededBy?: string;
  idempotencyKey: string;
  recovering?: boolean;
}) {
  if (!input.recovering) assertCashNeededByIsCurrentOrFuture(input.neededBy);
  const { data, error } = await supabase.rpc("create_contextual_cash_request", {
    p_task_id: input.taskId,
    p_subtask_id: input.subtaskId || null,
    p_allocation_line_id: input.allocationLineId,
    p_amount: input.amount,
    p_purpose: input.purpose,
    p_needed_by: input.neededBy || null,
    p_idempotency_key: input.idempotencyKey,
  });
  throwIf(error);
  return String(data);
}

export async function resubmitContextualCashRequest(input: {
  requestId: string;
  allocationLineId: string;
  amount: number;
  purpose: string;
  neededBy?: string;
}) {
  assertCashNeededByIsCurrentOrFuture(input.neededBy);
  const { error } = await supabase.rpc("resubmit_contextual_cash_request", {
    p_request_id: input.requestId,
    p_allocation_line_id: input.allocationLineId,
    p_amount: input.amount,
    p_purpose: input.purpose,
    p_needed_by: input.neededBy || null,
  });
  throwIf(error);
}

export const SUBTASK_BUDGET_CHANGED_EVENT = "eflow:subtask-budget-changed";

function notifySubtaskBudgetChanged(detail: { taskId?: string; subtaskId?: string; amount?: number }) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SUBTASK_BUDGET_CHANGED_EVENT, { detail }));
  }
}

export async function setSubtaskBudgetCap(input: {
  taskId: string;
  subtaskId: string;
  allocationLineId: string;
  amount: number;
  reason: string;
  idempotencyKey: string;
}) {
  const { data, error } = await supabase.rpc("set_subtask_budget_cap", {
    p_task_id: input.taskId,
    p_subtask_id: input.subtaskId,
    p_parent_allocation_line_id: input.allocationLineId,
    p_amount: input.amount,
    p_reason: input.reason,
    p_idempotency_key: input.idempotencyKey,
  });
  if (error) {
    const message = ['22023', '23514', '42501', 'P0002'].includes(error.code)
      ? error.message
      : "Could not confirm the allocation. Retry the same amount and reason to check the result.";
    throw new Error(message);
  }
  if (typeof data !== "string" || !data) {
    throw new Error("Could not confirm the allocation. Retry the same amount and reason to check the result.");
  }
  notifySubtaskBudgetChanged({ taskId: input.taskId, subtaskId: input.subtaskId, amount: input.amount });
  return String(data);
}

export async function removeSubtaskBudgetCap(input: { capId: string; reason: string; idempotencyKey: string }) {
  const { error } = await supabase.rpc("remove_subtask_budget_cap", {
    p_cap_allocation_id: input.capId,
    p_reason: input.reason,
    p_idempotency_key: input.idempotencyKey,
  });
  throwIf(error);
  notifySubtaskBudgetChanged({ amount: 0 });
}

export async function cancelContextualCashRequest(requestId: string, reason: string) {
  const { error } = await supabase.rpc("cancel_contextual_cash_request", {
    p_request_id: requestId,
    p_reason: reason,
  });
  throwIf(error);
}

export async function resubmitPettyCashRequest(input: { requestId: string; amount: number; purpose: string; neededBy?: string }) {
  assertCashNeededByIsCurrentOrFuture(input.neededBy);
  const { error } = await supabase.rpc("resubmit_petty_cash_request", {
    p_request_id: input.requestId, p_amount: input.amount,
    p_purpose: input.purpose, p_needed_by: input.neededBy || null,
  }); throwIf(error);
}

export async function decidePettyCashRequest(id: string, approve: boolean, reason: string) {
  const { error } = await supabase.rpc("decide_petty_cash_request", { p_request_id: id, p_approve: approve, p_reason: reason }); throwIf(error);
}

export async function decidePettyCashLeaderReview(id: string, approve: boolean, reason: string) {
  const { error } = await supabase.rpc("decide_petty_cash_leader_review", { p_request_id: id, p_approve: approve, p_reason: reason }); throwIf(error);
}

export async function markPettyCashReleased(releaseId: string, release?: { method: "cash" | "cheque"; chequeNumber?: string }) {
  if (!release) {
    const { error } = await supabase.rpc("mark_petty_cash_released", { p_release_id: releaseId });
    throwIf(error);
    return;
  }
  const { error } = await supabase.rpc("record_accounting_petty_cash_release", {
    p_release_id: releaseId,
    p_release_method: release?.method || "cash",
    p_cheque_number: release?.method === "cheque" ? release.chequeNumber?.trim() || null : null,
  });
  throwIf(error);
}

export async function recordAccountingRelease(input: { releaseId: string; method: "cash" | "cheque"; chequeNumber?: string }) {
  await markPettyCashReleased(input.releaseId, { method: input.method, chequeNumber: input.chequeNumber });
}

export async function overridePettyCashReleaseSchedule(releaseId: string, reason: string) {
  if (reason.trim().length < 10) throw new Error("Explain the schedule override in at least 10 characters.");
  const { error } = await supabase.rpc("override_petty_cash_release_schedule", {
    p_release_id: releaseId, p_reason: reason.trim(),
  });
  if (error?.code === "PGRST202" || (error && /could not find.*override_petty_cash_release_schedule/i.test(error.message))) {
    throw new Error("The cash release override is not installed in Supabase yet. Apply migration 20260831000002_cash_release_schedule_override.sql, then try again.");
  }
  throwIf(error);
}

export async function overrideAccountingPettyCashReleaseSchedule(input: {
  releaseId: string;
  reason: string;
  method: "cash" | "cheque";
  chequeNumber?: string;
}) {
  if (input.reason.trim().length < 10) {
    throw new Error("Explain the schedule override in at least 10 characters.");
  }
  const { error } = await supabase.rpc("override_accounting_petty_cash_release_schedule", {
    p_release_id: input.releaseId,
    p_reason: input.reason.trim(),
    p_release_method: input.method,
    p_cheque_number: input.method === "cheque" ? input.chequeNumber?.trim() || null : null,
  });
  if (error?.code === "PGRST202" || (error && /could not find.*override_accounting_petty_cash_release_schedule/i.test(error.message))) {
    throw new Error("The accounting schedule override is not installed in Supabase. Run migration 20260919000003_accounting_release_schedule_override.sql in the SQL Editor, then retry.");
  }
  throwIf(error);
}

export async function acknowledgePettyCashRelease(releaseId: string, voucherNumber?: string) {
  const { error } = voucherNumber
    ? await supabase.rpc("acknowledge_accounting_release", { p_release_id: releaseId, p_voucher_number: voucherNumber })
    : await supabase.rpc("acknowledge_petty_cash_release", { p_release_id: releaseId });
  throwIf(error);
}

export async function adjustDepartmentFiscalBudget(input: { budgetId: string; adjustedAmount: number; reason: string; supportFilePath?: string }) {
  const { data, error } = await supabase.rpc("adjust_department_fiscal_budget", {
    p_budget_id: input.budgetId, p_adjusted_amount: input.adjustedAmount,
    p_reason: input.reason, p_support_file_path: input.supportFilePath || null,
  }); throwIf(error); return String(data);
}

export async function closeDepartmentFiscalBudget(budgetId: string, reason: string) {
  const { error } = await supabase.rpc("close_department_fiscal_budget", { p_budget_id: budgetId, p_reason: reason }); throwIf(error);
}

const BUDGET_MAINTENANCE_COOLDOWN_MS = 15 * 60 * 1000;
const BUDGET_MAINTENANCE_STORAGE_KEY = "eflow:budget-maintenance-last-run";

let maintenancePromise: Promise<void> | null = null;
let lastBudgetMaintenanceAt = 0;

function readLastBudgetMaintenanceAt(): number {
  if (lastBudgetMaintenanceAt > 0) return lastBudgetMaintenanceAt;
  try {
    const stored = Number(globalThis.sessionStorage?.getItem(BUDGET_MAINTENANCE_STORAGE_KEY) || 0);
    if (Number.isFinite(stored) && stored > 0) return stored;
  } catch {
    // Ignore storage read failures.
  }
  return 0;
}

function recordBudgetMaintenanceAt(timestamp: number): void {
  lastBudgetMaintenanceAt = timestamp;
  try {
    globalThis.sessionStorage?.setItem(BUDGET_MAINTENANCE_STORAGE_KEY, String(timestamp));
  } catch {
    // Ignore storage write failures.
  }
}

export function resetBudgetMaintenanceCooldown(): void {
  maintenancePromise = null;
  lastBudgetMaintenanceAt = 0;
  try {
    globalThis.sessionStorage?.removeItem(BUDGET_MAINTENANCE_STORAGE_KEY);
  } catch {
    // Ignore storage removal failures.
  }
}

registerAuthCacheReset(resetBudgetMaintenanceCooldown);

export function runDepartmentBudgetMaintenance() {
  if (maintenancePromise) return maintenancePromise;
  const now = Date.now();
  const lastRun = readLastBudgetMaintenanceAt();
  if (lastRun > 0 && now - lastRun < BUDGET_MAINTENANCE_COOLDOWN_MS) {
    return Promise.resolve();
  }
  maintenancePromise = (async () => {
    const { error } = await supabase.rpc("run_department_budget_maintenance");
    if (error && !/not found|schema cache/i.test(error.message)) throw new Error(error.message);
    recordBudgetMaintenanceAt(Date.now());
  })();
  const current = maintenancePromise;
  void current.finally(() => { if (maintenancePromise === current) maintenancePromise = null; });
  return current;
}

function safeFileName(name: string) { return (name.trim() || "receipt").replace(/[^a-zA-Z0-9._-]/g, "_"); }

export async function uploadCashRequestAttachment(input: { orgId: string; requestId: string; file: File; actor: string; commandId: string; readOnly?: boolean }) {
  const { actor, orgId, requestId, commandId } = input;
  if (!isCommandId(commandId)) throw new Error('The saved attachment could not be verified.');
  const file = await compressImageFile(input.file, 'receipt');
  const filePath = `${orgId}/${requestId}/requests/${commandId}-${safeFileName(file.name)}`;
  async function receipt() {
    await assertActionActor(actor);
    const { data, error } = await supabase.from('petty_cash_request_attachments').select('id,file_size')
      .eq('request_id', requestId).eq('file_path', filePath).eq('created_by', actor).maybeSingle();
    throwIf(error);
    if (data && (!isCommandId(data.id) || Number(data.file_size) !== file.size)) throw new Error('The stored attachment does not match the saved action.');
    return data?.id as string | undefined;
  }
  const existing = await receipt();
  if (existing) return existing;
  if (input.readOnly) throw new Error('Current funding access is required to attach this file.');
  await assertActionActor(actor);
  const bucket = supabase.storage.from('budget-receipts');
  const { error: uploadError } = await bucket.upload(filePath, file, { upsert: false });
  if (uploadError) {
    const stored = await bucket.info(filePath);
    if (stored.error || stored.data?.size !== file.size) throwIf(uploadError);
  }
  await assertActionActor(actor);
  const { data, error } = await supabase.rpc('add_cash_request_attachment', {
    p_request_id: requestId, p_file_name: file.name, p_file_path: filePath,
    p_mime_type: file.type || 'application/octet-stream', p_file_size: file.size,
  });
  if (isCommandId(data) && !error) return data;
  const saved = await receipt();
  if (saved) return saved;
  throwIf(error);
  throw new Error('The attachment upload could not be confirmed. Check the original request.');
}

export type LiquidationAttempt = {
  orgId: string; requestId: string; spent: number; note: string; receipts: ReceiptDraft[];
  refundReceiptNumber?: string; refundDate?: string; idempotencyKey?: string; actor: string;
};

export async function findSavedLiquidation(input: LiquidationAttempt) {
  await assertActionActor(input.actor);
  if (!isCommandId(input.idempotencyKey)) throw new Error('The saved liquidation command could not be verified.');
  const { data, error } = await supabase.from('petty_cash_liquidations')
    .select('id,declared_spent,note,refund_receipt_number,refund_date')
    .eq('request_id', input.requestId).eq('submitted_by', input.actor).eq('idempotency_key', input.idempotencyKey)
    .maybeSingle();
  throwIf(error);
  if (!data) return undefined;
  if (!isCommandId(data.id) || toCentavos(Number(data.declared_spent)) !== toCentavos(input.spent) || data.note !== input.note.trim() ||
      (input.refundReceiptNumber?.trim() && (data.refund_receipt_number !== input.refundReceiptNumber.trim() || data.refund_date !== input.refundDate))) {
    throw new Error('The saved liquidation does not match this receipt package.');
  }
  return data.id;
}

export async function submitPettyCashLiquidation(input: LiquidationAttempt) {
  const validationIssue=liquidationInputError(input);if(validationIssue)throw new Error(validationIssue);
  const uploaded: Array<{ fileName: string; filePath: string; mimeType: string; fileSize: number }> = [];
  const idempotencyKey = input.idempotencyKey || crypto.randomUUID();
  try {
    for (const [index, receipt] of input.receipts.entries()) {
      if (!receipt.file && receipt.existingFile?.filePath) {
        uploaded.push({
          fileName: receipt.existingFile.fileName,
          filePath: receipt.existingFile.filePath,
          mimeType: receipt.existingFile.mimeType || "application/octet-stream",
          fileSize: receipt.existingFile.fileSize || 0,
        });
        continue;
      }
      if (!receipt.file) throw new Error("Attach a file for every receipt row.");
      const preparedReceiptFile = await compressImageFile(receipt.file, "receipt");
      // A stable command-scoped path makes a network retry idempotent at the
      // storage layer as well as in PostgreSQL, avoiding orphaned duplicates.
      const filePath = `${input.orgId}/${input.requestId}/${idempotencyKey}-${index}-${safeFileName(preparedReceiptFile.name)}`;
      await assertActionActor(input.actor);
      const bucket = supabase.storage.from('budget-receipts');
      const { error } = await bucket.upload(filePath, preparedReceiptFile, { upsert: false });
      if (error) {
        const stored = await bucket.info(filePath);
        if (stored.error || stored.data?.size !== preparedReceiptFile.size) throwIf(error);
      }
      uploaded.push({ fileName: preparedReceiptFile.name, filePath, mimeType: preparedReceiptFile.type || "application/octet-stream", fileSize: preparedReceiptFile.size });
    }
    const payload = input.receipts.map((receipt, index) => ({
      vendor: receipt.vendor, receiptNumber: receipt.receiptNumber, receiptDate: receipt.receiptDate,
      description: receipt.description.trim() || receipt.items?.map(i=>i.particular).join(", ") || "", amount: receipt.amount, overrideReason: receipt.overrideReason, ...uploaded[index],
      ...(receipt.items ? {items:receipt.items} : {}),
    }));
    // Once PostgreSQL is called, a transport failure cannot prove the command
    // rolled back. Keep the stable files so an idempotent retry can reconcile.
    await assertActionActor(input.actor);
    const itemized = input.receipts.some(r=>r.items!==undefined);
    const { data, error } = itemized ? await supabase.rpc("submit_itemized_cash_liquidation", {
      p_request:input.requestId,p_spent:input.spent,p_note:input.note,p_receipts:payload,p_key:idempotencyKey,
      p_refund_number:input.refundReceiptNumber?.trim()||null,p_refund_date:input.refundDate||null,
    }) : await supabase.rpc("submit_accounting_cash_liquidation", {
      p_request_id: input.requestId, p_declared_spent: input.spent, p_note: input.note, p_receipts: payload,
      p_idempotency_key: idempotencyKey,
      p_refund_receipt_number: input.refundReceiptNumber?.trim() || null,
      p_refund_date: input.refundDate || null,
    });
    // Older deployments can lack the accounting wrapper while still having the
    // contextual liquidation command. It is equivalent when no cash is returned.
    if (error?.code === "PGRST202" && !itemized && !input.refundReceiptNumber?.trim()) {
      const fallback = await supabase.rpc("submit_contextual_cash_liquidation", {
        p_request_id: input.requestId, p_declared_spent: input.spent, p_note: input.note,
        p_receipts: payload, p_idempotency_key: idempotencyKey,
      });
      throwIf(fallback.error);
      if (isCommandId(fallback.data)) return fallback.data;
      throw new Error('The liquidation response could not be verified.');
    }
    if (error?.code === "PGRST202") {
      if (itemized) throw new Error("The itemized liquidation function is unavailable. Refresh the funding context and verify the itemized cash migration before retrying.");
      throw new Error("The accounting liquidation function is not installed in Supabase. Apply migration 20260919000000_phase04_phase05_accounting.sql before submitting a cash return.");
    }
    throwIf(error);
    if (isCommandId(data)) return data;
    throw new Error('The liquidation response could not be verified.');
  } catch (error) {
    const saved = await findSavedLiquidation({ ...input, idempotencyKey }).catch(() => undefined);
    if (saved) return saved;
    throw error;
  }
}

export async function decidePettyCashLiquidation(
  id: string,
  approve: boolean,
  reason: string,
  returnReference?: string,
) {
  const trimmedRef = returnReference?.trim();
  const { error } = trimmedRef
    ? await supabase.rpc("settle_accounting_liquidation_with_return", {
        p_liquidation_id: id,
        p_approve: approve,
        p_reason: reason,
        p_return_reference: trimmedRef,
      })
    : await supabase.rpc("settle_accounting_liquidation", {
        p_liquidation_id: id,
        p_approve: approve,
        p_reason: reason,
      });
  throwIf(error);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("eflow:work-updated"));
    window.dispatchEvent(new Event("eflow:finance-updated"));
    window.dispatchEvent(new Event("eflow:expenses-updated"));
  }
}

export async function authorizeLateLiquidation(id: string, approve: boolean, reason: string) {
  const { error } = await supabase.rpc("decide_petty_cash_liquidation", { p_liquidation_id: id, p_approve: approve, p_reason: reason }); throwIf(error);
}

export async function decidePettyCashLiquidationLeaderReview(id: string, approve: boolean, reason: string) {
  const { error } = await supabase.rpc("decide_petty_cash_liquidation_leader_review", { p_liquidation_id: id, p_approve: approve, p_reason: reason }); throwIf(error);
}

export async function createReceiptSignedUrl(path: string) {
  const { data, error } = await supabase.storage.from("budget-receipts").createSignedUrl(path, 600); throwIf(error); return data!.signedUrl;
}

export async function fetchAccountingAccounts(): Promise<AccountingAccount[]> {
  const { data, error } = await supabase.from("accounting_accounts")
    .select("code,title,classification,normal_balance")
    .eq("is_active", true)
    .order("code");
  throwIf(error);
  return ((data || []) as Array<Record<string, unknown>>).map((row) => ({
    code: String(row.code),
    title: String(row.title),
    classification: String(row.classification) as AccountingAccount["classification"],
    normalBalance: String(row.normal_balance) as AccountingAccount["normalBalance"],
  }));
}

export async function fetchGeneralJournal(orgId: string, fiscalYear: number): Promise<GeneralJournalEntry[]> {
  const start = `${fiscalYear}-01-01`;
  const end = `${fiscalYear + 1}-01-01`;
  const entriesResult = await budgetReportRead(() => supabase.from("general_journal_entries").select(
    "id,entry_number,fiscal_budget_id,org_id,entry_date,reference_number,source_type,source_id,memo,posted_by,posted_at",
    { count: "exact" },
  )
    .eq("org_id", orgId).gte("entry_date", start).lt("entry_date", end)
    .order("entry_date", { ascending: false }).order("entry_number", { ascending: false }).order("id"));
  throwIf(entriesResult.error);
  const entryRows = (entriesResult.data || []) as Array<Record<string, unknown>>;
  const entryIds = entryRows.map((row) => String(row.id));
  const posterIds = uniqueIds(entryRows.map((row) => row.posted_by));
  const [linesResult, profilesResult] = await Promise.all([
    budgetReportRead(ids => supabase.from("general_journal_lines")
      .select("id,journal_entry_id,line_number,account_code,account_title,debit,credit", { count: "exact" })
      .in("journal_entry_id", ids).order("journal_entry_id").order("line_number").order("id"), entryIds),
    budgetReportRead(ids => supabase.from("profiles").select("id,full_name", { count: "exact" })
      .in("id", ids).order("id"), posterIds),
  ]);
  throwIf(linesResult.error); throwIf(profilesResult.error);
  const profileById = rowMap((profilesResult.data || []) as Array<Record<string, unknown>>);
  const lineRows = (linesResult.data || []) as Array<Record<string, unknown>>;
  const linesByEntry = new Map<string, typeof lineRows>();
  for (const line of lineRows) {
    const key = String(line.journal_entry_id);
    const lines = linesByEntry.get(key) ?? [];
    lines.push(line);
    linesByEntry.set(key, lines);
  }
  return entryRows.map((row) => ({
    id: String(row.id),
    entryNumber: Number(row.entry_number || 0),
    fiscalBudgetId: String(row.fiscal_budget_id),
    orgId: String(row.org_id),
    entryDate: String(row.entry_date),
    referenceNumber: String(row.reference_number || ""),
    sourceType: String(row.source_type) as GeneralJournalEntry["sourceType"],
    sourceId: row.source_id ? String(row.source_id) : undefined,
    memo: String(row.memo || ""),
    postedBy: row.posted_by ? String(row.posted_by) : undefined,
    postedByName: (profileById.get(String(row.posted_by || "")) as { full_name?: string } | undefined)?.full_name,
    postedAt: row.posted_at ? new Date(String(row.posted_at)).getTime() : 0,
    lines: (linesByEntry.get(String(row.id)) ?? []).map((line) => ({
      id: String(line.id),
      lineNumber: Number(line.line_number || 0),
      accountCode: String(line.account_code || ""),
      accountTitle: String(line.account_title || ""),
      debit: Number(line.debit || 0),
      credit: Number(line.credit || 0),
    })),
  }));
}

export async function fetchBudgetLedgerPage({
  fiscalBudgetId,
  page,
  pageSize = 10,
  query = "",
}: {
  fiscalBudgetId: string;
  page: number;
  pageSize?: number;
  query?: string;
}) {
  const safePage = Math.max(1, page);
  const offset = (safePage - 1) * pageSize;
  let builder = supabase
    .from("budget_ledger_entries")
    .select("*", { count: "exact" })
    .eq("fiscal_budget_id", fiscalBudgetId);
  const needle = query.trim().replace(/[,%()*]/g, " ").trim();
  if (needle) {
    const pattern = `%${needle}%`;
    builder = builder.or(
      `entry_type.ilike.${pattern},description.ilike.${pattern},actor_role.ilike.${pattern},reason.ilike.${pattern}`,
    );
  }
  const { data, error, count } = await builder
    .order("created_at", { ascending: false })
    .order("id", { ascending: true })
    .range(offset, offset + pageSize - 1);
  throwIf(error);
  return {
    rows: ((data || []) as Array<Record<string, unknown>>).map((row) => mapLedger(row)),
    total: typeof count === "number" ? count : (data?.length || 0),
  };
}

export async function postGeneralJournalAdjustment(input: {
  fiscalBudgetId: string;
  entryDate: string;
  referenceNumber: string;
  memo: string;
  lines: JournalAdjustmentLineInput[];
}) {
  const { data, error } = await supabase.rpc("post_general_journal_adjustment", {
    p_fiscal_budget_id: input.fiscalBudgetId,
    p_entry_date: input.entryDate,
    p_reference_number: input.referenceNumber,
    p_memo: input.memo,
    p_lines: input.lines.map((line) => ({ accountCode: line.accountCode, debit: line.debit, credit: line.credit })),
  });
  throwIf(error);
  return String(data);
}

function uniqueIds(values: unknown[]) {
  return Array.from(new Set(values.map((value) => String(value || "")).filter(Boolean)));
}

function rowMap(rows: Array<Record<string, unknown>>) {
  return new Map(rows.map((row) => [String(row.id), row]));
}

function isMissingSchemaObject(message: string) {
  return /schema cache|could not find the table|does not exist/i.test(message);
}
