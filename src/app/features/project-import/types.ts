import type { ProposalDecompositionBudgetLine } from '../proposal-import';
export interface ProposedOffice {
  key: string; name: string; evidence: string; officeId: string; confirmed: boolean;
}
export interface ImportSubitem { title: string; dueDate: string }
export interface ImportTask {
  key: string; title: string; description: string; priority: 'low' | 'medium' | 'high';
  startDate: string; dueDate: string; officeKey: string;
  dependencies: string[]; subitems: ImportSubitem[]; sourceQuote: string;
  included: boolean; advisory?: Record<string, unknown>;
  requiredSkills?: string[];
  budgetDecision?: 'funded'|'missing'|'no_cost'; budgetLines?: ProposalDecompositionBudgetLine[];
}
export interface ImportGroup {
  key: string; title: string; color: string; existingGroupId: string; tasks: ImportTask[];
}
export interface ImportProjectDetails { title: string; description: string; objectives: string; startDate: string; targetDate: string }
export interface ProjectImportBudgetAllocation {
  key: string;
  lines: Array<{ sourceId: string; amount: number; particular?: string }>;
}
export interface ProjectImportDraft {
  schemaVersion: 1; project: ImportProjectDetails; offices: ProposedOffice[]; groups: ImportGroup[];
  warnings: string[]; pipeline?: Record<string, unknown>;
  sourceBudgetTotal?: number;
  budgetAllocations?: ProjectImportBudgetAllocation[];
  budgetRebudgeted?: boolean;
}
export interface ProjectImportResult { taskCount: number; subitemCount: number; groupCount: number; taskIds: Record<string, string>; groupIds: string[]; alreadyImported?: boolean; existingTaskCount?: number; reusedGroupCount?: number;assignedTaskCount?:number;officeCount?:number;needsPeopleCount?:number }
