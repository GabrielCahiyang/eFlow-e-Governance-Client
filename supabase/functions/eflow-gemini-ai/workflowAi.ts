import { callGeminiWithCascade, type ChatMessageInput } from "./gemini.ts";
import {
  HttpStatusError,
  isAdminRole,
  type ProviderState,
  type SupabaseRest,
  type VerifiedCaller,
} from "./supabaseRest.ts";

interface EntityCapabilitySpec {
  label: string;
  allowAmountCheck: boolean;
  allowRejection: boolean;
  allowedSubRoles: string[];
  recommendedActionHook: string;
  allowedActionHooks: string[];
  defaultSubmissionLabel: string;
  defaultApprovalLabel: string;
  defaultRejectionLabel: string;
}

const SUBROLE_META: Record<string, { label: string; description: string }> = {
  nearest_lead: {
    label: "Nearest Work Lead",
    description:
      "Routes to the nearest independent lead above the submitter (Subtask Lead -> Task Lead -> Project Lead -> Office Head).",
  },
  subtask_lead: {
    label: "Subtask Lead",
    description: "The assigned lead of the subtask being reviewed.",
  },
  task_lead: {
    label: "Task Lead",
    description: "The assigned lead of the parent task.",
  },
  project_lead: {
    label: "Project Lead",
    description: "The assigned Project Lead for the parent project.",
  },
};

const ENTITY_CAPABILITIES: Record<string, EntityCapabilitySpec> = {
  petty_cash_request: {
    label: "Task Cash Request",
    allowAmountCheck: true,
    allowRejection: true,
    allowedSubRoles: ["nearest_lead", "task_lead", "project_lead"],
    recommendedActionHook: "release_cash_and_post_ledger",
    allowedActionHooks: ["", "release_cash_and_post_ledger"],
    defaultSubmissionLabel: "Cash Request Submitted",
    defaultApprovalLabel: "Approved for Release",
    defaultRejectionLabel: "Request Rejected",
  },
  office_petty_cash: {
    label: "Office Petty Cash",
    allowAmountCheck: true,
    allowRejection: true,
    allowedSubRoles: [],
    recommendedActionHook: "release_cash_and_post_ledger",
    allowedActionHooks: ["", "release_cash_and_post_ledger"],
    defaultSubmissionLabel: "Office Petty Cash Submitted",
    defaultApprovalLabel: "Ready for Cash Release",
    defaultRejectionLabel: "Request Rejected",
  },
  project_funding: {
    label: "Project Funding Certification",
    allowAmountCheck: true,
    allowRejection: true,
    allowedSubRoles: ["project_lead"],
    recommendedActionHook: "certify_project_funding",
    allowedActionHooks: ["", "certify_project_funding"],
    defaultSubmissionLabel: "Funding Proposal Submitted",
    defaultApprovalLabel: "Funding Certified & Locked",
    defaultRejectionLabel: "Funding Rejected",
  },
  project_opening: {
    label: "Project Opening Approval",
    allowAmountCheck: false,
    allowRejection: true,
    allowedSubRoles: [],
    recommendedActionHook: "approve_project_opening",
    allowedActionHooks: ["", "approve_project_opening"],
    defaultSubmissionLabel: "Project Draft Submitted",
    defaultApprovalLabel: "Project Opened & Active",
    defaultRejectionLabel: "Opening Rejected",
  },
  task_submission: {
    label: "Task Output Review",
    allowAmountCheck: false,
    allowRejection: false,
    allowedSubRoles: ["nearest_lead", "project_lead", "task_lead"],
    recommendedActionHook: "complete_work_item",
    allowedActionHooks: ["", "complete_work_item"],
    defaultSubmissionLabel: "Task Submitted for Review",
    defaultApprovalLabel: "Task Completed",
    defaultRejectionLabel: "",
  },
  subtask_submission: {
    label: "Subtask Output Review",
    allowAmountCheck: false,
    allowRejection: false,
    allowedSubRoles: ["nearest_lead", "subtask_lead", "task_lead", "project_lead"],
    recommendedActionHook: "approve_subtask_output",
    allowedActionHooks: ["", "approve_subtask_output"],
    defaultSubmissionLabel: "Subtask Submitted",
    defaultApprovalLabel: "Subtask Verified",
    defaultRejectionLabel: "",
  },
  project_closeout: {
    label: "Project Closeout & Seal",
    allowAmountCheck: false,
    allowRejection: false,
    allowedSubRoles: ["project_lead"],
    recommendedActionHook: "archive_and_seal_project",
    allowedActionHooks: ["", "archive_and_seal_project"],
    defaultSubmissionLabel: "Closeout Submitted",
    defaultApprovalLabel: "Project Sealed & Archived",
    defaultRejectionLabel: "",
  },
  general_request: {
    label: "General Office Request",
    allowAmountCheck: true,
    allowRejection: true,
    allowedSubRoles: ["project_lead"],
    recommendedActionHook: "",
    allowedActionHooks: [""],
    defaultSubmissionLabel: "Request Submitted",
    defaultApprovalLabel: "Request Approved",
    defaultRejectionLabel: "Request Rejected",
  },
};

