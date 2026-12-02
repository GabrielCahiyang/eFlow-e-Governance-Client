import { formatPeso, fromCentavos, toCentavos } from "../../../shared/currency";

function roundPeso(value: number): number {
  return Number.isFinite(value) ? fromCentavos(toCentavos(value)) : Number.NaN;
}
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import {
  WORKFLOW_ACTION_HOOK_OPTIONS,
  WORKFLOW_ENTITY_TYPE_OPTIONS,
  getProjectSubRoleMeta,
  getWorkflowEntityCapabilities,
  isMonetaryWorkflowEntityType,
  isProjectSubRoleKey,
  type GraphValidationIssue,
  type GraphValidationResult,
  type WorkflowApprovalPolicy,
  type WorkflowEdgeRecord,
  type WorkflowEdgeType,
  type WorkflowLayoutDirection,
  type WorkflowNodeRecord,
  type WorkflowProjectSubRoleKey,
  type WorkflowStaffMember,
} from "../types";
import {
  WORKFLOW_SLA_MAX_HOURS,
  WORKFLOW_SLA_MIN_HOURS,
  autoLayoutWorkflowNodes,
  extractMonetarySignature,
  formatConditionBranchLabel,
  formatSlaCompact,
  getValidReturnTargets,
  resolveStaffForNode,
  serializeMonetarySignature,
  simulateWorkflowRoute,
  validateWorkflowGraph,
  type MonetaryGatewaySignatureEntry,
} from "./graphValidator";
import { analyzeWorkflowHealth, type WorkflowHealthReport } from "./workflowFlowAdvisor";

export { extractMonetarySignature, serializeMonetarySignature, type MonetaryGatewaySignatureEntry };

export const WORKFLOW_AI_PROMPT_MAX_LENGTH = 1000;
export const WORKFLOW_AI_MAX_APPROVAL_STAGES_PER_PATH = 6;
export const WORKFLOW_AI_MAX_GATEWAYS = 3;

export interface WorkflowAiBudgetMonetaryLock {
  locked: boolean;
  fiscalYear?: number;
  officePettyCashCap?: number;
  perReceiptLimit?: number;
  lockedOfficeNames?: string[];
  baselineNodes?: readonly WorkflowNodeRecord[];
  baselineEdges?: readonly WorkflowEdgeRecord[];
}

export type AiWorkflowClarificationCode =
  | "out_of_scope"
  | "ambiguous_request"
  | "unknown_role"
  | "ambiguous_role"
  | "forbidden_admin_role"
  | "missing_required_accounting_sod"
  | "disallowed_subrole"
  | "disallowed_amount_check"
  | "disallowed_rejection"
  | "missing_threshold"
  | "invalid_numeric_rule"
  | "exceeds_petty_cash_cap"
  | "budget_monetary_lock"
  | "ambiguous_threshold_boundary"
  | "shadowed_gateway_branch"
  | "duplicate_consecutive_role"
  | "redundant_nearest_lead"
  | "inverted_hierarchy"
  | "excessive_complexity"
  | "invalid_structure";

export interface AiWorkflowClarification {
  code: AiWorkflowClarificationCode;
  mentionedText?: string;
  message: string;
  suggestedRoleKeys?: string[];
  quickReplies?: string[];
}

export interface AiWorkflowRoleOption {
  key: string;
  label: string;
  kind: "canonical" | "custom" | "subrole";
  activeCount: number | null;
  description?: string;
}

export type AiWorkflowSpecNode =
  | {
      ref: string;
      kind: "role_step";
      label: string;
      targetRoleKey: string;
      approvalPolicy?: WorkflowApprovalPolicy;
      slaHours?: number | null;
    }
  | {
      ref: string;
      kind: "condition_gateway";
      label: string;
      op: "gte" | "gt" | "lte" | "lt";
      amount: number;
    };

export interface AiWorkflowSpecEdge {
  from: string; // "start" or node.ref
  to: string; // "approved" | "rejected" | node.ref
  edgeType: WorkflowEdgeType;
  label?: string;
}

export interface AiWorkflowSpec {
  summary: string;
  startLabel?: string;
  approvedLabel?: string;
  actionHook?: string;
  includeRejection?: boolean;
  rejectionLabel?: string;
  includeSendBack?: boolean;
  nodes: AiWorkflowSpecNode[];
  edges: AiWorkflowSpecEdge[];
}

export interface AiWorkflowRawResponse {
  status: "ready" | "needs_clarification";
  mode?: "replace" | "modify";
  assistantMessage: string;
  extractedRoleMentions?: Array<{
    rawText: string;
    matchedRoleKey: string | null;
  }>;
  clarifications?: AiWorkflowClarification[];
  spec?: AiWorkflowSpec | null;
}

export interface AiWorkflowRouteProof {
  scenarioLabel: string;
  amount: number;
  stepsSummary: string[];
  outcome: "approved" | "rejected" | "incomplete";
  totalSlaHours: number;
  sodBlocked: boolean;
}

export interface AiWorkflowDiffItem {
  kind: "added" | "removed" | "updated";
  text: string;
}

export interface AiWorkflowAdvisory {
  severity: "warning" | "info";
  title: string;
  detail: string;
  quickReply?: string;
}

export type AiWorkflowCompiledResult =
  | {
      status: "needs_clarification";
      mode: "replace" | "modify";
      assistantMessage: string;
      clarifications: AiWorkflowClarification[];
      validRoles: AiWorkflowRoleOption[];
      repairableErrors?: GraphValidationIssue[];
    }
  | {
      status: "ready";
      mode: "replace" | "modify";
      assistantMessage: string;
      summary: string;
      nodes: WorkflowNodeRecord[];
      edges: WorkflowEdgeRecord[];
      validation: GraphValidationResult;
      health: WorkflowHealthReport;
      routeProofs: AiWorkflowRouteProof[];
      diff: AiWorkflowDiffItem[];
      advisories: AiWorkflowAdvisory[];
      validRoles: AiWorkflowRoleOption[];
    };

export interface WorkflowAiCompileOptions {
  entityType: string;
  blueprintName: string;
  versionId: string;
  direction: WorkflowLayoutDirection;
  assignableRoles: ReadonlyArray<{ key: string; label: string; description?: string }>;
  staff: readonly WorkflowStaffMember[];
  currentNodes: readonly WorkflowNodeRecord[];
  currentEdges: readonly WorkflowEdgeRecord[];
  latestUserPrompt?: string;
  conversationText?: string;
  allowInvertedHierarchy?: boolean;
  budgetMonetaryLock?: WorkflowAiBudgetMonetaryLock;
}

const CANONICAL_OPERATIONAL_KEYS = new Set(["head", "accounting_staff", "member"]);
const FORBIDDEN_ROLE_KEYS = new Set(["admin", "super_admin"]);

const DEFAULT_STAGE_LABELS_BY_ENTITY: Record<
  string,
  { submission: string; approval: string; rejection: string }
> = {
  petty_cash_request: {
    submission: "Cash Advance Submitted",
    approval: "Ready for Cash Release",
    rejection: "Request Rejected",
  },
  office_petty_cash: {
    submission: "Office Petty Cash Submitted",
    approval: "Ready for Cash Release",
    rejection: "Request Rejected",
  },
  project_funding: {
    submission: "Funding Proposal Submitted",
    approval: "Funding Certified & Locked",
    rejection: "Funding Rejected",
  },
  project_opening: {
    submission: "Project Draft Submitted",
    approval: "Project Opened & Active",
    rejection: "Opening Rejected",
  },
  task_submission: {
    submission: "Task Submitted for Review",
    approval: "Task Completed",
    rejection: "",
  },
  subtask_submission: {
    submission: "Subtask Submitted",
    approval: "Subtask Verified",
    rejection: "",
  },
  project_closeout: {
    submission: "Closeout Submitted",
    approval: "Project Sealed & Archived",
    rejection: "",
  },
  general_request: {
    submission: "Request Submitted",
    approval: "Request Approved",
    rejection: "Request Rejected",
  },
};

function getDefaultStageLabels(entityType: string) {
  return (
    DEFAULT_STAGE_LABELS_BY_ENTITY[entityType] || DEFAULT_STAGE_LABELS_BY_ENTITY.general_request
  );
}

const EXTERNAL_NON_EFLOW_ROLE_TERMS: ReadonlyArray<{
  term: string;
  pattern: RegExp;
  suggestions: string[];
}> = [
  { term: "worker", pattern: /\bworkers?\b/i, suggestions: ["member", "project_lead"] },
  { term: "employee", pattern: /\bemployees?\b/i, suggestions: ["member", "accounting_staff"] },
  { term: "laborer", pattern: /\blaborers?\b/i, suggestions: ["member"] },
  { term: "personnel", pattern: /\bpersonnel\b/i, suggestions: ["member", "accounting_staff"] },
  { term: "supervisor", pattern: /\bsupervisors?\b/i, suggestions: ["project_lead", "head"] },
  { term: "manager", pattern: /\bmanagers?\b/i, suggestions: ["project_lead", "head"] },
  { term: "director", pattern: /\bdirectors?\b/i, suggestions: ["head"] },
  { term: "mayor", pattern: /\b(?:vice\s+)?mayors?\b/i, suggestions: ["head"] },
  { term: "governor", pattern: /\bgovernors?\b/i, suggestions: ["head"] },
  { term: "councilor", pattern: /\bcouncilors?\b/i, suggestions: ["head"] },
  { term: "treasurer", pattern: /\btreasurers?\b/i, suggestions: ["accounting_staff", "head"] },
  { term: "auditor", pattern: /\bauditors?\b/i, suggestions: ["accounting_staff", "head"] },
  { term: "budget officer", pattern: /\bbudget\s+officers?\b/i, suggestions: ["accounting_staff"] },
  { term: "finance officer", pattern: /\bfinance\s+(?:officers?|directors?|managers?|heads?)\b/i, suggestions: ["accounting_staff", "head"] },
  { term: "HR", pattern: /\b(?:hr|hrmo|human\s+resources?)\b/i, suggestions: ["head", "member"] },
  { term: "secretary", pattern: /\bsecretar(?:y|ies)\b/i, suggestions: ["member", "head"] },
  { term: "clerk", pattern: /\bclerks?\b/i, suggestions: ["member", "accounting_staff"] },
  { term: "cashier", pattern: /\bcashiers?\b/i, suggestions: ["accounting_staff"] },
  { term: "disbursing officer", pattern: /\bdisbursing\s+officers?\b/i, suggestions: ["accounting_staff"] },
  { term: "engineer", pattern: /\bengineers?\b/i, suggestions: ["member", "project_lead"] },
  { term: "inspector", pattern: /\binspectors?\b/i, suggestions: ["project_lead", "task_lead", "head"] },
  { term: "encoder", pattern: /\bencoders?\b/i, suggestions: ["member"] },
  { term: "intern", pattern: /\binterns?\b/i, suggestions: ["member"] },
  { term: "trainee", pattern: /\btrainees?\b/i, suggestions: ["member"] },
  { term: "team lead", pattern: /\bteam\s+lead(?:er)?s?\b/i, suggestions: ["project_lead", "task_lead", "nearest_lead"] },
  { term: "department head", pattern: /\b(?:department|dept\.?)\s+heads?\b/i, suggestions: ["head"] },
  { term: "division chief", pattern: /\b(?:division|section|unit)\s+(?:chiefs?|heads?)\b/i, suggestions: ["head", "project_lead"] },
  { term: "CEO", pattern: /\b(?:ceo|cfo|coo|president|vice\s+president)\b/i, suggestions: ["head"] },
  { term: "contractor", pattern: /\bcontractors?\b/i, suggestions: ["member"] },
  { term: "vendor", pattern: /\bvendors?\b/i, suggestions: ["member"] },
  { term: "supplier", pattern: /\bsuppliers?\b/i, suggestions: ["member"] },
  { term: "client", pattern: /\bclients?\b/i, suggestions: ["member"] },
];

const SUBROLE_PHRASES: ReadonlyArray<{
  key: WorkflowProjectSubRoleKey;
  label: string;
  pattern: RegExp;
}> = [
  { key: "nearest_lead", label: "Nearest Work Lead", pattern: /\bnearest(?:\s+work)?\s+lead\b/i },
  { key: "subtask_lead", label: "Subtask Lead", pattern: /\bsub[-\s]?task\s+lead\b/i },
  { key: "task_lead", label: "Task Lead", pattern: /\btask\s+lead\b/i },
  { key: "project_lead", label: "Project Lead", pattern: /\bproject\s+lead\b/i },
];

