import {
  fromCentavos,
  gtCentavos,
  hasAtMostTwoDecimals,
  lteCentavos,
  toCentavos,
} from "../../../shared/currency";
import {accountReleaseSchedule,budgetReleaseScheduleError} from './budgetReleaseSchedule';
import type { BudgetSection, DepartmentBudgetBundle } from "../types";

// Integers prevent penny drift and parent totals never contribute twice.
export function moneyCents(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) > 90_000_000_000) throw new Error("Enter a valid amount.");
  return toCentavos(value);
}

export function sectionLeaves(sections: BudgetSection[]) {
  const parents = new Set(sections.filter(s => !s.retired).map(s => s.parentId));
  return sections.filter(s => !s.retired && !parents.has(s.id));
}

export function sectionTotal(sections: BudgetSection[], id?: string, field: "amount" | "heldAmount" | "committedAmount" | "spentAmount" = "amount"): number {
  const byId = new Map(sections.map(s => [s.id, s]));
  const totalCents = sectionLeaves(sections).filter(s => {
    if (!id) return true;
    const seen = new Set<string>();
    let current: BudgetSection | undefined = s;
    while (current && !seen.has(current.id)) {
      if (current.id === id) return true;
      seen.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return false;
  }).reduce((sum, s) => sum + (Number.isFinite(s[field]) && Math.abs(s[field] || 0) <= 90_000_000_000 ? moneyCents(s[field] || 0) : 0), 0);
  return fromCentavos(totalCents);
}

export function validateBudgetSections(sections: BudgetSection[]): string {
  // Retired rows are immutable history, not entries in the editable plan.
  sections = sections.filter(s => !s.retired);
  if (sections.length > 250) return "Use at most 250 budget accounts.";
  const byId = new Map(sections.map(s => [s.id, s]));
  if (byId.size !== sections.length) return "Account IDs must be unique.";
  for (const s of sections) {
    const releaseIssue=budgetReleaseScheduleError(s);if(releaseIssue)return releaseIssue;
    if (!s.name.trim()) return "Give every account a name.";
    if (!Number.isFinite(s.amount) || !Number.isFinite(s.heldAmount) || s.amount < 0 || s.amount > 90_000_000_000 || s.heldAmount < 0 || gtCentavos(s.heldAmount, s.amount) || !hasAtMostTwoDecimals(s.amount) || !hasAtMostTwoDecimals(s.heldAmount)) return "Use valid amounts in cents; held money cannot exceed the account amount.";
    const seen = new Set([s.id]);
    let parentId = s.parentId;
    while (parentId) {
      if (seen.has(parentId)) return "An account cannot contain itself.";
      const parent = byId.get(parentId);
      if (!parent || parent.retired) return "Choose an existing active parent account.";
      seen.add(parentId);
      if (seen.size > 6) return "Use at most six levels of accounts.";
      parentId = parent.parentId;
    }
    if (sections.some(c => !c.retired && c.parentId === s.id) && (s.amount || s.heldAmount)) return "An account with a breakdown gets its subtotal from its subaccounts.";
  }
  return "";
}

export function validateBudgetSectionsForLock(sections: BudgetSection[]): string {
  const invalid = validateBudgetSections(sections);
  if (invalid) return invalid;
  const amounts = sectionLeaves(sections);
  if (!amounts.length) return "Add at least one budget amount before locking this budget.";
  const unfinished = amounts.find(section => lteCentavos(section.amount, 0));
  return unfinished ? `Enter an amount greater than ₱0 for “${unfinished.name}”.` : "";
}

export function openingSections(data: DepartmentBudgetBundle): BudgetSection[] {
  if (data.sectionsAvailable) return (data.sections || []).map(s=>data.releaseScheduleAvailable&&s.heldAmount>0&&!s.releaseSchedule?.length?{...s,releaseSchedule:accountReleaseSchedule(s)}:s);
  return data.summary ? [{ id: data.lines[0]?.id || data.summary.id, name: "Unclassified opening appropriation", amount: data.summary.approvedAmount, heldAmount: 0, position: 0 }] : [];
}

export function addSectionChild(sections: BudgetSection[], parentId?: string): BudgetSection[] {
  const parent = sections.find(s => s.id === parentId);
  const isLeaf = parent && !sections.some(s => !s.retired && s.parentId === parent.id);
  return [
    ...sections.map(s => s.id === parentId ? { ...s, amount: 0, heldAmount: 0, releaseSchedule:[] } : s),
    { id: crypto.randomUUID(), parentId, name: isLeaf && parent.amount ? "Undistributed balance" : "", amount: isLeaf ? parent.amount : 0, heldAmount: isLeaf ? parent.heldAmount : 0, releaseSchedule:isLeaf ? parent.releaseSchedule : undefined, position: sections.filter(s => s.parentId === parentId).length },
  ];
}

export function removeSectionTree(sections: BudgetSection[], id: string): BudgetSection[] {
  const removed = new Set([id]);
  let previous = 0;
  while (previous !== removed.size) {
    previous = removed.size;
    for (const s of sections) if (s.parentId && removed.has(s.parentId)) removed.add(s.id);
  }
  return sections.filter(s => !removed.has(s.id));
}