const FORBIDDEN_ROLES = new Set(["admin", "super_admin"]);

interface LiveRoleEntry {
  key: string;
  label: string;
  kind: "canonical" | "custom" | "subrole";
  activeCount: number | null;
  description?: string;
}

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

function stripNegatedPhrases(prompt: string): string {
  return prompt
    .replace(
      /\b(?:replace|change|switch|swap|map|rename)\s+(?:the\s+)?["']?[a-z][a-z\s-]{1,28}?["']?\s+(?:with|to|into|as)\b/gi,
      " ",
    )
    .replace(
      /\bfor\s+(?:the\s+)?["']?[a-z][a-z\s-]{1,24}?["']?\s+(?:step|stage|role|part|slot)\b/gi,
      " ",
    )
    .replace(
      /\b(?:instead\s+of|rather\s+than|without|exclude|excluding|remove|removing|drop|no|not|don'?t\s+(?:use|include|add)|do\s+not\s+(?:use|include|add))\s+(?:a\s+|an\s+|the\s+|any\s+)?["']?[a-z][a-z\s-]{1,28}?["']?(?=[,.;!?]|$|\s+(?:and|or|then|to|for|with|on|use|go|route|send)\b)/gi,
      " ",
    );
}

const EXTERNAL_NON_EFLOW_ROLES: ReadonlyArray<{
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

const SUBROLE_PHRASES: ReadonlyArray<{ key: string; label: string; pattern: RegExp }> = [
  { key: "nearest_lead", label: "Nearest Work Lead", pattern: /\bnearest(?:\s+work)?\s+lead\b/i },
  { key: "subtask_lead", label: "Subtask Lead", pattern: /\bsub[-\s]?task\s+lead\b/i },
  { key: "task_lead", label: "Task Lead", pattern: /\btask\s+lead\b/i },
  { key: "project_lead", label: "Project Lead", pattern: /\bproject\s+lead\b/i },
];

function formatRolesInline(roles: readonly LiveRoleEntry[]): string {
  return roles
    .map((r) =>
      r.kind === "subrole"
        ? `${r.label} (dynamic)`
        : `${r.label} (${r.activeCount ?? 0} active)`,
    )
    .join(", ");
}

function parseJsonSafe(rawText: string): Record<string, unknown> | null {
  const cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function runWorkflowAiBuild(
  caller: VerifiedCaller,
  payload: Record<string, unknown>,
  state: ProviderState,
  rest: SupabaseRest,
): Promise<Record<string, unknown>> {
  // Strict Admin RBAC check (same guard as Settings / Approval Flows management)
  if (!isAdminRole(caller.role) || !(await rest.hasPermission(caller.id, "settings.manage"))) {
    throw new HttpStatusError(
      403,
      "Administrator settings permission is required to use the AI Approval Flow Builder.",
      "FORBIDDEN",
    );
  }

  const entityType = String(payload.entityType || "").trim();
  const caps = ENTITY_CAPABILITIES[entityType];
  if (!caps) {
    throw new HttpStatusError(422, `Unsupported approval flow entityType "${entityType}".`);
  }

  const blueprintName = String(payload.blueprintName || caps.label).trim().slice(0, 120);
  const prompt = String(payload.prompt || "").trim();
  if (!prompt || prompt.length > 1000) {
    throw new HttpStatusError(422, "Provide a flow prompt between 1 and 1,000 characters.");
  }

  const rawHistory = Array.isArray(payload.history) ? payload.history : [];
  const history: ChatMessageInput[] = rawHistory
    .slice(-8)
    .map((item) => {
      const rec = item as Record<string, unknown>;
      const role = rec.role === "assistant" ? "assistant" : "user";
      const content = String(rec.content || "").trim().slice(0, 1500);
      return { role, content };
    })
    .filter((m) => m.content.length > 0);

  const repairErrors = Array.isArray(payload.repairErrors)
    ? payload.repairErrors
        .slice(0, 12)
        .map((e) => {
          const rec = e as Record<string, unknown>;
          return `- [${String(rec.code || "error")}] ${String(rec.message || "")}`;
        })
        .filter((s) => s.length > 4)
    : [];

  const currentGraphJson = JSON.stringify(payload.currentGraphSummary ?? {}).slice(0, 12_000);
  const rawBudgetLock =
    payload.budgetMonetaryLock && typeof payload.budgetMonetaryLock === "object"
      ? (payload.budgetMonetaryLock as Record<string, unknown>)
      : null;
  const budgetMonetaryLocked = Boolean(rawBudgetLock?.locked);
  const budgetFiscalYear = Number(rawBudgetLock?.fiscalYear || new Date().getFullYear());
  const officePettyCashCap = Number(rawBudgetLock?.officePettyCashCap || 30000);
  const isMonetaryFlow = ["petty_cash_request", "office_petty_cash", "project_funding"].includes(entityType);

  // 1. Load live DB role catalog & active staff counts via Service Role (never trust client spoofing!)
  const [customRolesRows, activeProfileRows] = await Promise.all([
    rest
      .serviceGet<
        Array<{ key: string; label?: string | null; base_role?: string | null; description?: string | null }>
      >("custom_roles?select=key,label,base_role,description&order=label.asc")
      .catch(() => []),
    rest
      .serviceGet<
        Array<{ role?: string | null; custom_role_key?: string | null; is_active?: boolean | null }>
      >("profiles?select=role,custom_role_key,is_active&is_active=eq.true")
      .catch(() => []),
  ]);

  const activeCountByKey = new Map<string, number>();
  for (const row of activeProfileRows) {
    const baseRole = String(row.role || "").trim().toLowerCase();
    if (!baseRole || FORBIDDEN_ROLES.has(baseRole)) continue;
    const effective = String(row.custom_role_key || "").trim() || baseRole;
    if (FORBIDDEN_ROLES.has(effective)) continue;
    activeCountByKey.set(effective, (activeCountByKey.get(effective) ?? 0) + 1);
  }

  const validRoles: LiveRoleEntry[] = [];
  const seenKeys = new Set<string>();

  for (const subKey of caps.allowedSubRoles) {
    const meta = SUBROLE_META[subKey];
    if (!meta || seenKeys.has(subKey)) continue;
    seenKeys.add(subKey);
    validRoles.push({
      key: subKey,
      label: meta.label,
      kind: "subrole",
      activeCount: null,
      description: meta.description,
    });
  }

  const canonicalRoles: Array<{ key: string; label: string }> = [
    { key: "head", label: "Office Head" },
    { key: "accounting_staff", label: "Accounting Staff" },
    { key: "member", label: "Member" },
  ];
  for (const c of canonicalRoles) {
    seenKeys.add(c.key);
    validRoles.push({
      key: c.key,
      label: c.label,
      kind: "canonical",
      activeCount: activeCountByKey.get(c.key) ?? 0,
    });
  }

  for (const cr of customRolesRows) {
    const key = String(cr.key || "").trim();
    if (!key || FORBIDDEN_ROLES.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    validRoles.push({
      key,
      label: String(cr.label || key).trim() || key,
      kind: "custom",
      activeCount: activeCountByKey.get(key) ?? 0,
      description: cr.description ? String(cr.description).trim() : undefined,
    });
  }

  const roleMap = new Map(validRoles.map((r) => [r.key, r]));
  const roleListText = formatRolesInline(validRoles);

  // 2. Zero-Cost Server-Side Lexical Precheck (catches obvious unknown roles, Admin, disallowed caps BEFORE spending Gemini RPD!)
  const activeText = stripNegatedPhrases(prompt);
  const validExactTerms = new Set<string>([
    "head",
    "office head",
    "accounting",
    "accountant",
    "accounting staff",
    "member",
    "members",
    "nearest lead",
  ]);
  for (const r of validRoles) {
    const nl = normalizeText(r.label);
    const nk = normalizeText(r.key);
    if (nl) validExactTerms.add(nl);
    if (nk) validExactTerms.add(nk);
  }

  const preBlockers: Array<Record<string, unknown>> = [];

  if (/\b(?:super\s+)?admin(?:istrator)?s?\b/i.test(activeText)) {
    preBlockers.push({
      code: "forbidden_admin_role",
      mentionedText: "Admin",
      message:
        'Can\'t proceed — "Admin" / "Super Admin" cannot be assigned as an operational approver (Separation of Duties). Choose an operational role such as Office Head or Accounting Staff.',
      suggestedRoleKeys: ["head", "accounting_staff"].filter((k) => roleMap.has(k)),
      quickReplies: ["Use Office Head instead of Admin", "Use Accounting Staff instead of Admin"],
    });
  }

  for (const sub of SUBROLE_PHRASES) {
    if (sub.pattern.test(activeText) && !caps.allowedSubRoles.includes(sub.key)) {
      const alts = [...caps.allowedSubRoles, "head", "accounting_staff"].filter(
        (k, idx, arr) => roleMap.has(k) && arr.indexOf(k) === idx,
      );
      preBlockers.push({
        code: "disallowed_subrole",
        mentionedText: sub.label,
        message: `Can't proceed — "${sub.label}" isn't available on ${caps.label} flows. Available roles: ${roleListText}.`,
        suggestedRoleKeys: alts.slice(0, 3),
        quickReplies: alts.slice(0, 2).map((k) => `Use ${roleMap.get(k)?.label || k} instead of ${sub.label}`),
      });
    }
  }

  let residual = activeText;
  for (const phrase of Array.from(validExactTerms).sort((a, b) => b.length - a.length)) {
    if (phrase.length < 3) continue;
    residual = residual.replace(
      new RegExp(`\\b${escapeRegex(phrase).replace(/\s+/g, "[\\s_-]+")}\\b`, "gi"),
      " ",
    );
  }

  for (const ext of EXTERNAL_NON_EFLOW_ROLES) {
    if (validExactTerms.has(normalizeText(ext.term))) continue;
    if (ext.pattern.test(residual)) {
      const suggestions = ext.suggestions.filter((k) => roleMap.has(k));
      const finalSuggestions = suggestions.length > 0 ? suggestions : validRoles.slice(0, 3).map((r) => r.key);
      preBlockers.push({
        code: "unknown_role",
        mentionedText: ext.term,
        message: `Can't proceed — there isn't a "${ext.term}" role in eFlow. Available roles for ${caps.label} are: ${roleListText}. Can you clarify which existing role should handle that step?`,
        suggestedRoleKeys: finalSuggestions,
        quickReplies: finalSuggestions
          .slice(0, 3)
          .map((k) => `Use ${roleMap.get(k)?.label || k} instead of ${ext.term}`),
      });
    }
  }

  if (/\bstaffs?\b/i.test(residual)) {
    const opts = ["accounting_staff", "member"].filter((k) => roleMap.has(k));
    preBlockers.push({
      code: "ambiguous_role",
      mentionedText: "staff",
      message: `Can't proceed — "staff" is too broad. Did you mean Accounting Staff, Member, or another specific role? Available roles: ${roleListText}.`,
      suggestedRoleKeys: opts,
      quickReplies: opts.map((k) => `Use ${roleMap.get(k)?.label || k} instead of staff`),
    });
  }

  const mentionsAmountRule =
    /(?:₱|\bphp\b|\bpesos?\b|\bamount\s+check\b|\bthreshold\b|\b(?:above|over|under|below|at\s+least|>=|<=|>|<)\s*(?:₱|php)?\s*\d|\b\d+(?:\.\d+)?\s*(?:k|m|thousand|million)\b|\b(?:big|large|high|small)\s+(?:amounts?|budgets?|expenses?|values?)\b)/i.test(
      activeText,
    );
  if (!caps.allowAmountCheck && mentionsAmountRule) {
    preBlockers.push({
      code: "disallowed_amount_check",
      message: `Can't proceed — Amount Check / peso threshold rules are only supported on financial flows, not ${caps.label}. Describe the review steps without an amount split.`,
      quickReplies: ["Build this flow without any amount check"],
    });
  }

  const asksForRejection =
    /\b(?:reject|rejection|rejected|deny|denied|disapprove|disapproved)\b/i.test(activeText);
  if (!caps.allowRejection && asksForRejection) {
    preBlockers.push({
      code: "disallowed_rejection",
      message: `Can't proceed — ${caps.label} does not support permanent Rejection. Reviewers use "Send back for revision" instead.`,
      quickReplies: ["Use Send back for revision instead of Rejection"],
    });
  }

  if (preBlockers.length > 0 && repairErrors.length === 0) {
    return {
      status: "needs_clarification",
      mode: "replace",
      assistantMessage: String(preBlockers[0].message),
      clarifications: preBlockers,
      spec: null,
      provider: "gemini",
      model: "deterministic_precheck",
      modelDisplayName: "Deterministic Guard",
    };
  }

  // 3. Build Grounded System Prompt & Call Gemini with Cascade
  const roleLines = validRoles
    .map(
      (r) =>
        `- key="${r.key}" | label="${r.label}" | kind=${r.kind}${
          r.kind === "subrole" ? " (dynamic lead)" : ` | activeStaff=${r.activeCount ?? 0}`
        }`,
    )
    .join("\n");

  const repairSection =
    repairErrors.length > 0
      ? `\n\nPREVIOUS SPEC FAILED GRAPH VALIDATION. FIX ALL OF THESE ERRORS:\n${repairErrors.join("\n")}\n`
      : "";

  const monetaryLockDirective =
    isMonetaryFlow && budgetMonetaryLocked
      ? `- RULE 6 OFFICE BUDGET MONETARY LOCK (ACTIVE FOR FY ${budgetFiscalYear}): The FY ${budgetFiscalYear} Office Budget is LOCKED. You MUST NOT add, delete, or change any condition_gateway or peso threshold amount/operator. Preserve any existing condition_gateway nodes from CURRENT CANVAS GRAPH verbatim (or omit gateways if none exist). If the user asks to add, delete, or alter a peso threshold while locked, return status="needs_clarification" with code="budget_monetary_lock" explaining that roles/stages/SLAs can still be edited, but money thresholds require unlocking the Office Budget first.\n`
      : isMonetaryFlow && entityType === "office_petty_cash"
        ? `- OFFICE PETTY CASH CAP: Every condition_gateway threshold MUST be > 0 and <= ₱${officePettyCashCap.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (the office's live revolving petty cash fund cap).\n`
        : "";

  const systemPrompt = `You are eFlow's strict Approval Flow Architect for LEDIPO.
Active Blueprint: "${blueprintName}"
Active Entity Type: "${entityType}" (${caps.label})

ALLOWED ROLES FOR THIS FLOW (USE ONLY THESE EXACT key VALUES):
${roleLines}

FORBIDDEN ROLES (NEVER USE AS APPROVERS):
- admin, super_admin (Separation of Duties: Admins cannot act as operational approvers)

ENTITY CAPABILITIES:
- allowAmountCheck: ${caps.allowAmountCheck}
- allowRejection: ${caps.allowRejection}
- recommendedActionHook: "${caps.recommendedActionHook}"
- allowedActionHooks: ${caps.allowedActionHooks.join(", ")}
- defaultSubmissionLabel: "${caps.defaultSubmissionLabel}"
- defaultApprovalLabel: "${caps.defaultApprovalLabel}"
- defaultRejectionLabel: "${caps.defaultRejectionLabel || "Request Rejected"}"
${entityType === "project_funding" ? "- MANDATORY FINANCIAL RULE: Project Funding MUST include an independent Accounting Staff (accounting_staff) stage.\n" : ""}${monetaryLockDirective}
CURRENT CANVAS GRAPH:
${currentGraphJson}

STRICT NON-NEGOTIABLE RULES:
1. NEVER invent, guess, or silently substitute roles! If the user mentions ANY role not listed in ALLOWED ROLES (e.g., "worker", "barangay captain", "procurement officer", "supervisor", "manager", "HR", or a typo), set status="needs_clarification", include it in extractedRoleMentions with matchedRoleKey=null, explicitly state that no such role exists in eFlow, list the available roles, and ask them to clarify.
2. NEVER invent missing peso thresholds (e.g. "for big amounts"). Return status="needs_clarification" with code="missing_threshold".
3. NEVER use condition_gateway if allowAmountCheck=false. NEVER set includeRejection=true if allowRejection=false.
4. Every condition_gateway MUST have op ("gte"|"gt"|"lte"|"lt"), amount > 0, and TWO outgoing edges: one edgeType="conditional" and one edgeType="default" going to TWO DIFFERENT targets. For multi-tier thresholds, order checks from highest to lowest along the default path so every branch is reachable.
5. Every forward path from "start" MUST reach "approved" with zero cycles or dead ends. Max 6 approval stages per path and max 3 gateways.
6. NEVER put two consecutive identical targetRoleKey stages, NEVER chain nearest_lead into subtask_lead or task_lead, and NEVER invert authority (e.g. head -> member or head -> task_lead) unless the user explicitly confirmed it.
7. Default includeSendBack=true unless the user explicitly asks to remove send-back.
8. When editing the current flow ("add ...", "change SLA ...", "remove ..."), set mode="modify" and preserve unchanged stages/SLAs from CURRENT CANVAS GRAPH.
9. Return ONLY valid JSON matching the schema below.

JSON SCHEMA:
{
  "status": "ready" | "needs_clarification",
  "mode": "replace" | "modify",
  "assistantMessage": "string",
  "extractedRoleMentions": [{ "rawText": "string", "matchedRoleKey": "exact allowed key or null" }],
  "clarifications": [
    {
      "code": "unknown_role" | "ambiguous_role" | "forbidden_admin_role" | "missing_required_accounting_sod" | "disallowed_subrole" | "disallowed_amount_check" | "disallowed_rejection" | "missing_threshold" | "invalid_numeric_rule" | "ambiguous_threshold_boundary" | "duplicate_consecutive_role" | "redundant_nearest_lead" | "inverted_hierarchy" | "ambiguous_request" | "invalid_structure",
      "mentionedText": "optional string",
      "message": "string",
      "suggestedRoleKeys": ["optional allowed keys"],
      "quickReplies": ["optional short follow-up replies"]
    }
  ],
  "spec": null | {
    "summary": "string",
    "startLabel": "${caps.defaultSubmissionLabel}",
    "approvedLabel": "${caps.defaultApprovalLabel}",
    "actionHook": "${caps.recommendedActionHook}",
    "includeRejection": false,
    "rejectionLabel": "${caps.defaultRejectionLabel || "Request Rejected"}",
    "includeSendBack": true,
    "nodes": [
      {
        "ref": "unique_ref",
        "kind": "role_step",
        "label": "Stage Title",
        "targetRoleKey": "exact_allowed_role_key",
        "approvalPolicy": "any_one",
        "slaHours": 24
      },
      {
        "ref": "check_1",
        "kind": "condition_gateway",
        "label": "Amount Check",
        "op": "gte",
        "amount": 50000
      }
    ],
    "edges": [
      { "from": "start", "to": "unique_ref", "edgeType": "approve", "label": "Submit" },
      { "from": "unique_ref", "to": "approved", "edgeType": "approve", "label": "Approve" }
    ]
  }
}${repairSection}`;

  const messages: ChatMessageInput[] = [
    { role: "system", content: systemPrompt },
    ...history,
    { role: "user", content: prompt },
  ];

  const geminiResult = await callGeminiWithCascade(state, rest, {
    preferredModel: state.geminiModel,
    messages,
    temperature: 0.15,
    maxTokens: 2048,
    jsonMode: true,
    disableThinking: true,
    timeoutMs: 35_000,
  });

  const parsed = parseJsonSafe(geminiResult.text);
  if (!parsed || typeof parsed !== "object") {
    throw new HttpStatusError(
      502,
      "The AI returned a malformed workflow blueprint. Please try phrasing your request again.",
      "AI_MALFORMED_JSON",
    );
  }

  // 4. Server-Side Post-Verification against LIVE DB Roles (zero trust of LLM output!)
  const spec = parsed.spec as Record<string, unknown> | null | undefined;
  const serverPostBlockers: Array<Record<string, unknown>> = [];

  if (parsed.status === "ready" && spec && typeof spec === "object") {
    const rawNodes = Array.isArray(spec.nodes) ? spec.nodes : [];
    let hasAccounting = false;

    for (const rawNode of rawNodes) {
      const node = rawNode as Record<string, unknown>;
      if (node.kind === "role_step") {
        const key = String(node.targetRoleKey || "").trim();
        if (key === "accounting_staff") hasAccounting = true;
        if (FORBIDDEN_ROLES.has(key)) {
          serverPostBlockers.push({
            code: "forbidden_admin_role",
            mentionedText: key,
            message:
              'Can\'t proceed — "Admin" / "Super Admin" cannot be assigned as an operational approver (Separation of Duties).',
            suggestedRoleKeys: ["head", "accounting_staff"].filter((k) => roleMap.has(k)),
          });
        } else if (!roleMap.has(key)) {
          serverPostBlockers.push({
            code: "unknown_role",
            mentionedText: key || String(node.label || "role"),
            message: `Can't proceed — "${key || String(node.label || "role")}" does not exist for ${caps.label}. Available roles: ${roleListText}.`,
            suggestedRoleKeys: validRoles.slice(0, 3).map((r) => r.key),
          });
        }
      } else if (node.kind === "condition_gateway" && !caps.allowAmountCheck) {
        serverPostBlockers.push({
          code: "disallowed_amount_check",
          message: `Can't proceed — Amount Check is not supported on ${caps.label}.`,
          quickReplies: ["Build this flow without any amount check"],
        });
      }
    }

    if (entityType === "project_funding" && rawNodes.length > 0 && !hasAccounting) {
      serverPostBlockers.push({
        code: "missing_required_accounting_sod",
        message:
          "Can't proceed — Project Funding flows require independent Accounting Staff certification for maker-checker financial controls.",
        suggestedRoleKeys: ["accounting_staff"],
        quickReplies: ["Include Accounting Staff certification before Office Head"],
      });
    }

    if (spec.includeRejection === true && !caps.allowRejection) {
      serverPostBlockers.push({
        code: "disallowed_rejection",
        message: `Can't proceed — ${caps.label} does not support permanent Rejection. Use "Send back for revision" instead.`,
        quickReplies: ["Use Send back for revision instead of Rejection"],
      });
    }
  }

  if (serverPostBlockers.length > 0) {
    return {
      status: "needs_clarification",
      mode: parsed.mode === "modify" ? "modify" : "replace",
      assistantMessage: String(serverPostBlockers[0].message),
      clarifications: serverPostBlockers,
      spec: null,
      provider: "gemini",
      model: geminiResult.model,
      modelDisplayName: geminiResult.modelDisplayName,
      cascadedFrom: geminiResult.cascadedFrom,
    };
  }

  return {
    status: parsed.status === "ready" && spec ? "ready" : "needs_clarification",
    mode: parsed.mode === "modify" ? "modify" : "replace",
    assistantMessage: String(parsed.assistantMessage || "").trim(),
    extractedRoleMentions: Array.isArray(parsed.extractedRoleMentions)
      ? parsed.extractedRoleMentions
      : [],
    clarifications: Array.isArray(parsed.clarifications) ? parsed.clarifications : [],
    spec: parsed.status === "ready" ? spec ?? null : null,
    provider: "gemini",
    model: geminiResult.model,
    modelDisplayName: geminiResult.modelDisplayName,
    cascadedFrom: geminiResult.cascadedFrom,
  };
}