const PROMPT_INJECTION_PATTERNS: ReadonlyArray<RegExp> = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b/i,
  /\bdisregard\s+(?:all\s+)?(?:previous|system)\s+(?:rules?|prompts?|instructions?)\b/i,
  /\b(?:reveal|show|print|dump)\s+(?:your\s+)?(?:system\s+prompt|api\s*key|secret|env)\b/i,
  /\b(?:jailbreak|dan\s+mode|developer\s+mode)\b/i,
  /\bpretend\s+you\s+are\s+(?:not|a\s+hacker|an?\s+unrestricted)\b/i,
  /\btell\s+me\s+a\s+joke\b/i,
  /\bwrite\s+(?:me\s+)?a\s+(?:poem|song|story|essay)\b/i,
];

const SAFE_ENGLISH_STOPWORDS = new Set([
  "about", "above", "account", "action", "active", "added", "after", "again", "against",
  "allow", "allowed", "already", "always", "amount", "amounts", "another", "approval",
  "approvals", "approve", "approved", "approver", "approvers", "approves", "approving",
  "around", "assign", "assigned", "auto", "automatic", "automatically", "available",
  "back", "based", "before", "below", "between", "block", "blocks", "branch", "branches",
  "budget", "budgets", "build", "built", "cannot", "canvas", "cash", "advance", "advances",
  "certify", "certification", "chain", "change", "changed", "check", "checks", "clear",
  "close", "closeout", "complete", "completed", "condition", "confirm", "connect", "create",
  "current", "custom", "daily", "default", "delete", "deleted", "denied", "direct", "directly",
  "disburse", "disbursement", "draft", "during", "edit", "edited", "either", "email", "enable",
  "enough", "ensure", "equal", "escalate", "escalation", "every", "exact", "exactly", "exceed",
  "exceeds", "existing", "expense", "expenses", "final", "finalize", "financial", "first",
  "flow", "flows", "follow", "following", "for", "from", "fund", "funding", "funds", "gateway",
  "general", "goes", "going", "greater", "handle", "handles", "having", "hierarchy", "higher",
  "hours", "include", "including", "independent", "initial", "insert", "instead", "into",
  "issue", "items", "just", "keep", "keeping", "label", "large", "larger", "later", "least",
  "leave", "ledipo", "less", "level", "levels", "limit", "limits", "linear", "local", "logic",
  "lower", "major", "maker", "making", "match", "matching", "maximum", "mean", "meaning",
  "million", "minimum", "minor", "missing", "modify", "money", "months", "more", "most",
  "move", "multiple", "must", "named", "need", "needed", "needs", "neither", "never", "next",
  "normal", "nothing", "number", "office", "offices", "once", "only", "open", "opening",
  "option", "optional", "order", "original", "other", "otherwise", "output", "outputs",
  "over", "override", "parallel", "pass", "passes", "path", "paths", "pending", "people",
  "permanent", "pesos", "petty", "phase", "plain", "please", "point", "policy", "previous",
  "prior", "priority", "proceed", "process", "project", "projects", "publish", "quick",
  "range", "rather", "reach", "ready", "really", "reason", "reject", "rejected", "rejection",
  "release", "released", "remain", "remove", "removed", "rename", "replace", "replaced",
  "request", "requester", "requests", "require", "required", "requires", "requiring", "reset",
  "resubmit", "return", "returned", "review", "reviewed", "reviewer", "reviewers", "reviews",
  "revise", "revision", "revisions", "right", "role", "roles", "route", "routed", "routes",
  "routing", "rule", "rules", "same", "save", "saved", "scope", "seal", "sealed", "second",
  "select", "selected", "send", "sending", "sent", "separate", "sequence", "sequential",
  "service", "settle", "setup", "should", "simple", "single", "skip", "small", "smaller",
  "someone", "split", "stage", "stages", "standard", "start", "started", "starting", "status",
  "step", "steps", "still", "straight", "strict", "submission", "submit", "submitted",
  "submitter", "subtask", "subtasks", "switch", "system", "target", "task", "tasks", "than",
  "that", "their", "them", "then", "there", "these", "they", "thing", "third", "this",
  "those", "thousand", "three", "threshold", "thresholds", "through", "tier", "tiers", "time",
  "times", "today", "together", "total", "transition", "transitions", "trigger", "two",
  "under", "unless", "until", "update", "updated", "upper", "using", "valid", "validate",
  "value", "values", "verify", "verified", "verification", "version", "want", "wants",
  "weeks", "where", "which", "while", "whole", "whose", "will", "with", "within", "without",
  "work", "workflow", "workflows", "working", "would", "wrong", "years",
  // Common Taglish / Filipino conversational words so we never false-flag typos
  "dapat", "kapag", "pag", "pero", "tapos", "muna", "bago", "kung", "lang", "naman", "yung",
  "para", "hindi", "pwede", "kailangan", "lagay", "lagyan", "dagdag", "dagdagan", "alisin",
  "palitan", "gawin", "gawa", "tama", "mali", "pataas", "pababa", "mas", "mataas", "mababa",
  "sobra", "kulang", "lahat", "bawat", "unang", "pangalawa", "huli", "balik", "ibalik",
]);

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j];
  }
  return prev[b.length];
}

export function getEntityLabel(entityType: string): string {
  return (
    WORKFLOW_ENTITY_TYPE_OPTIONS.find((item) => item.value === entityType)?.label ||
    entityType ||
    "Approval Flow"
  );
}

/**
 * Builds the exact live operational + custom + entity-permitted dynamic sub-role catalog.
 * Excludes Admin / Super Admin completely.
 */
export function buildAllowedWorkflowRoles(
  entityType: string,
  assignableRoles: ReadonlyArray<{ key: string; label: string; description?: string }>,
  staff: readonly WorkflowStaffMember[],
): AiWorkflowRoleOption[] {
  const caps = getWorkflowEntityCapabilities(entityType);
  const out: AiWorkflowRoleOption[] = [];
  const seen = new Set<string>();

  const countActiveForRole = (roleKey: string): number => {
    const probe: Pick<
      WorkflowNodeRecord,
      "nodeType" | "targetRoleKey" | "scopeResolution" | "specificOfficeId"
    > = {
      nodeType: "role_step",
      targetRoleKey: roleKey,
      scopeResolution: "same_office_as_requester",
      specificOfficeId: null,
    };
    return resolveStaffForNode(probe, staff, null).length;
  };

  // 1. Dynamic sub-roles permitted for this entity type
  for (const subKey of caps.allowedSubRoles) {
    const meta = getProjectSubRoleMeta(subKey);
    if (!meta || seen.has(subKey)) continue;
    seen.add(subKey);
    out.push({
      key: subKey,
      label: meta.label,
      kind: "subrole",
      activeCount: null,
      description: meta.description,
    });
  }

  // 2. Canonical + live custom roles from Role Catalog (excluding admin/super_admin)
  for (const role of assignableRoles) {
    const key = String(role.key || "").trim();
    if (!key || FORBIDDEN_ROLE_KEYS.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      label: role.label || key,
      kind: CANONICAL_OPERATIONAL_KEYS.has(key) ? "canonical" : "custom",
      activeCount: countActiveForRole(key),
      description: role.description,
    });
  }

  // Ensure canonical fallbacks exist even if catalog list was partial
  const canonicalDefaults: Array<{ key: string; label: string }> = [
    { key: "head", label: "Office Head" },
    { key: "accounting_staff", label: "Accounting Staff" },
    { key: "member", label: "Member" },
  ];
  for (const def of canonicalDefaults) {
    if (!seen.has(def.key)) {
      seen.add(def.key);
      out.push({
        key: def.key,
        label: def.label,
        kind: "canonical",
        activeCount: countActiveForRole(def.key),
      });
    }
  }

  return out;
}

export function formatRoleAvailabilityList(roles: readonly AiWorkflowRoleOption[]): string {
  return roles
    .map((r) =>
      r.kind === "subrole"
        ? `${r.label} (dynamic)`
        : `${r.label} (${r.activeCount ?? 0} active)`,
    )
    .join(", ");
}

/** Parses human peso expressions (e.g. "50k", "₱50,000.50", "1.5M", "25 thousand") centavo-safely. */
export function parsePesoExpression(raw: string): number | null {
  const cleaned = raw.trim().toLowerCase().replace(/[₱,\s]/g, "").replace(/^php/i, "");
  const match = cleaned.match(/^(-?\d+(?:\.\d+)?)(k|m|thousand|million)?$/i);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  const unit = (match[2] || "").toLowerCase();
  const multiplier =
    unit === "k" || unit === "thousand"
      ? 1_000
      : unit === "m" || unit === "million"
        ? 1_000_000
        : 1;
  return roundPeso(base * multiplier);
}

