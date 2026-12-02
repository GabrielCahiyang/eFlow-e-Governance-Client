import { supabase } from "../../../../lib/supabase";
import type { BudgetSection, BudgetProtection, FiscalBudgetStatus, OfficeBudgetVersion, SyncedApprovalThresholdMap } from "../types";
import { validateBudgetSections } from "../selectors/budgetSections";
import {budgetSettingsError,fiscalYearError} from '../validation/financialValidation';
import { mapSyncedApprovalThresholds } from "./budgetMappers";

export async function fetchBudgetSections(orgId: string, fiscalYear: number) {
  const { data, error } = await supabase.rpc("get_office_budget_sections", { p_org_id: orgId, p_fiscal_year: fiscalYear });
  if (error?.code === "PGRST202") return { sections: [], sectionsAvailable: false, itemizedCashAvailable: false, sectionsVersion: 0 };
  if (error) throw new Error(error.message);
  const row = data as {
    sections?: BudgetSection[];
    version?: number;
    itemizedCashAvailable?: boolean;
    releaseScheduleAvailable?: boolean;
    canAdjust?: boolean;
    readjustmentBlockedByProjects?: boolean;
    versions?: OfficeBudgetVersion[];
    budgetStatus?: FiscalBudgetStatus;
    pettyCashLimit?: number;
    perReceiptLimit?: number;
    allowReceiptLimitOverride?: boolean;
    liquidationDueDays?: number;
    approvalFlowThresholds?: unknown;
    lastWorkflowThresholdSyncAt?: string | null;
    lastWorkflowThresholdSyncByName?: string | null;
    lastWorkflowThresholdSyncSummary?: string | null;
  } | null;
  return {
    sections: (row?.sections || []).map(s => ({ ...s, parentId: s.parentId || undefined, accountCode: s.accountCode || undefined })),
    sectionsAvailable: Array.isArray(row?.sections),
    itemizedCashAvailable: row?.itemizedCashAvailable ?? Boolean(row?.sections?.some(s => "journalAccountCode" in s)),
    sectionsVersion: row?.version || 0,
    canAdjustBudget: row?.canAdjust,
    readjustmentBlockedByProjects: row?.readjustmentBlockedByProjects,
    releaseScheduleAvailable: row?.releaseScheduleAvailable,
    budgetVersions: row?.versions,
    budgetStatus: row?.budgetStatus,
    pettyCashLimit: row?.pettyCashLimit != null ? Number(row.pettyCashLimit) : undefined,
    perReceiptLimit: row?.perReceiptLimit != null ? Number(row.perReceiptLimit) : undefined,
    allowReceiptLimitOverride: row?.allowReceiptLimitOverride != null ? Boolean(row.allowReceiptLimitOverride) : undefined,
    liquidationDueDays: row?.liquidationDueDays != null ? Number(row.liquidationDueDays) : undefined,
    approvalFlowThresholds: mapSyncedApprovalThresholds(row?.approvalFlowThresholds),
    lastWorkflowThresholdSyncAt: row?.lastWorkflowThresholdSyncAt ?? null,
    lastWorkflowThresholdSyncByName: row?.lastWorkflowThresholdSyncByName ?? null,
    lastWorkflowThresholdSyncSummary: row?.lastWorkflowThresholdSyncSummary ?? null,
  };
}

export async function saveBudgetSections(input: {
  orgId: string; fiscalYear: number; sections: BudgetSection[]; expectedVersion: number;
  reason?: string;
  settings: {
    pettyCashLimit?: number;
    dailyReleaseLimit: number;
    perReceiptLimit: number;
    liquidationDueDays: number;
    allowReceiptOverride: boolean;
    threshold: number;
    notes: string;
    approvalFlowThresholds?: SyncedApprovalThresholdMap;
  };
}) {
  const effectiveSettings = {
    ...input.settings,
    pettyCashLimit: input.settings.pettyCashLimit ?? input.settings.dailyReleaseLimit,
  };
  const invalid = fiscalYearError(input.fiscalYear)||budgetSettingsError(effectiveSettings)||validateBudgetSections(input.sections);
  if (invalid) throw new Error(invalid);
  const { data, error } = await supabase.rpc("save_office_budget_sections", {
    p_org_id: input.orgId, p_fiscal_year: input.fiscalYear, p_sections: input.sections.filter(s => !s.retired),
    p_expected_version: input.expectedVersion, p_reason: input.reason?.trim() || null, p_settings: effectiveSettings,
  });
  if (error) {
    let protection:BudgetProtection|undefined;
    try {const details=JSON.parse(error.details||'null');if(details?.kind==='budget_account_protected'&&Array.isArray(details.sources))protection=details;}catch{}
    throw Object.assign(new Error(error.message),{protection});
  }
  return String(data);
}