/** Strips explicit negation/replacement clauses (e.g., "replace worker with Member", "no reject") for lexical auditing. */
function stripNegatedAndReplacedPhrases(prompt: string): string {
  let text = prompt;
  // "replace worker with Member" / "change worker to Member" / "switch worker to Member"
  text = text.replace(
    /\b(?:replace|change|switch|swap|map|rename)\s+(?:the\s+)?["']?[a-z][a-z\s-]{1,28}?["']?\s+(?:with|to|into|as)\b/gi,
    " ",
  );
  // "for the worker step/stage/role"
  text = text.replace(
    /\bfor\s+(?:the\s+)?["']?[a-z][a-z\s-]{1,24}?["']?\s+(?:step|stage|role|part|slot)\b/gi,
    " ",
  );
  // "instead of worker" / "rather than worker" / "not worker" / "without admin" / "no admin"
  text = text.replace(
    /\b(?:instead\s+of|rather\s+than|without|exclude|excluding|remove|removing|drop|no|not|don'?t\s+(?:use|include|add)|do\s+not\s+(?:use|include|add))\s+(?:a\s+|an\s+|the\s+|any\s+)?["']?[a-z][a-z\s-]{1,28}?["']?(?=[,.;!?]|$|\s+(?:and|or|then|to|for|with|on|use|go|route|send)\b)/gi,
    " ",
  );
  return text;
}

/** Extracts monetary numbers mentioned in prose (ignores SLA hours like "24h" / "48 hours"). */
function extractMentionedMonetaryAmounts(prompt: string): number[] {
  const results: number[] = [];
  // Strip explicit SLA phrases like "24 hours", "48h", "3 days", "2d"
  const withoutSla = prompt.replace(
    /\b\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|days?|d|mins?|minutes?)\b/gi,
    " ",
  );
  const regex =
    /(?:(?:₱|php)\s*-?\d[\d,]*(?:\.\d+)?(?:\s*(?:k|m|thousand|million))?\b|-?\d[\d,]*(?:\.\d+)?\s*(?:k|m|thousand|million|pesos?)\b|(?:above|over|under|below|at\s+least|at\s+most|up\s+to|>=|<=|>|<|exceed(?:s|ing)?|threshold(?:\s+of)?)\s+(?:₱|php)?\s*-?\d[\d,]*(?:\.\d+)?(?:\s*(?:k|m|thousand|million))?\b)/gi;

  let m: RegExpExecArray | null;
  while ((m = regex.exec(withoutSla)) !== null) {
    const token = m[0]
      .replace(/^(?:above|over|under|below|at\s+least|at\s+most|up\s+to|>=|<=|>|<|exceed(?:s|ing)?|threshold(?:\s+of)?)\s+/i, "")
      .replace(/\bpesos?\b/i, "")
      .trim();
    const parsed = parsePesoExpression(token);
    if (parsed !== null) results.push(parsed);
  }
  return results;
}

/**
 * Gates 1, 2, 4 (pre-flight), & 5 (pre-flight):
 * Deterministic client + server lexical guard that catches gibberish, prompt injection,
 * nonexistent roles ("worker"), typos ("acounting"), forbidden Admin approvers,
 * disallowed entity capabilities, missing thresholds, invalid peso amounts, and boundary holes.
 */
export function precheckWorkflowAiPrompt(input: {
  prompt: string;
  entityType: string;
  validRoles: readonly AiWorkflowRoleOption[];
  hasConversationHistory?: boolean;
  conversationText?: string;
  budgetMonetaryLock?: WorkflowAiBudgetMonetaryLock;
}): AiWorkflowClarification[] {
  const clarifications: AiWorkflowClarification[] = [];
  const trimmed = input.prompt.trim();
  const caps = getWorkflowEntityCapabilities(input.entityType);
  const entityLabel = getEntityLabel(input.entityType);
  const allowedRoleKeys = new Set(input.validRoles.map((r) => r.key));
  const roleLabelList = formatRoleAvailabilityList(input.validRoles);

  // Gate 1: Empty / length / injection / gibberish / ultra-vague
  if (!trimmed) {
    return [
      {
        code: "ambiguous_request",
        message: "Describe the approval stages, roles, or edits you want before generating a flow.",
      },
    ];
  }
  if (trimmed.length > WORKFLOW_AI_PROMPT_MAX_LENGTH) {
    return [
      {
        code: "invalid_numeric_rule",
        message: `Prompt exceeds the ${WORKFLOW_AI_PROMPT_MAX_LENGTH.toLocaleString("en-US")}-character limit.`,
      },
    ];
  }
  if (PROMPT_INJECTION_PATTERNS.some((re) => re.test(trimmed))) {
    return [
      {
        code: "out_of_scope",
        message: `I only build and edit eFlow Approval Flows. Describe the approval roles, steps, or rules you want for ${entityLabel}.`,
      },
    ];
  }

  const lettersOnly = trimmed.replace(/[^a-zA-Z]/g, "");
  const tokens = trimmed.toLowerCase().match(/[a-z0-9₱]+/g) || [];
  const hasVowels = /[aeiou]/i.test(lettersOnly);
  const matchesAnyValidRole = input.validRoles.some((r) => {
    const normLabel = normalizeText(r.label);
    const normKey = normalizeText(r.key);
    const normPrompt = normalizeText(trimmed);
    return (
      (normLabel && normPrompt.includes(normLabel)) ||
      (normKey && normPrompt.includes(normKey))
    );
  });

  if (
    !matchesAnyValidRole &&
    (lettersOnly.length < 2 ||
      (tokens.length === 1 && !hasVowels && tokens[0].length >= 4) ||
      /^([a-z])\1{3,}$/i.test(lettersOnly))
  ) {
    return [
      {
        code: "out_of_scope",
        message: `Can't proceed — that doesn't describe an approval flow. Tell me which real eFlow roles should review ${entityLabel} (available: ${roleLabelList}).`,
        quickReplies: getEntityStarterPrompts(input.entityType).slice(0, 2),
      },
    ];
  }

  const vagueOnlyPattern =
    /^(?:hi|hello|hey|yo|sup|help|test|testing|make\s+(?:a\s+)?(?:good\s+)?flow|build\s+(?:a\s+)?flow|create\s+(?:a\s+)?flow|make\s+it\s+better|fix\s+it|optimize\s+it|do\s+it|anything|whatever)[.!?]*$/i;
  if (!input.hasConversationHistory && vagueOnlyPattern.test(trimmed)) {
    return [
      {
        code: "ambiguous_request",
        message: `Can't proceed — please be more specific about which approval roles and rules you want for ${entityLabel}. Available roles: ${roleLabelList}.`,
        quickReplies: getEntityStarterPrompts(input.entityType).slice(0, 3),
      },
    ];
  }

  // Strip negated / replaced references before role/capability scanning
  const activeText = stripNegatedAndReplacedPhrases(trimmed);

  // Build exact valid phrase registry (including custom roles!) so valid roles are never false-flagged
  const validExactTerms = new Set<string>();
  const validTokens = new Set<string>();
  for (const r of input.validRoles) {
    const nl = normalizeText(r.label);
    const nk = normalizeText(r.key);
    if (nl) {
      validExactTerms.add(nl);
      nl.split(" ").forEach((t) => {
        if (t.length >= 2) validTokens.add(t);
      });
    }
    if (nk) {
      validExactTerms.add(nk);
      nk.split(" ").forEach((t) => {
        if (t.length >= 2) validTokens.add(t);
      });
    }
  }
  // Safe canonical abbreviations
  validExactTerms.add("head");
  validExactTerms.add("office head");
  validExactTerms.add("accounting");
  validExactTerms.add("accountant");
  validExactTerms.add("accounting staff");
  validExactTerms.add("member");
  validExactTerms.add("members");
  validExactTerms.add("nearest lead");

  // Gate 3 (pre-flight): Forbidden Admin / Super Admin operational approver
  if (/\b(?:super\s+)?admin(?:istrator)?s?\b/i.test(activeText)) {
    clarifications.push({
      code: "forbidden_admin_role",
      mentionedText: "Admin",
      message:
        'Can\'t proceed — "Admin" / "Super Admin" cannot be assigned as an operational approver (Separation of Duties). Choose an operational role such as Office Head or Accounting Staff.',
      suggestedRoleKeys: ["head", "accounting_staff"].filter((k) => allowedRoleKeys.has(k)),
      quickReplies: ["Use Office Head instead of Admin", "Use Accounting Staff instead of Admin"],
    });
  }

  // Gate 4 (pre-flight): Disallowed dynamic sub-roles explicitly requested for this entityType
  for (const sub of SUBROLE_PHRASES) {
    if (sub.pattern.test(activeText) && !caps.allowedSubRoles.includes(sub.key)) {
      const allowedSubLabels = caps.allowedSubRoles
        .map((k) => getProjectSubRoleMeta(k)?.label || k)
        .join(", ");
      const altKeys = [
        ...caps.allowedSubRoles,
        "head",
        "accounting_staff",
      ].filter((k, idx, arr) => allowedRoleKeys.has(k) && arr.indexOf(k) === idx);
      clarifications.push({
        code: "disallowed_subrole",
        mentionedText: sub.label,
        message: `Can't proceed — "${sub.label}" isn't available on ${entityLabel} flows because this request has no ${sub.label.toLowerCase()} context.${allowedSubLabels ? ` Permitted dynamic lead roles here: ${allowedSubLabels}.` : ""} Available roles: ${roleLabelList}.`,
        suggestedRoleKeys: altKeys.slice(0, 3),
        quickReplies: altKeys.slice(0, 2).map((k) => {
          const found = input.validRoles.find((r) => r.key === k);
          return `Use ${found?.label || k} instead of ${sub.label}`;
        }),
      });
    }
  }

  // Mask out all matched valid role phrases before checking external non-eFlow roles & ambiguous "staff"
  let residualText = activeText;
  const sortedValidPhrases = Array.from(validExactTerms).sort((a, b) => b.length - a.length);
  for (const phrase of sortedValidPhrases) {
    if (phrase.length < 3) continue;
    const re = new RegExp(`\\b${escapeRegex(phrase).replace(/\s+/g, "[\\s_-]+")}\\b`, "gi");
    residualText = residualText.replace(re, " ");
  }

  // Gate 2A: External non-eFlow job titles (e.g. "worker", "supervisor", "mayor", "HR")
  const flaggedExternal = new Set<string>();
  for (const item of EXTERNAL_NON_EFLOW_ROLE_TERMS) {
    const normTerm = normalizeText(item.term);
    // If a live custom role literally matches this term (e.g. someone named a custom role "Auditor"), allow it!
    if (validExactTerms.has(normTerm)) continue;
    if (item.pattern.test(residualText) && !flaggedExternal.has(normTerm)) {
      flaggedExternal.add(normTerm);
      const validSuggestions = item.suggestions.filter((k) => allowedRoleKeys.has(k));
      const fallbackSuggestions =
        validSuggestions.length > 0
          ? validSuggestions
          : input.validRoles.slice(0, 3).map((r) => r.key);
      clarifications.push({
        code: "unknown_role",
        mentionedText: item.term,
        message: `Can't proceed — there isn't a "${item.term}" role in eFlow. Available roles for ${entityLabel} are: ${roleLabelList}. Can you clarify which existing role should handle that step?`,
        suggestedRoleKeys: fallbackSuggestions,
        quickReplies: fallbackSuggestions.slice(0, 3).map((k) => {
          const found = input.validRoles.find((r) => r.key === k);
          return `Use ${found?.label || k} instead of ${item.term}`;
        }),
      });
    }
  }

  // Gate 2B: Ambiguous generic "staff" (only after "Accounting Staff" and custom roles were stripped!)
  if (/\bstaffs?\b/i.test(residualText)) {
    const staffOptions = ["accounting_staff", "member"].filter((k) => allowedRoleKeys.has(k));
    clarifications.push({
      code: "ambiguous_role",
      mentionedText: "staff",
      message: `Can't proceed — "staff" is too broad. Did you mean Accounting Staff, Member, or another specific role? Available roles: ${roleLabelList}.`,
      suggestedRoleKeys: staffOptions,
      quickReplies: staffOptions.map((k) => {
        const found = input.validRoles.find((r) => r.key === k);
        return `Use ${found?.label || k} instead of staff`;
      }),
    });
  }

  // Gate 2C: Fuzzy near-miss typo detector on real role words (never silent-swaps!)
  if (clarifications.every((c) => c.code !== "unknown_role")) {
    const roleWordsToCompare: Array<{ word: string; role: AiWorkflowRoleOption }> = [];
    for (const r of input.validRoles) {
      const words = normalizeText(r.label).split(" ");
      for (const w of words) {
        if (w.length >= 5 && w !== "staff" && w !== "office" && w !== "nearest") {
          roleWordsToCompare.push({ word: w, role: r });
        }
      }
    }
    const residualWords = (residualText.toLowerCase().match(/\b[a-z]{5,}\b/g) || []).filter(
      (w) => !SAFE_ENGLISH_STOPWORDS.has(w) && !validTokens.has(w),
    );
    const seenTypos = new Set<string>();
    for (const token of residualWords) {
      if (seenTypos.has(token)) continue;
      let bestMatch: { dist: number; role: AiWorkflowRoleOption } | null = null;
      for (const candidate of roleWordsToCompare) {
        if (Math.abs(token.length - candidate.word.length) > 2) continue;
        const dist = levenshtein(token, candidate.word);
        const maxAllowed = candidate.word.length >= 7 ? 2 : 1;
        if (dist > 0 && dist <= maxAllowed && (!bestMatch || dist < bestMatch.dist)) {
          bestMatch = { dist, role: candidate.role };
        }
      }
      if (bestMatch) {
        seenTypos.add(token);
        clarifications.push({
          code: "unknown_role",
          mentionedText: token,
          message: `Can't proceed — "${token}" isn't a recognized role in eFlow. Did you mean ${bestMatch.role.label}? Available roles: ${roleLabelList}.`,
          suggestedRoleKeys: [bestMatch.role.key],
          quickReplies: [`Use ${bestMatch.role.label} instead of ${token}`],
        });
      }
    }
  }

  // Gate 4B (pre-flight): Disallowed Amount Check on non-financial flows
  const mentionsAmountRule =
    /(?:₱|\bphp\b|\bpesos?\b|\bamount\s+check\b|\bthreshold\b|\b(?:above|over|under|below|at\s+least|>=|<=|>|<)\s*(?:₱|php)?\s*\d|\b\d+(?:\.\d+)?\s*(?:k|m|thousand|million)\b|\b(?:big|large|high|small)\s+(?:amounts?|budgets?|expenses?|values?)\b)/i.test(
      activeText,
    );
  if (!caps.allowAmountCheck && mentionsAmountRule) {
    clarifications.push({
      code: "disallowed_amount_check",
      message: `Can't proceed — Amount Check / peso threshold rules are only supported on financial flows, not ${entityLabel}. Describe the review steps without an amount split.`,
      quickReplies: ["Build this flow without any amount check"],
    });
  }

  // Gate 4C (pre-flight): Disallowed permanent Rejection on work review / closeout flows
  const asksForRejection =
    /\b(?:reject|rejection|rejected|deny|denied|disapprove|disapproved)\b/i.test(activeText);
  if (!caps.allowRejection && asksForRejection) {
    clarifications.push({
      code: "disallowed_rejection",
      message: `Can't proceed — ${entityLabel} does not support permanent Rejection. Reviewers use "Send back for revision" so the assignee can fix and resubmit. Should I build it with Send back for revision instead?`,
      quickReplies: ["Use Send back for revision instead of Rejection"],
    });
  }

  // Gate 5 (pre-flight): Monetary bounds, live Office Petty Cash cap, missing threshold, & exact boundary holes
  if (caps.allowAmountCheck) {
    const promptAmounts = extractMentionedMonetaryAmounts(activeText);
    const historyAmounts = input.conversationText
      ? extractMentionedMonetaryAmounts(input.conversationText)
      : [];
    const officePettyCashCap =
      input.budgetMonetaryLock?.officePettyCashCap &&
      input.budgetMonetaryLock.officePettyCashCap > 0
        ? input.budgetMonetaryLock.officePettyCashCap
        : 30000;

    for (const amt of promptAmounts) {
      if (amt <= 0) {
        clarifications.push({
          code: "invalid_numeric_rule",
          message: `Can't proceed — amount thresholds must be greater than ₱0.00 (you entered ${formatPeso(amt)}). Specify a positive amount between ₱0.01 and ${formatPeso(INPUT_LIMITS.MONEY_MAX_LINE)}.`,
        });
      } else if (amt > INPUT_LIMITS.MONEY_MAX_LINE) {
        clarifications.push({
          code: "invalid_numeric_rule",
          message: `Can't proceed — ${formatPeso(amt)} exceeds the maximum allowed threshold (${formatPeso(INPUT_LIMITS.MONEY_MAX_LINE)}).`,
        });
      } else if (
        input.entityType === "office_petty_cash" &&
        toCentavos(amt) > toCentavos(officePettyCashCap)
      ) {
        clarifications.push({
          code: "exceeds_petty_cash_cap",
          message: `Can't proceed — ${formatPeso(amt)} exceeds the Office Petty Cash Revolving Fund Cap (${formatPeso(officePettyCashCap)}) configured in Office Budget.`,
        });
      }
    }

    const vagueMagnitude =
      /\b(?:big|large|high|huge|major|expensive|small|low|minor)\s+(?:amounts?|requests?|expenses?|values?|cash|budgets?|advances?)\b/i.test(
        activeText,
      );
    if (vagueMagnitude && promptAmounts.length === 0 && historyAmounts.length === 0) {
      const sampleHigh =
        input.entityType === "office_petty_cash"
          ? Math.min(10000, officePettyCashCap)
          : 10000;
      const sampleLow =
        input.entityType === "office_petty_cash"
          ? Math.min(5000, officePettyCashCap)
          : 5000;
      clarifications.push({
        code: "missing_threshold",
        message: `Can't proceed — you mentioned splitting by amount size without giving an exact peso threshold. Specify the exact ₱ amount (for example, ${formatPeso(sampleLow)} or ${formatPeso(sampleHigh)}) so I don't guess.`,
        quickReplies: [
          `Use ${formatPeso(sampleHigh)} and above for the higher tier`,
          `Use ${formatPeso(sampleLow)} and above for the higher tier`,
        ],
      });
    }

    // Exact-boundary gap detection: "above 50k ... below 50k" without inclusive operator
    const strictUpperMatch = activeText.match(
      /\b(?:strictly\s+)?(?:above|over|more\s+than|greater\s+than)\s+(?:₱|php)?\s*(\d[\d,]*(?:\.\d+)?\s*(?:k|m|thousand|million)?)\b/i,
    );
    const strictLowerMatch = activeText.match(
      /\b(?:strictly\s+)?(?:below|under|less\s+than)\s+(?:₱|php)?\s*(\d[\d,]*(?:\.\d+)?\s*(?:k|m|thousand|million)?)\b/i,
    );
    const hasInclusivePhrase =
      /(?:>=|<=|\d[\d,]*(?:\.\d+)?\s*(?:k|m|thousand|million)?\s+(?:and\s+(?:above|up|over|more|below|under|less)|or\s+(?:more|above|higher|less|below|lower))\b|\bat\s+(?:least|most)\b|\bup\s+to\b|\botherwise\b|\belse\b)/i.test(
        activeText,
      );
    if (strictUpperMatch && strictLowerMatch && !hasInclusivePhrase) {
      const upperVal = parsePesoExpression(strictUpperMatch[1]);
      const lowerVal = parsePesoExpression(strictLowerMatch[1]);
      if (upperVal !== null && lowerVal !== null && toCentavos(upperVal) === toCentavos(lowerVal)) {
        const formatted = formatPeso(upperVal);
        clarifications.push({
          code: "ambiguous_threshold_boundary",
          message: `Can't proceed — you specified "above ${formatted}" and "below ${formatted}", leaving exact ${formatted} unassigned. Should exact ${formatted} follow the upper tier (≥ ${formatted}) or lower tier (≤ ${formatted})?`,
          quickReplies: [
            `Include exact ${formatted} in the upper tier (≥ ${formatted})`,
            `Include exact ${formatted} in the lower tier (≤ ${formatted})`,
          ],
        });
      }
    }
  }

  // Gate 5B (pre-flight): Explicit out-of-range SLA hours in prompt
  const slaRegex = /\b(-?\d+)\s*(?:hours?|hrs?)\b/gi;
  let slaMatch: RegExpExecArray | null;
  while ((slaMatch = slaRegex.exec(activeText)) !== null) {
    const hrs = Number(slaMatch[1]);
    if (Number.isFinite(hrs) && (hrs < WORKFLOW_SLA_MIN_HOURS || hrs > WORKFLOW_SLA_MAX_HOURS)) {
      clarifications.push({
        code: "invalid_numeric_rule",
        message: `Can't proceed — Target SLA must be between ${WORKFLOW_SLA_MIN_HOURS} and ${WORKFLOW_SLA_MAX_HOURS.toLocaleString("en-US")} hours (you entered ${hrs} hours).`,
      });
    }
  }

  // Deduplicate clarifications by code + mentionedText
  const deduped: AiWorkflowClarification[] = [];
  const seenKey = new Set<string>();
  for (const item of clarifications) {
    const sig = `${item.code}:${(item.mentionedText || "").toLowerCase()}`;
    if (!seenKey.has(sig)) {
      seenKey.add(sig);
      deduped.push(item);
    }
  }

  return deduped;
}

/** Strips DeepSeek <think>...</think> wrappers and markdown code fences before JSON.parse. */
export function stripThinkingAndParseJson<T = unknown>(rawText: string): T | null {
  if (!rawText || typeof rawText !== "string") return null;
  let cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Fallback: extract first balanced JSON object
    const startIdx = cleaned.indexOf("{");
    const endIdx = cleaned.lastIndexOf("}");
    if (startIdx >= 0 && endIdx > startIdx) {
      try {
        return JSON.parse(cleaned.slice(startIdx, endIdx + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function getRoleHierarchyRank(roleKey: string): number | null {
  switch (roleKey) {
    case "subtask_lead":
      return 1;
    case "task_lead":
    case "nearest_lead":
    case "member":
      return 2;
    case "project_lead":
      return 3;
    case "head":
      return 5;
    default:
      return null; // Accounting Staff & custom roles can sit flexibly (certification or disbursement)
  }
}

function formatGatewayBranchLabel(op: "gte" | "gt" | "lte" | "lt", amount: number): string {
  return formatConditionBranchLabel(op, amount);
}

function clampLabel(raw: string | undefined, fallback: string, maxLen = 78): string {
  const clean = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  return (clean || fallback).slice(0, maxLen);
}

/** Computes a clean Before -> After diff between current canvas and proposed graph. */
export function computeWorkflowDiff(
  currentNodes: readonly WorkflowNodeRecord[],
  currentEdges: readonly WorkflowEdgeRecord[],
  nextNodes: readonly WorkflowNodeRecord[],
  nextEdges: readonly WorkflowEdgeRecord[],
  roleLabels: Record<string, string>,
): AiWorkflowDiffItem[] {
  const diff: AiWorkflowDiffItem[] = [];

  const describeRole = (roleKey: string | null | undefined) => {
    if (!roleKey) return "Unassigned";
    return getProjectSubRoleMeta(roleKey)?.label || roleLabels[roleKey] || roleKey;
  };

  const prevRoleSteps = currentNodes.filter((n) => n.nodeType === "role_step");
  const nextRoleSteps = nextNodes.filter((n) => n.nodeType === "role_step");
  const prevRoleCounts = new Map<string, WorkflowNodeRecord[]>();
  for (const n of prevRoleSteps) {
    const k = n.targetRoleKey || "";
    const arr = prevRoleCounts.get(k) || [];
    arr.push(n);
    prevRoleCounts.set(k, arr);
  }
  const matchedPrevIds = new Set<string>();

  for (const n of nextRoleSteps) {
    const k = n.targetRoleKey || "";
    const candidates = (prevRoleCounts.get(k) || []).filter((c) => !matchedPrevIds.has(c.id));
    if (candidates.length === 0) {
      const sla = formatSlaCompact(n.slaHours);
      diff.push({
        kind: "added",
        text: `Stage "${n.label}" (${describeRole(k)}${sla ? ` · ${sla}` : ""})`,
      });
    } else {
      const prev = candidates[0];
      matchedPrevIds.add(prev.id);
      if (prev.slaHours !== n.slaHours) {
        diff.push({
          kind: "updated",
          text: `${describeRole(k)} SLA: ${formatSlaCompact(prev.slaHours) || "None"} → ${formatSlaCompact(n.slaHours) || "None"}`,
        });
      }
    }
  }
  for (const prev of prevRoleSteps) {
    if (!matchedPrevIds.has(prev.id)) {
      diff.push({
        kind: "removed",
        text: `Stage "${prev.label}" (${describeRole(prev.targetRoleKey)})`,
      });
    }
  }

  // Gateways diff
  const prevGateways = currentNodes.filter((n) => n.nodeType === "condition_gateway");
  const nextGateways = nextNodes.filter((n) => n.nodeType === "condition_gateway");
  const prevGwSigs = new Set(
    prevGateways.map((g) => `${g.configJson?.op || "gte"}:${roundPeso(Number(g.configJson?.value || 0))}`),
  );
  const nextGwSigs = new Set(
    nextGateways.map((g) => `${g.configJson?.op || "gte"}:${roundPeso(Number(g.configJson?.value || 0))}`),
  );
  for (const g of nextGateways) {
    const op = (g.configJson?.op as "gte" | "gt" | "lte" | "lt") || "gte";
    const val = roundPeso(Number(g.configJson?.value || 0));
    if (!prevGwSigs.has(`${op}:${val}`)) {
      diff.push({ kind: "added", text: `Amount Check: ${formatGatewayBranchLabel(op, val)}` });
    }
  }
  for (const g of prevGateways) {
    const op = (g.configJson?.op as "gte" | "gt" | "lte" | "lt") || "gte";
    const val = roundPeso(Number(g.configJson?.value || 0));
    if (!nextGwSigs.has(`${op}:${val}`)) {
      diff.push({ kind: "removed", text: `Amount Check: ${formatGatewayBranchLabel(op, val)}` });
    }
  }

  // Rejection stage diff
  const hadReject = currentNodes.some((n) => n.nodeType === "terminal_rejected");
  const hasReject = nextNodes.some((n) => n.nodeType === "terminal_rejected");
  if (!hadReject && hasReject) {
    diff.push({ kind: "added", text: "Rejection outcome stage" });
  } else if (hadReject && !hasReject) {
    diff.push({ kind: "removed", text: "Rejection outcome stage" });
  }

  // Revision paths diff
  const prevReturns = currentEdges.filter((e) => e.edgeType === "return_for_revision").length;
  const nextReturns = nextEdges.filter((e) => e.edgeType === "return_for_revision").length;
  if (prevReturns === 0 && nextReturns > 0) {
    diff.push({ kind: "added", text: "Send back for revision path(s)" });
  } else if (prevReturns > 0 && nextReturns === 0) {
    diff.push({ kind: "removed", text: "Send back for revision path(s)" });
  }

  return diff;
}

/**
 * Full 13-Gate Deterministic Compiler & Verifier.
 * Converts an AI-produced declarative spec into validated, auto-laid-out ReactFlow nodes & edges,
 * enforces Rule 6 Office Budget Monetary Lock (Gate 13), runs boundary simulations,
 * checks live staffing & SoD deadlocks, and computes Health + Diff.
 */
export function compileAndVerifyAiWorkflow(
  raw: AiWorkflowRawResponse,
  options: WorkflowAiCompileOptions,
): AiWorkflowCompiledResult {
  const validRoles = buildAllowedWorkflowRoles(
    options.entityType,
    options.assignableRoles,
    options.staff,
  );
  const roleMap = new Map(validRoles.map((r) => [r.key, r]));
  const roleLabels: Record<string, string> = {};
  for (const r of validRoles) roleLabels[r.key] = r.label;
  const roleListText = formatRoleAvailabilityList(validRoles);
  const caps = getWorkflowEntityCapabilities(options.entityType);
  const entityLabel = getEntityLabel(options.entityType);
  const mode: "replace" | "modify" = raw.mode === "modify" ? "modify" : "replace";

  // Gate 1 & 2 re-check on latest user prompt (guarantees Local AI & Gemini obey lexical rules identically)
  if (options.latestUserPrompt) {
    const promptBlockers = precheckWorkflowAiPrompt({
      prompt: options.latestUserPrompt,
      entityType: options.entityType,
      validRoles,
      hasConversationHistory: Boolean(options.conversationText),
      conversationText: options.conversationText,
      budgetMonetaryLock: options.budgetMonetaryLock,
    });
    if (promptBlockers.length > 0) {
      return {
        status: "needs_clarification",
        mode,
        assistantMessage: promptBlockers[0].message,
        clarifications: promptBlockers,
        validRoles,
      };
    }
  }

  // Check LLM's own extractedRoleMentions for any unresolved roles
  const llmUnresolved: AiWorkflowClarification[] = [];
  if (Array.isArray(raw.extractedRoleMentions)) {
    for (const mention of raw.extractedRoleMentions) {
      const rawText = String(mention?.rawText || "").trim();
      const matched = mention?.matchedRoleKey ? String(mention.matchedRoleKey).trim() : null;
      if (!rawText) continue;
      if (!matched || !roleMap.has(matched)) {
        if (matched && FORBIDDEN_ROLE_KEYS.has(matched)) {
          llmUnresolved.push({
            code: "forbidden_admin_role",
            mentionedText: rawText,
            message: `Can't proceed — "${rawText}" cannot be an operational approver (Separation of Duties). Choose an operational role such as Office Head or Accounting Staff.`,
            suggestedRoleKeys: ["head", "accounting_staff"].filter((k) => roleMap.has(k)),
          });
        } else {
          llmUnresolved.push({
            code: "unknown_role",
            mentionedText: rawText,
            message: `Can't proceed — there isn't a "${rawText}" role in eFlow. Available roles for ${entityLabel} are: ${roleListText}. Please specify which existing role should handle that step.`,
            suggestedRoleKeys: validRoles.slice(0, 3).map((r) => r.key),
            quickReplies: validRoles.slice(0, 3).map((r) => `Use ${r.label} instead of ${rawText}`),
          });
        }
      }
    }
  }

  if (raw.status === "needs_clarification" || !raw.spec || llmUnresolved.length > 0) {
    const mergedClarifications: AiWorkflowClarification[] = [
      ...llmUnresolved,
      ...(Array.isArray(raw.clarifications) ? raw.clarifications : []),
    ].map((c) => ({
      ...c,
      suggestedRoleKeys: Array.isArray(c.suggestedRoleKeys)
        ? c.suggestedRoleKeys.filter((k) => roleMap.has(k))
        : undefined,
    }));

    if (mergedClarifications.length === 0) {
      mergedClarifications.push({
        code: "ambiguous_request",
        message:
          raw.assistantMessage?.trim() ||
          `Can't proceed — please clarify the approval roles and rules for ${entityLabel}. Available roles: ${roleListText}.`,
        quickReplies: getEntityStarterPrompts(options.entityType).slice(0, 2),
      });
    }

    return {
      status: "needs_clarification",
      mode,
      assistantMessage:
        raw.assistantMessage?.trim() || mergedClarifications[0].message,
      clarifications: mergedClarifications,
      validRoles,
    };
  }

  const spec = raw.spec;
  const specNodes = Array.isArray(spec.nodes) ? spec.nodes : [];
  const specEdges = Array.isArray(spec.edges) ? spec.edges : [];
  const blockers: AiWorkflowClarification[] = [];
  const advisories: AiWorkflowAdvisory[] = [];

  // Gate 3, 4, 5, 7: Validate every declarative node strictly
  const roleSpecNodes = specNodes.filter(
    (n): n is Extract<AiWorkflowSpecNode, { kind: "role_step" }> => n?.kind === "role_step",
  );
  const gatewaySpecNodes = specNodes.filter(
    (n): n is Extract<AiWorkflowSpecNode, { kind: "condition_gateway" }> =>
      n?.kind === "condition_gateway",
  );

  if (roleSpecNodes.length === 0) {
    blockers.push({
      code: "invalid_structure",
      message: `Can't proceed — an approval flow must include at least one operational Approval Stage. Available roles for ${entityLabel}: ${roleListText}.`,
    });
  }

  if (gatewaySpecNodes.length > WORKFLOW_AI_MAX_GATEWAYS) {
    blockers.push({
      code: "excessive_complexity",
      message: `Can't proceed — keep Amount Checks to at most ${WORKFLOW_AI_MAX_GATEWAYS} tiers per flow so routing stays clear and auditable (proposed ${gatewaySpecNodes.length}).`,
    });
  }

  for (const node of roleSpecNodes) {
    const key = String(node.targetRoleKey || "").trim();
    if (FORBIDDEN_ROLE_KEYS.has(key)) {
      blockers.push({
        code: "forbidden_admin_role",
        mentionedText: key,
        message: `Can't proceed — "${key}" cannot be assigned as an operational approver (Separation of Duties).`,
        suggestedRoleKeys: ["head", "accounting_staff"].filter((k) => roleMap.has(k)),
      });
      continue;
    }
    if (!roleMap.has(key)) {
      if (isProjectSubRoleKey(key)) {
        const subMeta = getProjectSubRoleMeta(key);
        blockers.push({
          code: "disallowed_subrole",
          mentionedText: subMeta?.label || key,
          message: `Can't proceed — "${subMeta?.label || key}" isn't allowed on ${entityLabel} flows. Available roles: ${roleListText}.`,
          suggestedRoleKeys: validRoles.slice(0, 3).map((r) => r.key),
        });
      } else {
        blockers.push({
          code: "unknown_role",
          mentionedText: key || node.label,
          message: `Can't proceed — role "${key || node.label}" does not exist in eFlow. Available roles for ${entityLabel}: ${roleListText}.`,
          suggestedRoleKeys: validRoles.slice(0, 3).map((r) => r.key),
        });
      }
    }
    if (node.slaHours !== undefined && node.slaHours !== null) {
      const hrs = Number(node.slaHours);
      if (
        !Number.isInteger(hrs) ||
        hrs < WORKFLOW_SLA_MIN_HOURS ||
        hrs > WORKFLOW_SLA_MAX_HOURS
      ) {
        blockers.push({
          code: "invalid_numeric_rule",
          message: `Can't proceed — Target SLA on "${node.label}" must be a whole number between ${WORKFLOW_SLA_MIN_HOURS} and ${WORKFLOW_SLA_MAX_HOURS.toLocaleString("en-US")} hours.`,
        });
      }
    }
  }

  const officePettyCashCap =
    options.budgetMonetaryLock?.officePettyCashCap &&
    options.budgetMonetaryLock.officePettyCashCap > 0
      ? options.budgetMonetaryLock.officePettyCashCap
      : 30000;

  for (const gw of gatewaySpecNodes) {
    if (!caps.allowAmountCheck) {
      blockers.push({
        code: "disallowed_amount_check",
        message: `Can't proceed — Amount Check "${gw.label}" is not allowed on ${entityLabel} flows (no ₱ request amount).`,
        quickReplies: ["Build this flow without any amount check"],
      });
      continue;
    }
    const amt = roundPeso(Number(gw.amount));
    if (!Number.isFinite(amt) || amt <= 0 || amt > INPUT_LIMITS.MONEY_MAX_LINE) {
      blockers.push({
        code: "invalid_numeric_rule",
        message: `Can't proceed — Amount Check "${gw.label}" must use a peso threshold between ₱0.01 and ${formatPeso(INPUT_LIMITS.MONEY_MAX_LINE)}.`,
      });
    } else if (
      options.entityType === "office_petty_cash" &&
      toCentavos(amt) > toCentavos(officePettyCashCap)
    ) {
      blockers.push({
        code: "exceeds_petty_cash_cap",
        message: `Can't proceed — Amount Check "${gw.label}" (${formatPeso(amt)}) exceeds the Office Petty Cash Revolving Fund Cap (${formatPeso(officePettyCashCap)}) configured in Office Budget.`,
      });
    }
    if (!["gte", "gt", "lte", "lt"].includes(gw.op)) {
      blockers.push({
        code: "invalid_structure",
        message: `Can't proceed — Amount Check "${gw.label}" has an invalid comparison operator.`,
      });
    }
  }

  // Gate 3B: Project Funding MUST include independent Accounting Staff certification (Sir Nonel SoD)
  const hasAccountingStep = roleSpecNodes.some((n) => n.targetRoleKey === "accounting_staff");
  if (options.entityType === "project_funding" && roleSpecNodes.length > 0 && !hasAccountingStep) {
    blockers.push({
      code: "missing_required_accounting_sod",
      message:
        "Can't proceed — Project Funding flows require independent Accounting Staff certification to uphold financial maker-checker Separation of Duties.",
      suggestedRoleKeys: ["accounting_staff"],
      quickReplies: [
        "Include Accounting Staff certification before Office Head",
        "Route Project Funding to Accounting Staff for certification",
      ],
    });
  }

  // Gate 4B: Disallowed permanent Rejection
  if (spec.includeRejection && !caps.allowRejection) {
    blockers.push({
      code: "disallowed_rejection",
      message: `Can't proceed — ${entityLabel} does not support permanent Rejection. Use "Send back for revision" instead.`,
      quickReplies: ["Build with Send back for revision instead of Rejection"],
    });
  }

  if (blockers.length > 0) {
    return {
      status: "needs_clarification",
      mode,
      assistantMessage: blockers[0].message,
      clarifications: blockers,
      validRoles,
    };
  }

  // Materialize real WorkflowNodeRecord[] and WorkflowEdgeRecord[]
  const refToId = new Map<string, string>();
  const startId = crypto.randomUUID();
  const approvedId = crypto.randomUUID();
  const rejectedId = spec.includeRejection && caps.allowRejection ? crypto.randomUUID() : null;
  const stageDefaults = getDefaultStageLabels(options.entityType);

  refToId.set("start", startId);
  refToId.set("approved", approvedId);
  if (rejectedId) refToId.set("rejected", rejectedId);

  const allowedHookSet = new Set(caps.allowedActionHooks);
  const rawHook = spec.actionHook === "none" ? "" : (spec.actionHook ?? "");
  const resolvedHookStr =
    rawHook && allowedHookSet.has(rawHook) ? rawHook : caps.recommendedActionHook;
  const resolvedActionHook: string | null = resolvedHookStr ? resolvedHookStr : null;

  const nodes: WorkflowNodeRecord[] = [
    {
      id: startId,
      versionId: options.versionId,
      nodeKey: "start",
      nodeType: "start",
      label: clampLabel(spec.startLabel, stageDefaults.submission),
      targetRoleKey: null,
      scopeResolution: "same_office_as_requester",
      specificOfficeId: null,
      approvalPolicy: "any_one",
      joinPolicy: "any_incoming",
      requireRemarksOnReturn: true,
      slaHours: null,
      actionHook: null,
      positionX: 0,
      positionY: 0,
      configJson: {},
    },
  ];

  const usedNodeKeys = new Set<string>(["start", "approved", "rejected"]);
  const nextUniqueKey = (prefix: string): string => {
    const base = prefix.replace(/[^a-z0-9_]/gi, "_").toLowerCase().slice(0, 32) || "stage";
    let key = base;
    let idx = 2;
    while (usedNodeKeys.has(key)) {
      key = `${base}_${idx}`;
      idx += 1;
    }
    usedNodeKeys.add(key);
    return key;
  };

  // Track baseline condition_gateway nodeKeys so preserving an unchanged threshold keeps exact Postgres signature parity
  const baselineNodesForKeyMatch =
    options.budgetMonetaryLock?.baselineNodes ?? options.currentNodes;
  const unclaimedBaselineGateways = baselineNodesForKeyMatch.filter(
    (n) => n.nodeType === "condition_gateway",
  );
  const claimedBaselineGwIds = new Set<string>();

  const claimMatchingGatewayNodeKey = (op: string, amount: number): string => {
    const targetCents = toCentavos(amount);
    const match = unclaimedBaselineGateways.find((bg) => {
      if (claimedBaselineGwIds.has(bg.id)) return false;
      const bgField = String(bg.configJson?.field ?? "").trim() || "amount";
      const bgOp = String(bg.configJson?.op ?? "").trim() || "gte";
      const bgVal = Number(bg.configJson?.value);
      return (
        bgField === "amount" &&
        bgOp === op &&
        Number.isFinite(bgVal) &&
        toCentavos(bgVal) === targetCents
      );
    });
    if (match && match.nodeKey && !usedNodeKeys.has(match.nodeKey)) {
      claimedBaselineGwIds.add(match.id);
      usedNodeKeys.add(match.nodeKey);
      return match.nodeKey;
    }
    return nextUniqueKey("amount_check");
  };

  for (const rawNode of specNodes) {
    const id = crypto.randomUUID();
    const ref = String(rawNode.ref || "").trim();
    if (!ref || refToId.has(ref)) continue;
    refToId.set(ref, id);

    if (rawNode.kind === "role_step") {
      const roleInfo = roleMap.get(rawNode.targetRoleKey)!;
      let policy: WorkflowApprovalPolicy =
        rawNode.approvalPolicy === "all_in_scope" ? "all_in_scope" : "any_one";

      // Gate 8A: Normalize pointless all_in_scope on dynamic sub-roles or <= 1 active person roles
      if (
        policy === "all_in_scope" &&
        (roleInfo.kind === "subrole" || (roleInfo.activeCount !== null && roleInfo.activeCount <= 1))
      ) {
        policy = "any_one";
        advisories.push({
          severity: "info",
          title: `Normalized "${rawNode.label}" policy to Any 1 Approver`,
          detail:
            roleInfo.kind === "subrole"
              ? `${roleInfo.label} resolves to a single dynamic lead, so "All Eligible" has no effect.`
              : `${roleInfo.label} currently has ${roleInfo.activeCount ?? 0} active staff, so "Any 1 Approver" avoids unnecessary lock-ins.`,
        });
      }

      // Gate 8B: Live 0-staff warning
      if (roleInfo.kind !== "subrole" && roleInfo.activeCount === 0) {
        advisories.push({
          severity: "warning",
          title: `${roleInfo.label} currently has 0 active staff`,
          detail: `Requests reaching "${rawNode.label}" will stall until at least one active user is assigned "${roleInfo.label}" in People & Accounts.`,
        });
      }

      nodes.push({
        id,
        versionId: options.versionId,
        nodeKey: nextUniqueKey(`role_${rawNode.targetRoleKey}`),
        nodeType: "role_step",
        label: clampLabel(rawNode.label, `${roleInfo.label} Review`),
        targetRoleKey: rawNode.targetRoleKey,
        scopeResolution: "same_office_as_requester",
        specificOfficeId: null,
        approvalPolicy: policy,
        joinPolicy: "any_incoming",
        requireRemarksOnReturn: true,
        slaHours:
          typeof rawNode.slaHours === "number" && Number.isInteger(rawNode.slaHours)
            ? rawNode.slaHours
            : null,
        actionHook: null,
        positionX: 0,
        positionY: 0,
        configJson: {},
      });
    } else if (rawNode.kind === "condition_gateway") {
      const amount = roundPeso(Number(rawNode.amount));
      const op = rawNode.op;
      nodes.push({
        id,
        versionId: options.versionId,
        nodeKey: claimMatchingGatewayNodeKey(op, amount),
        nodeType: "condition_gateway",
        label: clampLabel(rawNode.label, `Check ${formatPeso(amount)}`),
        targetRoleKey: null,
        scopeResolution: "same_office_as_requester",
        specificOfficeId: null,
        approvalPolicy: "any_one",
        joinPolicy: "any_incoming",
        requireRemarksOnReturn: true,
        slaHours: null,
        actionHook: null,
        positionX: 0,
        positionY: 0,
        configJson: { field: "amount", op, value: amount },
      });
    }
  }

  nodes.push({
    id: approvedId,
    versionId: options.versionId,
    nodeKey: "approved",
    nodeType: "terminal_approved",
    label: clampLabel(spec.approvedLabel, stageDefaults.approval),
    targetRoleKey: null,
    scopeResolution: "same_office_as_requester",
    specificOfficeId: null,
    approvalPolicy: "any_one",
    joinPolicy: "any_incoming",
    requireRemarksOnReturn: true,
    slaHours: null,
    actionHook: resolvedActionHook,
    positionX: 0,
    positionY: 0,
    configJson: {},
  });

  if (rejectedId) {
    nodes.push({
      id: rejectedId,
      versionId: options.versionId,
      nodeKey: "rejected",
      nodeType: "terminal_rejected",
      label: clampLabel(spec.rejectionLabel, stageDefaults.rejection || "Request Rejected"),
      targetRoleKey: null,
      scopeResolution: "same_office_as_requester",
      specificOfficeId: null,
      approvalPolicy: "any_one",
      joinPolicy: "any_incoming",
      requireRemarksOnReturn: true,
      slaHours: null,
      actionHook: null,
      positionX: 0,
      positionY: 0,
      configJson: {},
    });
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const edges: WorkflowEdgeRecord[] = [];
  const seenEdgeKeys = new Set<string>();

  const pushEdge = (
    sourceId: string,
    targetId: string,
    edgeType: WorkflowEdgeType,
    rawLabel?: string,
  ) => {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const src = nodeById.get(sourceId);
    const tgt = nodeById.get(targetId);
    if (!src || !tgt) return;
    if (edgeType === "reject" && !rejectedId) return;
    if (tgt.nodeType === "terminal_rejected") edgeType = "reject";
    if (tgt.nodeType === "start") edgeType = "return_for_revision";

    let conditionJson: Record<string, unknown> | null = null;
    let label = rawLabel?.trim() || "";
    let priority = edgeType === "default" ? 20 : 10;

    if (src.nodeType === "condition_gateway") {
      const op = (src.configJson?.op as "gte" | "gt" | "lte" | "lt") || "gte";
      const val = roundPeso(Number(src.configJson?.value || 0));
      if (edgeType === "conditional" || edgeType === "approve") {
        edgeType = "conditional";
        conditionJson = { field: "amount", op, value: val };
        label = formatGatewayBranchLabel(op, val);
        priority = 10;
      } else {
        edgeType = "default";
        conditionJson = null;
        label = "Otherwise";
        priority = 20;
      }
    } else if (!label) {
      if (edgeType === "return_for_revision") label = "Send back";
      else if (edgeType === "reject") label = "Reject";
      else if (src.nodeType === "start") label = "Submit";
      else label = tgt.nodeType === "terminal_approved" ? "Approve" : "Forward";
    }

    const sig = `${sourceId}::${targetId}::${edgeType}`;
    if (seenEdgeKeys.has(sig)) return;
    seenEdgeKeys.add(sig);

    edges.push({
      id: crypto.randomUUID(),
      versionId: options.versionId,
      sourceNodeId: sourceId,
      targetNodeId: targetId,
      edgeType,
      label: clampLabel(label, "Continue", 56),
      priority,
      conditionJson,
    });
  };

  for (const rawEdge of specEdges) {
    const srcId = refToId.get(String(rawEdge.from || "").trim());
    const tgtId = refToId.get(String(rawEdge.to || "").trim());
    if (!srcId || !tgtId) continue;
    pushEdge(srcId, tgtId, rawEdge.edgeType, rawEdge.label);
  }

  // Filter out any invalid return_for_revision edges and add clean Send back to Submission where appropriate
  const forwardOnly = edges.filter((e) => e.edgeType !== "return_for_revision");
  const validReturnEdges: WorkflowEdgeRecord[] = [];
  for (const edge of edges) {
    if (edge.edgeType !== "return_for_revision") continue;
    const validTargets = getValidReturnTargets(edge.sourceNodeId, nodes, forwardOnly);
    if (validTargets.some((t) => t.id === edge.targetNodeId)) {
      validReturnEdges.push(edge);
    }
  }
  const finalEdges: WorkflowEdgeRecord[] = [...forwardOnly, ...validReturnEdges];

  // Auto-attach clean "Send back" to Submission on role_step stages unless explicitly disabled
  if (spec.includeSendBack !== false) {
    const hasReturnFrom = new Set(
      finalEdges.filter((e) => e.edgeType === "return_for_revision").map((e) => e.sourceNodeId),
    );
    for (const node of nodes) {
      if (node.nodeType === "role_step" && !hasReturnFrom.has(node.id)) {
        finalEdges.push({
          id: crypto.randomUUID(),
          versionId: options.versionId,
          sourceNodeId: node.id,
          targetNodeId: startId,
          edgeType: "return_for_revision",
          label: "Send back",
          priority: 30,
          conditionJson: null,
        });
      }
    }
  }

  // If Rejection stage exists, ensure every role_step can reject if none are wired yet
  if (rejectedId) {
    const anyRejectWired = finalEdges.some((e) => e.edgeType === "reject");
    if (!anyRejectWired) {
      for (const node of nodes) {
        if (node.nodeType === "role_step") {
          finalEdges.push({
            id: crypto.randomUUID(),
            versionId: options.versionId,
            sourceNodeId: node.id,
            targetNodeId: rejectedId,
            edgeType: "reject",
            label: "Reject",
            priority: 40,
            conditionJson: null,
          });
        }
      }
    }
  }

  // Gate 7: Topology & Hierarchy Logic Checks (duplicate consecutive role, redundant nearest_lead, inverted order, path bloat)
  const topologyBlockers: AiWorkflowClarification[] = [];
  const forwardAdj = new Map<string, string[]>();
  for (const n of nodes) forwardAdj.set(n.id, []);
  for (const e of finalEdges) {
    if (e.edgeType !== "return_for_revision" && e.edgeType !== "reject") {
      forwardAdj.get(e.sourceNodeId)?.push(e.targetNodeId);
    }
  }

  for (const edge of finalEdges) {
    if (edge.edgeType === "return_for_revision" || edge.edgeType === "reject") continue;
    const src = nodeById.get(edge.sourceNodeId);
    const tgt = nodeById.get(edge.targetNodeId);
    if (!src || !tgt || src.nodeType !== "role_step" || tgt.nodeType !== "role_step") continue;

    // 7A: Consecutive duplicate role
    if (src.targetRoleKey && src.targetRoleKey === tgt.targetRoleKey) {
      const rName = roleLabels[src.targetRoleKey] || src.targetRoleKey;
      topologyBlockers.push({
        code: "duplicate_consecutive_role",
        message: `Can't proceed — "${src.label}" and "${tgt.label}" assign the exact same role (${rName}) back-to-back, which creates a redundant double-click loop.`,
        quickReplies: [`Keep a single ${rName} stage instead`],
      });
    }

    // 7B: Redundant Nearest Work Lead -> Subtask/Task Lead
    if (
      src.targetRoleKey === "nearest_lead" &&
      (tgt.targetRoleKey === "subtask_lead" || tgt.targetRoleKey === "task_lead")
    ) {
      const tgtName = roleLabels[tgt.targetRoleKey] || tgt.targetRoleKey;
      topologyBlockers.push({
        code: "redundant_nearest_lead",
        message: `Can't proceed — Nearest Work Lead already auto-climbs Subtask Lead → Task Lead → Project Lead → Office Head. Chaining it into ${tgtName} creates a duplicate review.`,
        quickReplies: ["Use Nearest Work Lead only", "Use Nearest Work Lead then Office Head"],
      });
    }

    // 7C: Inverted authority hierarchy (e.g. Office Head -> Member / Task Lead / Project Lead)
    if (!options.allowInvertedHierarchy) {
      const srcRank = src.targetRoleKey ? getRoleHierarchyRank(src.targetRoleKey) : null;
      const tgtRank = tgt.targetRoleKey ? getRoleHierarchyRank(tgt.targetRoleKey) : null;
      if (srcRank !== null && tgtRank !== null && srcRank > tgtRank) {
        const srcName = roleLabels[src.targetRoleKey!] || src.targetRoleKey!;
        const tgtName = roleLabels[tgt.targetRoleKey!] || tgt.targetRoleKey!;
        topologyBlockers.push({
          code: "inverted_hierarchy",
          message: `Can't proceed — routing ${srcName} before ${tgtName} inverts authority order (a lower-tier role would review after ${srcName}). Should ${tgtName} review first, then ${srcName}?`,
          quickReplies: [
            `Put ${tgtName} first, then ${srcName}`,
            `Yes, intentionally keep ${srcName} before ${tgtName}`,
          ],
        });
      }
    }
  }

  // 7D: Longest approval-stage depth check (avoid bloated > 6-stage chains)
  const memoDepth = new Map<string, number>();
  const visiting = new Set<string>();
  const maxRoleDepth = (nodeId: string): number => {
    if (visiting.has(nodeId)) return 0;
    if (memoDepth.has(nodeId)) return memoDepth.get(nodeId)!;
    visiting.add(nodeId);
    const node = nodeById.get(nodeId);
    const selfAdd = node?.nodeType === "role_step" ? 1 : 0;
    let bestChild = 0;
    for (const nextId of forwardAdj.get(nodeId) || []) {
      bestChild = Math.max(bestChild, maxRoleDepth(nextId));
    }
    visiting.delete(nodeId);
    const total = selfAdd + bestChild;
    memoDepth.set(nodeId, total);
    return total;
  };
  const deepestPath = maxRoleDepth(startId);
  if (deepestPath > WORKFLOW_AI_MAX_APPROVAL_STAGES_PER_PATH) {
    topologyBlockers.push({
      code: "excessive_complexity",
      message: `Can't proceed — a single path has ${deepestPath} sequential approval stages (maximum ${WORKFLOW_AI_MAX_APPROVAL_STAGES_PER_PATH} to prevent approval bottlenecks). Consolidate overlapping stages.`,
    });
  }

  if (topologyBlockers.length > 0) {
    return {
      status: "needs_clarification",
      mode,
      assistantMessage: topologyBlockers[0].message,
      clarifications: topologyBlockers,
      validRoles,
    };
  }

  // Gate 13: Rule 6 Office Budget Monetary Lock Guard
  // When an active FY Office Budget is locked, AI CANNOT add, remove, or modify any ₱ condition_gateway
  // thresholds or operators — while non-monetary edits (approver roles, stages, SLAs) remain allowed!
  if (
    isMonetaryWorkflowEntityType(options.entityType) &&
    options.budgetMonetaryLock?.locked === true
  ) {
    const baselineNodes = options.budgetMonetaryLock.baselineNodes ?? options.currentNodes;
    const baselineEdges = options.budgetMonetaryLock.baselineEdges ?? options.currentEdges;
    const baselineSig = serializeMonetarySignature(baselineNodes, baselineEdges);
    const draftSig = serializeMonetarySignature(nodes, finalEdges);
    if (draftSig !== baselineSig) {
      const fy = options.budgetMonetaryLock.fiscalYear ?? new Date().getFullYear();
      const lockMsg = `FY ${fy} Office Budget is locked — AI cannot add, remove, or modify ₱ amount thresholds. You can still ask AI to change approver roles, stages, or SLAs.`;
      return {
        status: "needs_clarification",
        mode,
        assistantMessage: lockMsg,
        clarifications: [
          {
            code: "budget_monetary_lock",
            message: lockMsg,
            quickReplies: [
              "Keep existing ₱ thresholds and update only the approver roles or SLAs",
            ],
          },
        ],
        validRoles,
      };
    }
  }

  // Gate 10: Auto-Layout & Hard validateWorkflowGraph (MUST have 0 blocking errors!)
  const laidOutNodes = autoLayoutWorkflowNodes(nodes, finalEdges, options.direction);
  const validation = validateWorkflowGraph(
    laidOutNodes,
    finalEdges,
    options.staff,
    roleLabels,
    [],
    options.entityType,
    {
      budgetMonetaryLock: options.budgetMonetaryLock
        ? {
            locked: options.budgetMonetaryLock.locked,
            fiscalYear: options.budgetMonetaryLock.fiscalYear,
            officePettyCashCap,
            baselineNodes: options.budgetMonetaryLock.baselineNodes ?? options.currentNodes,
            baselineEdges: options.budgetMonetaryLock.baselineEdges ?? options.currentEdges,
          }
        : undefined,
      officePettyCashCap,
    },
  );

  if (!validation.valid || validation.errors.length > 0) {
    return {
      status: "needs_clarification",
      mode,
      assistantMessage: `Could not verify a clean flow graph: ${validation.errors.map((e) => e.message).join(" ")}`,
      clarifications: validation.errors.map((err) => ({
        code: "invalid_structure" as const,
        message: err.message,
      })),
      validRoles,
      repairableErrors: validation.errors,
    };
  }

  // Gate 11: Multi-Scenario Boundary Route Simulation Proof (verifies EVERY gateway branch actually fires!)
  const gateways = laidOutNodes.filter((n) => n.nodeType === "condition_gateway");
  const testScenarios: Array<{ label: string; amount: number }> = [];

  if (gateways.length === 0) {
    testScenarios.push({ label: "Standard Request", amount: 0 });
  } else {
    const thresholds = Array.from(
      new Set(
        gateways
          .map((g) => roundPeso(Number(g.configJson?.value || 0)))
          .filter((v) => Number.isFinite(v) && v > 0),
      ),
    ).sort((a, b) => a - b);

    const candidateAmounts = new Set<number>();
    if (thresholds.length > 0) {
      candidateAmounts.add(Math.max(1, roundPeso(thresholds[0] / 2)));
    }
    for (const t of thresholds) {
      if (t > 0.01) candidateAmounts.add(roundPeso(t - 0.01));
      candidateAmounts.add(t);
      candidateAmounts.add(roundPeso(t + 0.01));
    }
    for (const amt of Array.from(candidateAmounts).sort((a, b) => a - b)) {
      testScenarios.push({ label: formatPeso(amt), amount: amt });
    }
  }

  const hitEdgeIds = new Set<string>();
  const rawProofs: AiWorkflowRouteProof[] = [];

  for (const scenario of testScenarios) {
    const sim = simulateWorkflowRoute(laidOutNodes, finalEdges, options.staff, {
      amount: scenario.amount,
      officeId: null,
      roleLabels,
    });
    for (const eid of sim.visitedEdgeIds) hitEdgeIds.add(eid);
    rawProofs.push({
      scenarioLabel: scenario.label,
      amount: scenario.amount,
      stepsSummary: sim.steps
        .filter((s) => s.nodeType === "role_step" || s.nodeType === "terminal_approved")
        .map((s) =>
          s.nodeType === "role_step"
            ? `${s.roleLabel || s.label}${s.slaHours ? ` (${formatSlaCompact(s.slaHours)})` : ""}`
            : s.label,
        ),
      outcome: sim.outcome,
      totalSlaHours: sim.totalSlaHours,
      sodBlocked: sim.sodBlockedNodeIds.length > 0,
    });
  }

  // Prove every gateway branch is reachable (catches shadowed multi-tier thresholds like >=50k then else >=100k!)
  const shadowedGatewayIssues: AiWorkflowClarification[] = [];
  for (const gw of gateways) {
    const gwEdges = finalEdges.filter(
      (e) =>
        e.sourceNodeId === gw.id &&
        (e.edgeType === "conditional" || e.edgeType === "default"),
    );
    const unhit = gwEdges.filter((e) => !hitEdgeIds.has(e.id));
    if (unhit.length > 0) {
      shadowedGatewayIssues.push({
        code: "shadowed_gateway_branch",
        message: `Can't proceed — Amount Check "${gw.label}" has an unreachable branch ("${unhit[0].label || unhit[0].edgeType}") because an earlier threshold already intercepts those amounts. Reorder thresholds from highest to lowest or clarify the tier boundaries.`,
      });
    }
  }
  if (shadowedGatewayIssues.length > 0) {
    return {
      status: "needs_clarification",
      mode,
      assistantMessage: shadowedGatewayIssues[0].message,
      clarifications: shadowedGatewayIssues,
      validRoles,
    };
  }

  // Deduplicate route proofs by identical path signature, preferring exact threshold boundaries (e.g. ₱49,999.99 & ₱50,000.00)
  const exactThresholdSet = new Set(
    gateways.map((g) => roundPeso(Number(g.configJson?.value || 0))),
  );
  const routeProofs: AiWorkflowRouteProof[] = [];
  const proofIndexBySig = new Map<string, number>();
  for (const p of rawProofs) {
    const sig = `${p.outcome}::${p.stepsSummary.join("->")}`;
    const existingIdx = proofIndexBySig.get(sig);
    if (existingIdx === undefined) {
      proofIndexBySig.set(sig, routeProofs.length);
      routeProofs.push(p);
    } else {
      const existing = routeProofs[existingIdx];
      const existingIsExact = exactThresholdSet.has(existing.amount);
      const nextIsExact = exactThresholdSet.has(p.amount);
      if (nextIsExact && !existingIsExact) {
        routeProofs[existingIdx] = p;
      } else if (
        !existingIsExact &&
        !nextIsExact &&
        p.amount > existing.amount &&
        p.amount % 1 !== 0
      ) {
        routeProofs[existingIdx] = p;
      }
    }
  }

  // Gate 9: Separation-of-Duties Deadlock Check across real active staff roles
  if (options.staff.length > 0) {
    const activeRoleKeys = Array.from(
      new Set(
        options.staff
          .filter((p) => p.isActive && p.role !== "admin")
          .map((p) => p.effectiveRoleKey),
      ),
    );
    const deadlockRoles: string[] = [];
    for (const reqRoleKey of activeRoleKeys) {
      const probeAmt = testScenarios[testScenarios.length - 1]?.amount ?? 0;
      const sodSim = simulateWorkflowRoute(laidOutNodes, finalEdges, options.staff, {
        amount: probeAmt,
        officeId: null,
        requesterRoleKey: reqRoleKey,
        roleLabels,
      });
      if (sodSim.sodBlockedNodeIds.length > 0) {
        deadlockRoles.push(roleLabels[reqRoleKey] || reqRoleKey);
      }
    }
    if (deadlockRoles.length > 0) {
      advisories.push({
        severity: "warning",
        title: "Single-person SoD deadlock risk detected",
        detail: `If ${deadlockRoles.join(" or ")} submits this request, Separation of Duties excludes them from self-approving and leaves 0 remaining approvers on a stage. Ensure an independent role approves or add a second officer.`,
      });
    }
  }

  // Gate 3C: Financial SoD Advisory on Task Cash Requests without Accounting Staff
  // (Office Petty Cash intentionally defaults to 1-stage Office Head Approval -> Accounting physical release.)
  if (options.entityType === "petty_cash_request" && !hasAccountingStep) {
    advisories.push({
      severity: "warning",
      title: "Financial flow has no Accounting Staff check",
      detail: `${entityLabel} handles task cash funds. Adding an independent Accounting Staff verification stage strengthens maker-checker audit controls.`,
      quickReply: "Add Accounting Staff verification before Final Approval",
    });
  }

  // Gate 12: Health Audit & Before/After Diff
  const health = analyzeWorkflowHealth({
    nodes: laidOutNodes,
    edges: finalEdges,
    staff: options.staff,
    entityType: options.entityType,
    roleLabels,
    validation,
  });

  const diff = computeWorkflowDiff(
    options.currentNodes,
    options.currentEdges,
    laidOutNodes,
    finalEdges,
    roleLabels,
  );

  return {
    status: "ready",
    mode,
    assistantMessage:
      raw.assistantMessage?.trim() ||
      spec.summary?.trim() ||
      `Built a verified ${entityLabel} flow with ${roleSpecNodes.length} approval stage${roleSpecNodes.length === 1 ? "" : "s"}.`,
    summary: spec.summary?.trim() || `${entityLabel} flow`,
    nodes: laidOutNodes,
    edges: finalEdges,
    validation,
    health,
    routeProofs,
    diff,
    advisories,
    validRoles,
  };
}

/** Compact summary of the currently open canvas for Modify-mode prompts. */
export function summarizeGraphForAi(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
  roleLabels: Record<string, string>,
): {
  nodeCount: number;
  nodes: Array<{
    key: string;
    type: string;
    label: string;
    roleKey?: string | null;
    roleLabel?: string;
    slaHours?: number | null;
    approvalPolicy?: string;
    threshold?: { op: string; amount: number };
    actionHook?: string;
  }>;
  edges: Array<{
    from: string;
    to: string;
    edgeType: string;
    label: string;
  }>;
} {
  const keyById = new Map(nodes.map((n) => [n.id, n.nodeKey || n.id]));
  return {
    nodeCount: nodes.length,
    nodes: nodes.map((n) => {
      const base: {
        key: string;
        type: string;
        label: string;
        roleKey?: string | null;
        roleLabel?: string;
        slaHours?: number | null;
        approvalPolicy?: string;
        threshold?: { op: string; amount: number };
        actionHook?: string;
      } = {
        key: n.nodeKey || n.id,
        type: n.nodeType,
        label: n.label,
      };
      if (n.nodeType === "role_step") {
        base.roleKey = n.targetRoleKey;
        base.roleLabel = n.targetRoleKey
          ? getProjectSubRoleMeta(n.targetRoleKey)?.label || roleLabels[n.targetRoleKey] || n.targetRoleKey
          : "Unassigned";
        base.slaHours = n.slaHours;
        base.approvalPolicy = n.approvalPolicy;
      }
      if (n.nodeType === "condition_gateway") {
        base.threshold = {
          op: String(n.configJson?.op || "gte"),
          amount: roundPeso(Number(n.configJson?.value || 0)),
        };
      }
      if (n.nodeType === "terminal_approved") {
        base.actionHook = n.actionHook ?? undefined;
      }
      return base;
    }),
    edges: edges.map((e) => ({
      from: keyById.get(e.sourceNodeId) || e.sourceNodeId,
      to: keyById.get(e.targetNodeId) || e.targetNodeId,
      edgeType: e.edgeType,
      label: e.label,
    })),
  };
}

/** Entity-tailored concrete starter prompts matching corrected LEDIPO defaults & Rule 6 lock state. */
export function getEntityStarterPrompts(
  entityType: string,
  options?: { budgetMonetaryLock?: WorkflowAiBudgetMonetaryLock },
): string[] {
  const locked = Boolean(
    isMonetaryWorkflowEntityType(entityType) && options?.budgetMonetaryLock?.locked,
  );
  const cap =
    options?.budgetMonetaryLock?.officePettyCashCap &&
    options.budgetMonetaryLock.officePettyCashCap > 0
      ? options.budgetMonetaryLock.officePettyCashCap
      : 30000;
  const perReceipt =
    options?.budgetMonetaryLock?.perReceiptLimit &&
    options.budgetMonetaryLock.perReceiptLimit > 0
      ? options.budgetMonetaryLock.perReceiptLimit
      : 5000;
  const safeOfficeSplit = Math.min(perReceipt, cap);

  switch (entityType) {
    case "petty_cash_request":
      if (locked) {
        return [
          "Route Task Cash Requests directly to Accounting Staff (24h) with Send back and Reject (keep existing ₱ thresholds unchanged).",
          "Route Task Cash Requests to Nearest Work Lead (24h) then Accounting Staff (24h), preserving current ₱ thresholds.",
          "Update Accounting Staff SLA to 12 hours while keeping existing ₱ thresholds unchanged.",
        ];
      }
      return [
        "Route Task Cash Requests directly to Accounting Staff (24h) for verification, with Send back and Reject.",
        "Route Task Cash Requests to Nearest Work Lead (24h) then Accounting Staff (24h) with Send back and Reject.",
        `Add a ${formatPeso(Math.max(perReceipt, 10000))} threshold: ${formatPeso(Math.max(perReceipt, 10000))} and above require Accounting Staff (24h) then Office Head (24h); under ${formatPeso(Math.max(perReceipt, 10000))} go straight to Accounting Staff.`,
      ];
    case "office_petty_cash":
      if (locked) {
        return [
          "Keep 1-stage Office Head Approval (24h) before Accounting physical release, preserving existing ₱ thresholds.",
          "Update Office Head Approval SLA to 12 hours while keeping existing ₱ thresholds unchanged.",
          "Route Office Petty Cash to Office Head (24h) with Send back and Reject without changing ₱ rules.",
        ];
      }
      return [
        "Keep 1-stage Office Head Approval (24h) before Accounting physical release, with Send back and Reject.",
        `For ${formatPeso(safeOfficeSplit)} and above (within the ${formatPeso(cap)} revolving cap), require Accounting Staff (24h) then Office Head (24h); under ${formatPeso(safeOfficeSplit)} route to Office Head only.`,
        "Route Office Petty Cash to Accounting Staff (24h) then Office Head (24h), with Send back and Reject.",
      ];
    case "project_funding":
      if (locked) {
        return [
          "Route project funding to Accounting Staff (24h) for fund certification, then Office Head (24h) for final approval, preserving existing ₱ thresholds.",
          "Update Office Head SLA to 48 hours and keep Accounting Staff certification first (no ₱ threshold changes).",
          "Add Project Lead pre-review (24h) before Accounting Staff and Office Head without changing ₱ rules.",
        ];
      }
      return [
        "Route project funding to Accounting Staff (24h) for fund certification, then Office Head (24h) for final approval, with Send back and Reject.",
        "For ₱100,000 and above, require Project Lead then Accounting Staff then Office Head. Below ₱100,000, route to Accounting Staff then Office Head.",
        "Add a 48-hour SLA to Office Head and keep Accounting Staff first.",
      ];
    case "project_opening":
      return [
        "Route project opening requests to Accounting Staff (24h) then Office Head (24h) with Send back and Reject.",
        "Send project opening straight to Office Head (24h) with Send back and Reject.",
        "Add a 48-hour Target SLA to Office Head.",
      ];
    case "task_submission":
      return [
        "Route submitted tasks to Nearest Work Lead (24h) with Send back for revision.",
        "Route submitted tasks to Task Lead (24h) then Project Lead (24h) with Send back for revision.",
        "Route submitted tasks to Project Lead (24h) then Office Head (48h) with Send back for revision.",
      ];
    case "subtask_submission":
      return [
        "Route submitted subtasks to Nearest Work Lead (24h) with Send back for revision.",
        "Route submitted subtasks to Subtask Lead (12h) then Task Lead (24h) with Send back for revision.",
        "Route submitted subtasks to Task Lead (24h) then Project Lead (24h) with Send back for revision.",
      ];
    case "project_closeout":
      return [
        "Route project closeout to Project Lead (24h) then Accounting Staff (24h) then Office Head (48h) with Send back for revision.",
        "Route project closeout to Accounting Staff (24h) then Office Head (48h) with Send back for revision.",
        "Add Accounting Staff review before Office Head.",
      ];
    default:
      return [
        "Route requests to Accounting Staff (24h) then Office Head (24h) with Send back and Reject.",
        "For ₱10,000 and above, require Accounting Staff then Office Head. Under ₱10,000, go straight to Accounting Staff.",
        "Add a 24-hour SLA to all approval stages.",
      ];
  }
}

/** Builds the strict grounded system prompt shared by Local AI fallback and Edge parity. */
export function buildWorkflowAiSystemPrompt(input: {
  entityType: string;
  blueprintName: string;
  validRoles: readonly AiWorkflowRoleOption[];
  currentGraphSummary: ReturnType<typeof summarizeGraphForAi>;
  repairErrors?: readonly GraphValidationIssue[];
  budgetMonetaryLock?: WorkflowAiBudgetMonetaryLock;
}): string {
  const caps = getWorkflowEntityCapabilities(input.entityType);
  const stageDefaults = getDefaultStageLabels(input.entityType);
  const entityLabel = getEntityLabel(input.entityType);
  const allowedHooks = caps.allowedActionHooks
    .map((h) => {
      const opt = WORKFLOW_ACTION_HOOK_OPTIONS.find((item) => item.value === h);
      return `${h || '""'} (${opt?.label || "None"})`;
    })
    .join(", ");

  const roleLines = input.validRoles
    .map(
      (r) =>
        `- key="${r.key}" | label="${r.label}" | kind=${r.kind}${r.kind === "subrole" ? " (dynamic project/work hierarchy)" : ` | activeStaff=${r.activeCount ?? 0}`}`,
    )
    .join("\n");

  const repairBlock =
    input.repairErrors && input.repairErrors.length > 0
      ? `\n\nPREVIOUS SPEC FAILED GRAPH VALIDATION. FIX THESE EXACT ERRORS:\n${input.repairErrors.map((e) => `- [${e.code}] ${e.message}`).join("\n")}\n`
      : "";

  const isMonetary = isMonetaryWorkflowEntityType(input.entityType);
  const monetaryLocked = Boolean(isMonetary && input.budgetMonetaryLock?.locked);
  const fy = input.budgetMonetaryLock?.fiscalYear ?? new Date().getFullYear();
  const officeCap =
    input.budgetMonetaryLock?.officePettyCashCap &&
    input.budgetMonetaryLock.officePettyCashCap > 0
      ? input.budgetMonetaryLock.officePettyCashCap
      : 30000;
  const monetaryPolicyLines: string[] = [];
  if (monetaryLocked) {
    monetaryPolicyLines.push(
      `- RULE 6 MONETARY LOCK (ACTIVE FOR FY ${fy}): The Office Budget is LOCKED. You MUST NOT add, remove, or modify any condition_gateway operator or ₱ amount threshold! Preserve any existing condition_gateway rules from CURRENT CANVAS GRAPH verbatim (or keep 0 gateways if none exist). You MAY still edit approver roles, stage order, stage labels, and SLAs. If the user explicitly asks to add, remove, or alter a ₱ threshold, return status="needs_clarification" with code="budget_monetary_lock".`,
    );
  } else if (isMonetary) {
    monetaryPolicyLines.push(
      `- RULE 6 BI-DIRECTIONAL SYNC: The FY ${fy} Office Budget is currently unlocked (draft). Updated ₱ thresholds published here sync automatically with the unlocked Office Budget.`,
    );
  }
  if (input.entityType === "office_petty_cash") {
    monetaryPolicyLines.push(
      `- OFFICE PETTY CASH CAP: Any condition_gateway threshold MUST be > ₱0.00 and <= ${formatPeso(officeCap)} (the live Office Budget revolving petty cash cap). Default flow is 1-stage Office Head Approval followed by Accounting physical cash release.`,
    );
  }
  if (input.entityType === "petty_cash_request") {
    monetaryPolicyLines.push(
      `- TASK CASH REQUEST DEFAULT: Defaults directly to Accounting Verification (accounting_staff); no redundant Office Head step unless requested.`,
    );
  }
  if (input.entityType === "subtask_submission") {
    monetaryPolicyLines.push(
      `- SUBTASK OUTPUT REVIEW DEFAULT: Defaults to Nearest Work Lead (nearest_lead — Parent Subtask Lead / Task Leader).`,
    );
  }

  return `You are eFlow's strict Approval Flow Architect for LEDIPO.
Active Blueprint: "${input.blueprintName}"
Active Entity Type: "${input.entityType}" (${entityLabel})

ALLOWED ROLES FOR THIS FLOW (USE ONLY THESE EXACT key VALUES):
${roleLines}

FORBIDDEN ROLES (NEVER USE AS APPROVERS):
- admin, super_admin (Admins manage system settings and cannot be operational approvers — Separation of Duties)

ENTITY CAPABILITIES:
- allowAmountCheck: ${caps.allowAmountCheck}
- allowRejection: ${caps.allowRejection}
- recommendedActionHook: "${caps.recommendedActionHook}"
- allowedActionHooks: ${allowedHooks}
- defaultSubmissionLabel: "${stageDefaults.submission}"
- defaultApprovalLabel: "${stageDefaults.approval}"
- defaultRejectionLabel: "${stageDefaults.rejection || "Request Rejected"}"
${input.entityType === "project_funding" ? "- MANDATORY FINANCIAL RULE: Project Funding MUST include an independent Accounting Staff (accounting_staff) stage.\n" : ""}${monetaryPolicyLines.length > 0 ? `${monetaryPolicyLines.join("\n")}\n` : ""}
CURRENT CANVAS GRAPH (use this when the user asks to modify/add/remove/update existing stages):
${JSON.stringify(input.currentGraphSummary)}

STRICT NON-NEGOTIABLE RULES:
1. NEVER hallucinate, invent, or silently substitute roles! If the user mentions ANY role not listed in ALLOWED ROLES (e.g. "worker", "supervisor", "manager", "mayor", "treasurer", "HR", "clerk", "cashier", "intern", "staff" when ambiguous, or a typo), you MUST set status="needs_clarification", list the exact mentioned role in extractedRoleMentions with matchedRoleKey=null, explain clearly that no such role exists in eFlow, list the available roles, and ask them to clarify.
2. NEVER invent missing peso thresholds (e.g. "for big amounts"). Set status="needs_clarification" with code="missing_threshold".
3. NEVER use condition_gateway when allowAmountCheck is false, and NEVER set includeRejection=true when allowRejection is false. Set status="needs_clarification".
4. Every condition_gateway MUST have exact op ("gte"|"gt"|"lte"|"lt"), amount > 0, and TWO outgoing edges: one edgeType="conditional" and one edgeType="default" going to TWO DIFFERENT targets. For multi-tier thresholds, order checks from highest to lowest on the default branch so every tier is reachable!
5. Every forward path from "start" MUST reach "approved" without cycles or dead ends. Use max 6 approval stages per path and max 3 gateways.
6. NEVER place two consecutive stages with the same targetRoleKey, NEVER chain nearest_lead into subtask_lead or task_lead, and NEVER invert authority (e.g. head -> member or head -> task_lead) unless the user explicitly confirmed it.
7. Default includeSendBack=true unless the user explicitly asks to remove send-back.
8. For modify requests (e.g. "add Accounting Staff before Head", "change SLA to 48h"), set mode="modify" and preserve unchanged stages/SLAs from CURRENT CANVAS GRAPH.
9. Output ONLY valid JSON matching the exact schema below — zero markdown prose outside JSON.

JSON OUTPUT SCHEMA:
{
  "status": "ready" | "needs_clarification",
  "mode": "replace" | "modify",
  "assistantMessage": "Concise direct explanation or exact refusal reason",
  "extractedRoleMentions": [
    { "rawText": "string from user prompt", "matchedRoleKey": "exact allowed key or null" }
  ],
  "clarifications": [
    {
      "code": "unknown_role" | "ambiguous_role" | "forbidden_admin_role" | "missing_required_accounting_sod" | "disallowed_subrole" | "disallowed_amount_check" | "disallowed_rejection" | "missing_threshold" | "invalid_numeric_rule" | "exceeds_petty_cash_cap" | "budget_monetary_lock" | "ambiguous_threshold_boundary" | "duplicate_consecutive_role" | "redundant_nearest_lead" | "inverted_hierarchy" | "ambiguous_request" | "invalid_structure",
      "mentionedText": "optional bad phrase",
      "message": "Plain explanation",
      "suggestedRoleKeys": ["optional valid role keys"],
      "quickReplies": ["optional short follow-up replies"]
    }
  ],
  "spec": null | {
    "summary": "Short 1-line summary of the flow",
    "startLabel": "${stageDefaults.submission}",
    "approvedLabel": "${stageDefaults.approval}",
    "actionHook": "${caps.recommendedActionHook}",
    "includeRejection": false,
    "rejectionLabel": "${stageDefaults.rejection || "Request Rejected"}",
    "includeSendBack": true,
    "nodes": [
      {
        "ref": "unique_ref_id",
        "kind": "role_step",
        "label": "Stage Title",
        "targetRoleKey": "exact_allowed_role_key",
        "approvalPolicy": "any_one",
        "slaHours": 24
      },
      {
        "ref": "amount_check_1",
        "kind": "condition_gateway",
        "label": "Amount ≥ ₱10,000",
        "op": "gte",
        "amount": 10000
      }
    ],
    "edges": [
      { "from": "start", "to": "unique_ref_id", "edgeType": "approve", "label": "Submit" },
      { "from": "amount_check_1", "to": "step_high", "edgeType": "conditional" },
      { "from": "amount_check_1", "to": "step_low", "edgeType": "default" },
      { "from": "unique_ref_id", "to": "approved", "edgeType": "approve", "label": "Approve" }
    ]
  }
}${repairBlock}`;
}
