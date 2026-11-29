import type { ProcessEventItem, WorkflowStageName } from "../types";
import { formatPhpAmount, roundTo } from "./stats";
import type { RawProcessMiningSources, RawRow } from "./supabaseReader";

export const WORKFLOW_STAGES: readonly WorkflowStageName[] = [
  "Planning & Setup",
  "Budget & Funding",
  "Task Execution",
  "Work Review & Approval",
  "Cash Advance & Liquidation",
  "Project Closure",
] as const;

export const STAGE_INDEX: Record<string, number> = Object.fromEntries(
  WORKFLOW_STAGES.map((stage, idx) => [stage, idx]),
);

export function parseTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.trunc(value > 1e11 ? value : value * 1000);
  }
  if (typeof value === "boolean") return null;
  const raw = String(value).trim();
  if (!raw) return null;

  // YYYY-MM-DD calendar date
  if (raw.length === 10 && raw[4] === "-" && raw[7] === "-") {
    const ms = Date.parse(`${raw}T00:00:00Z`);
    return Number.isFinite(ms) ? Math.trunc(ms) : null;
  }

  // Normalize PostgreSQL space separator and short offsets (+00 -> +00:00)
  let normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  if (/[+-]\d{2}$/.test(normalized)) {
    normalized = `${normalized}:00`;
  } else if (!/(Z|[+-]\d{2}:\d{2})$/i.test(normalized)) {
    normalized = `${normalized}Z`;
  }

  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? Math.trunc(ms) : null;
}

export function toIso(tsMs: number | null): string | null {
  if (tsMs === null || !Number.isFinite(tsMs)) return null;
  return new Date(tsMs).toISOString();
}

export interface ProcessEventRecord {
  id: string;
  caseId: string;
  caseTitle: string;
  activity: string;
  stage: WorkflowStageName;
  timestampMs: number;
  isoTime: string;
  actorId: string | null;
  actorName: string;
  entityType: string;
  entityId: string;
  taskId: string | null;
  taskTitle: string | null;
  requestId: string | null;
  outcome: string;
  isRework: boolean;
  isDeviation: boolean;
  detail: string;
  metadata: Record<string, unknown>;
}

export function eventToItem(ev: ProcessEventRecord): ProcessEventItem {
  return {
    id: ev.id,
    projectId: ev.caseId,
    projectTitle: ev.caseTitle,
    activity: ev.activity,
    stage: ev.stage,
    timestamp: ev.timestampMs,
    isoTime: ev.isoTime,
    actorName: ev.actorName,
    entityType: ev.entityType,
    entityId: ev.entityId,
    taskId: ev.taskId,
    taskTitle: ev.taskTitle,
    outcome: ev.outcome,
    isRework: ev.isRework,
    isDeviation: ev.isDeviation,
    detail: ev.detail,
  };
}

export interface TaskTraceEntry {
  projectId: string;
  taskId: string;
  taskTitle: string;
  kind: "created" | "status" | "submission";
  ts: number;
  status?: string;
  fromStatus?: string;
  toStatus?: string;
  reopened?: boolean;
  version?: number;
  submittedAt?: number;
  decidedAt?: number | null;
}

export interface CashLiquidationTrace {
  id: string;
  version: number;
  status: string;
  submittedAt: number | null;
  decidedAt: number | null;
  leaderDecidedAt: number | null;
  departmentDecidedAt: number | null;
}

export interface IndependentReviewTrace {
  routedAt: number | null;
  decidedAt: number | null;
  status: string;
}

export interface CashTrace {
  requestId: string;
  projectId: string;
  projectTitle: string;
  taskId: string;
  taskTitle: string;
  purpose: string;
  status: string;
  createdAt: number | null;
  leaderDecidedAt: number | null;
  decidedAt: number | null;
  settledAt: number | null;
  liquidationDueAt: number | null;
  releasedAt: number | null;
  acknowledgedAt: number | null;
  liquidations: CashLiquidationTrace[];
  independentReviews: IndependentReviewTrace[];
}

export interface ProjectFacts {
  project: RawRow;
  tasks: RawRow[];
  taskCount: number;
  completedTasks: number;
  budgetAllocated: number;
  cashSpent: number;
}

export interface BuiltEventLog {
  nowMs: number;
  projectsById: Map<string, RawRow>;
  tasksById: Map<string, RawRow>;
  taskProjectMap: Map<string, string>;
  eventsByCase: Map<string, ProcessEventRecord[]>;
  taskTraces: Map<string, TaskTraceEntry[]>;
  cashTraces: Map<string, CashTrace>;
  projectFacts: Map<string, ProjectFacts>;
}

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asInt(value: unknown, fallback = 1): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function titleCase(text: string): string {
  return text.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function resolveActorName(
  actorId: unknown,
  explicitName: unknown,
  profilesById: Map<string, string>,
  fallback = "System",
): string {
  if (typeof explicitName === "string" && explicitName.trim()) {
    return explicitName.trim();
  }
  if (actorId) {
    const resolved = profilesById.get(String(actorId));
    if (resolved) return resolved;
  }
  return fallback;
}

function nearAny(tsList: readonly number[] | undefined, targetMs: number | null, windowMs = 30_000): boolean {
  if (targetMs === null || !tsList || !tsList.length) return false;
  return tsList.some((t) => Math.abs(t - targetMs) <= windowMs);
}

function pushMapArray<K, V>(map: Map<K, V[]>, key: K, item: V): void {
  const existing = map.get(key);
  if (existing) existing.push(item);
  else map.set(key, [item]);
}

function addEvent(
  eventsByCase: Map<string, ProcessEventRecord[]>,
  params: {
    eventId: string;
    caseId: string;
    caseTitle: string;
    activity: string;
    stage: WorkflowStageName;
    tsMs: number | null;
    actorId?: unknown;
    actorName?: string;
    entityType?: string;
    entityId?: string;
    taskId?: string | null;
    taskTitle?: string | null;
    requestId?: string | null;
    outcome?: string;
    isRework?: boolean;
    isDeviation?: boolean;
    detail?: string;
    metadata?: Record<string, unknown>;
    fromMs?: number | null;
    toMs?: number | null;
  },
): void {
  if (params.tsMs === null || !params.caseId) return;
  if (params.fromMs !== null && params.fromMs !== undefined && params.tsMs < params.fromMs) return;
  if (params.toMs !== null && params.toMs !== undefined && params.tsMs > params.toMs) return;

  pushMapArray(eventsByCase, params.caseId, {
    id: params.eventId,
    caseId: params.caseId,
    caseTitle: params.caseTitle,
    activity: params.activity,
    stage: params.stage,
    timestampMs: params.tsMs,
    isoTime: toIso(params.tsMs) || "",
    actorId: params.actorId ? String(params.actorId) : null,
    actorName: params.actorName || "System",
    entityType: params.entityType || "project",
    entityId: params.entityId || params.caseId,
    taskId: params.taskId ?? null,
    taskTitle: params.taskTitle ?? null,
    requestId: params.requestId ?? null,
    outcome: params.outcome || "recorded",
    isRework: Boolean(params.isRework),
    isDeviation: Boolean(params.isDeviation),
    detail: params.detail || "",
    metadata: params.metadata || {},
  });
}

export function buildEventLog(
  raw: Partial<RawProcessMiningSources>,
  options: {
    nowMs?: number | null;
    fromMs?: number | null;
    toMs?: number | null;
  } = {},
): BuiltEventLog {
  const currentMs =
    options.nowMs !== null && options.nowMs !== undefined ? options.nowMs : Date.now();
  const fromMs = options.fromMs ?? null;
  const toMs = options.toMs ?? null;

  const profilesById = new Map<string, string>();
  for (const row of raw.profiles || []) {
    const id = row.id ? String(row.id) : "";
    const fullName = String(row.full_name || "").trim();
    if (id && fullName) profilesById.set(id, fullName);
  }

  const projectsList = (raw.projects || []).filter((p) => Boolean(p.id));
  const projectsById = new Map<string, RawRow>();
  const draftToProject = new Map<string, string>();
  for (const p of projectsList) {
    const pid = String(p.id);
    projectsById.set(pid, p);
    if (p.source_collaboration_draft_id) {
      draftToProject.set(String(p.source_collaboration_draft_id), pid);
    }
  }

  const tasksList = (raw.tasks || []).filter((t) => Boolean(t.id));
  const tasksById = new Map<string, RawRow>();
  const taskProjectMap = new Map<string, string>();
  for (const task of tasksList) {
    const tid = String(task.id);
    tasksById.set(tid, task);
    const pid = task.linked_project_id || task.project_id;
    if (pid && projectsById.has(String(pid))) {
      taskProjectMap.set(tid, String(pid));
    }
  }

  const eventsByCase = new Map<string, ProcessEventRecord[]>();
  for (const pid of projectsById.keys()) {
    eventsByCase.set(pid, []);
  }

  // 1. Project lifecycle anchors
  for (const [pid, proj] of projectsById.entries()) {
    const title = String(proj.title || "Untitled project");
    addEvent(eventsByCase, {
      eventId: `project:created:${pid}`,
      caseId: pid,
      caseTitle: title,
      activity: "Project Created",
      stage: "Planning & Setup",
      tsMs: parseTimestampMs(proj.created_at),
      actorId: proj.created_by,
      actorName: resolveActorName(proj.created_by, null, profilesById),
      entityType: "project",
      entityId: pid,
      detail: `Project initialized with status '${String(proj.status || "planning")}'`,
      fromMs,
      toMs,
    });
    addEvent(eventsByCase, {
      eventId: `project:setup:${pid}`,
      caseId: pid,
      caseTitle: title,
      activity: "Project Setup Completed",
      stage: "Planning & Setup",
      tsMs: parseTimestampMs(proj.setup_completed_at),
      actorId: proj.project_lead_id,
      actorName: resolveActorName(proj.project_lead_id, null, profilesById),
      entityType: "project",
      entityId: pid,
      detail: "Details, schedule, lead, and funding readiness verified",
      fromMs,
      toMs,
    });
    addEvent(eventsByCase, {
      eventId: `project:published:${pid}`,
      caseId: pid,
      caseTitle: title,
      activity: "Project Published",
      stage: "Planning & Setup",
      tsMs: parseTimestampMs(proj.published_at),
      actorId: proj.published_by,
      actorName: resolveActorName(proj.published_by, null, profilesById),
      entityType: "project",
      entityId: pid,
      detail: "Activated for office execution",
      fromMs,
      toMs,
    });
    const statusStr = String(proj.status || "");
    if (statusStr === "completed" || statusStr === "archived") {
      const compMs = parseTimestampMs(proj.completed_at) ?? parseTimestampMs(proj.updated_at);
      addEvent(eventsByCase, {
        eventId: `project:completed:${pid}`,
        caseId: pid,
        caseTitle: title,
        activity: "Project Completed",
        stage: "Project Closure",
        tsMs: compMs,
        entityType: "project",
        entityId: pid,
        outcome: "completed",
        detail: `Project status finalized as ${statusStr}`,
        fromMs,
        toMs,
      });
    }
  }

  // 2. Collaboration proposal revisions & change requests
  for (const rev of raw.proposal_revisions || []) {
    const pid = draftToProject.get(String(rev.draft_id || ""));
    if (!pid) continue;
    const title = String(projectsById.get(pid)?.title || "Untitled project");
    const revNum = asInt(rev.revision_number, 1);
    addEvent(eventsByCase, {
      eventId: `proposal_rev:${String(rev.id ?? "")}`,
      caseId: pid,
      caseTitle: title,
      activity: "Proposal Revision Recorded",
      stage: "Planning & Setup",
      tsMs: parseTimestampMs(rev.created_at),
      actorId: rev.created_by,
      actorName: resolveActorName(rev.created_by, null, profilesById),
      entityType: "proposal",
      entityId: String(rev.id || ""),
      isRework: revNum > 1,
      detail: `Revision #${revNum}: ${String(rev.change_summary || rev.summary || "Updated proposal draft")}`,
      fromMs,
      toMs,
    });
  }

  for (const req of raw.proposal_change_requests || []) {
    const pid = draftToProject.get(String(req.draft_id || ""));
    if (!pid) continue;
    const title = String(projectsById.get(pid)?.title || "Untitled project");
    addEvent(eventsByCase, {
      eventId: `proposal_cr:${String(req.id ?? "")}`,
      caseId: pid,
      caseTitle: title,
      activity: "Proposal Change Requested",
      stage: "Planning & Setup",
      tsMs: parseTimestampMs(req.created_at),
      actorId: req.requested_by,
      actorName: resolveActorName(req.requested_by, null, profilesById),
      entityType: "proposal",
      entityId: String(req.id || ""),
      outcome: "changes_requested",
      isRework: true,
      detail: String(req.reason || req.summary || req.target_type || "Proposal change request"),
      fromMs,
      toMs,
    });
  }

  // 3. Project field history
  for (const hist of raw.project_field_history || []) {
    const pid = String(hist.project_id || "");
    const proj = projectsById.get(pid);
    if (!proj) continue;
    const projTitle = String(proj.title || "Untitled project");
    const tsMs = parseTimestampMs(hist.occurred_at);
    const pubMs = parseTimestampMs(proj.published_at);
    const detailStr = String(hist.detail || "");
    const lowerDetail = detailStr.toLowerCase();
    const midExec = Boolean(
      pubMs !== null &&
        tsMs !== null &&
        tsMs > pubMs &&
        ["target date", "start date", "scope", "project lead"].some((kw) =>
          lowerDetail.includes(kw),
        ),
    );
    const tid = hist.task_id ? String(hist.task_id) : null;
    const taskTitle = tid ? String(tasksById.get(tid)?.title || "") || null : null;
    addEvent(eventsByCase, {
      eventId: `field_hist:${String(hist.id ?? "")}`,
      caseId: pid,
      caseTitle: projTitle,
      activity: midExec ? "Mid-Project Scope / Schedule Change" : "Project Details Updated",
      stage: "Planning & Setup",
      tsMs,
      actorName: String(hist.actor_name || "System"),
      entityType: tid ? "task" : "project",
      entityId: tid || pid,
      taskId: tid,
      taskTitle,
      outcome: "changed",
      isDeviation: midExec,
      detail: `${String(hist.title || "Updated")}: ${detailStr.slice(0, 180)}`,
      fromMs,
      toMs,
    });
  }

  // 4. Project seals
  for (const seal of raw.project_seals || []) {
    const pid = String(seal.project_id || "");
    const proj = projectsById.get(pid);
    if (!proj) continue;
    addEvent(eventsByCase, {
      eventId: `seal:${String(seal.id ?? "")}`,
      caseId: pid,
      caseTitle: String(proj.title || "Untitled project"),
      activity: "Project Sealed on Ledger",
      stage: "Project Closure",
      tsMs: parseTimestampMs(seal.sealed_at),
      entityType: "project",
      entityId: pid,
      outcome: "sealed",
      detail: `Certificate v${String(seal.version || 1)} anchored on-chain`,
      fromMs,
      toMs,
    });
  }

  // Track submission timestamps per task so mirrored status/audit rows don't double-count
  const submissionSubmitTs = new Map<string, number[]>();
  const submissionReturnTs = new Map<string, number[]>();
  const submissionApproveTs = new Map<string, number[]>();
  for (const sub of raw.task_submissions || []) {
    const tid = String(sub.task_id || "");
    if (!tid) continue;
    const subAt = parseTimestampMs(sub.submitted_at);
    const decAt = parseTimestampMs(sub.decided_at);
    const status = String(sub.status || "pending");
    if (subAt !== null) pushMapArray(submissionSubmitTs, tid, subAt);
    if (decAt !== null) {
      if (status === "changes_requested" || status === "rejected") {
        pushMapArray(submissionReturnTs, tid, decAt);
      } else if (status === "approved") {
        pushMapArray(submissionApproveTs, tid, decAt);
      }
    }
  }

  // 5. Tasks + task status history + submissions + progress blockers
  const taskCreatedTs = new Map<string, number>();
  const taskTraces = new Map<string, TaskTraceEntry[]>();
  for (const [tid, task] of tasksById.entries()) {
    const pid = taskProjectMap.get(tid);
    if (!pid) continue;
    const projTitle = String(projectsById.get(pid)?.title || "Untitled project");
    const taskTitle = String(task.title || "Untitled task");
    const createdMs = parseTimestampMs(task.created_at);
    if (createdMs !== null) taskCreatedTs.set(tid, createdMs);
    addEvent(eventsByCase, {
      eventId: `task:created:${tid}`,
      caseId: pid,
      caseTitle: projTitle,
      activity: "Task Created",
      stage: "Task Execution",
      tsMs: createdMs,
      entityType: "task",
      entityId: tid,
      taskId: tid,
      taskTitle,
      detail: `Initial status: ${String(task.status || "todo").replace(/_/g, " ")}`,
      fromMs,
      toMs,
    });
    if (createdMs !== null) {
      pushMapArray(taskTraces, tid, {
        projectId: pid,
        taskId: tid,
        taskTitle,
        kind: "created",
        status: "todo",
        ts: createdMs,
      });
    }
  }

  for (const sh of raw.task_status_history || []) {
    const tid = String(sh.task_id || "");
    const pid = taskProjectMap.get(tid);
    if (!pid) continue;
    const projTitle = String(projectsById.get(pid)?.title || "Untitled project");
    const taskTitle = String(tasksById.get(tid)?.title || "Untitled task");
    const fromS = String(sh.from_status || "");
    const toS = String(sh.to_status || "");
    const tsMs = parseTimestampMs(sh.created_at);
    const noteStr = String(sh.note || "").trim();
    const actor = resolveActorName(sh.actor_id, sh.actor_name, profilesById);
    const reopened = fromS === "completed" && toS !== "completed";

    if (tsMs !== null) {
      pushMapArray(taskTraces, tid, {
        projectId: pid,
        taskId: tid,
        taskTitle,
        kind: "status",
        fromStatus: fromS,
        toStatus: toS,
        ts: tsMs,
        reopened,
      });
    }

    const createdForTask = taskCreatedTs.get(tid);
    if (
      toS === "pending_assignment" &&
      (!fromS || noteStr.toLowerCase() === "task created") &&
      createdForTask !== undefined &&
      Math.abs(createdForTask - (tsMs || 0)) <= 30_000
    ) {
      continue;
    }
    if (toS === "for_review" && nearAny(submissionSubmitTs.get(tid), tsMs)) continue;
    if (toS === "changes_requested" && nearAny(submissionReturnTs.get(tid), tsMs)) continue;
    if (toS === "completed" && nearAny(submissionApproveTs.get(tid), tsMs)) continue;

    let act: string;
    let stg: WorkflowStageName;
    let isRw = false;
    let isDev = false;
    if (reopened) {
      act = "Task Reopened After Completion";
      stg = "Task Execution";
      isRw = true;
      isDev = true;
    } else if (toS === "in_progress") {
      act =
        fromS === "changes_requested" || fromS === "for_review"
          ? "Work Resumed After Fixes"
          : "Task Started (In Progress)";
      stg = "Task Execution";
    } else if (toS === "for_review") {
      act = "Task Moved to Review";
      stg = "Work Review & Approval";
    } else if (toS === "changes_requested") {
      act = "Sent Back for Fixes";
      stg = "Work Review & Approval";
      isRw = true;
    } else if (toS === "completed") {
      act = "Task Marked Completed";
      stg = "Work Review & Approval";
    } else if (toS === "stuck") {
      act = "Task Marked Blocked";
      stg = "Task Execution";
      isDev = true;
    } else {
      act = `Task Status: ${titleCase(toS.replace(/_/g, " "))}`;
      stg = "Task Execution";
    }

    addEvent(eventsByCase, {
      eventId: `status:${String(sh.id ?? "")}`,
      caseId: pid,
      caseTitle: projTitle,
      activity: act,
      stage: stg,
      tsMs,
      actorId: sh.actor_id,
      actorName: actor,
      entityType: "task",
      entityId: tid,
      taskId: tid,
      taskTitle,
      outcome: toS,
      isRework: isRw,
      isDeviation: isDev,
      detail: noteStr || `${fromS || "created"} -> ${toS}`,
      metadata: { from_status: fromS, to_status: toS },
      fromMs,
      toMs,
    });
  }

  // Task & subtask submissions
  const submissionGroups: Array<readonly ["task" | "subtask", RawRow[]]> = [
    ["task", raw.task_submissions || []],
    ["subtask", raw.subtask_submissions || []],
  ];
  for (const [kind, rows] of submissionGroups) {
    for (const sub of rows) {
      const tid = String(sub.task_id || "");
      const pid = taskProjectMap.get(tid);
      if (!pid) continue;
      const projTitle = String(projectsById.get(pid)?.title || "Untitled project");
      const taskTitle = String(tasksById.get(tid)?.title || "Untitled task");
      const version = asInt(sub.version, 1);
      const subAt = parseTimestampMs(sub.submitted_at);
      const decAt = parseTimestampMs(sub.decided_at);
      const status = String(sub.status || "pending");
      const submitter = resolveActorName(
        sub.submitter_id,
        sub.submitter_name,
        profilesById,
        "Submitter",
      );
      const reviewer = resolveActorName(
        sub.decided_by || sub.reviewer_id,
        sub.decided_by_name,
        profilesById,
        "Reviewer",
      );
      const entityId = String(kind === "subtask" ? sub.subtask_id ?? "" : tid);

      addEvent(eventsByCase, {
        eventId: `sub:${kind}:submit:${String(sub.id ?? "")}`,
        caseId: pid,
        caseTitle: projTitle,
        activity: version > 1 ? "Resubmitted for Review" : "Submitted for Review",
        stage: "Work Review & Approval",
        tsMs: subAt,
        actorId: sub.submitter_id,
        actorName: submitter,
        entityType: kind,
        entityId,
        taskId: tid,
        taskTitle,
        outcome: `attempt_${version}`,
        isRework: version > 1,
        detail: `${titleCase(kind)} submission attempt #${version}`,
        metadata: { version, status },
        fromMs,
        toMs,
      });

      if (decAt !== null) {
        const isReturned = status === "changes_requested" || status === "rejected";
        addEvent(eventsByCase, {
          eventId: `sub:${kind}:decide:${String(sub.id ?? "")}`,
          caseId: pid,
          caseTitle: projTitle,
          activity: isReturned ? "Review Sent Back for Fixes" : "Work Submission Approved",
          stage: "Work Review & Approval",
          tsMs: decAt,
          actorId: sub.decided_by || sub.reviewer_id,
          actorName: reviewer,
          entityType: kind,
          entityId,
          taskId: tid,
          taskTitle,
          outcome: status,
          isRework: isReturned,
          detail: String(
            sub.decision_feedback || `Attempt #${version} ${status.replace(/_/g, " ")}`,
          ),
          metadata: { version, status },
          fromMs,
          toMs,
        });
      }

      if (kind === "task" && subAt !== null) {
        pushMapArray(taskTraces, tid, {
          projectId: pid,
          taskId: tid,
          taskTitle,
          kind: "submission",
          version,
          status,
          submittedAt: subAt,
          decidedAt: decAt,
          ts: subAt,
        });
      }
    }
  }

  // Task & subtask blockers
  const progressGroups: Array<readonly ["task" | "subtask", RawRow[]]> = [
    ["task", raw.task_progress || []],
    ["subtask", raw.subtask_progress || []],
  ];
  for (const [kind, rows] of progressGroups) {
    for (const prog of rows) {
      const blocker = String(prog.blocker || "").trim();
      const cat = String(prog.blocker_category || "").trim().toLowerCase();
      if (!blocker || cat === "none") continue;
      const tid = String(prog.task_id || "");
      const pid = taskProjectMap.get(tid);
      if (!pid) continue;
      addEvent(eventsByCase, {
        eventId: `blocker:${kind}:${String(prog.id ?? "")}`,
        caseId: pid,
        caseTitle: String(projectsById.get(pid)?.title || "Untitled project"),
        activity: "Blocker Reported",
        stage: "Task Execution",
        tsMs: parseTimestampMs(prog.created_at),
        actorId: prog.author_id,
        actorName: resolveActorName(prog.author_id, prog.author_name, profilesById),
        entityType: kind,
        entityId: String(kind === "subtask" ? prog.subtask_id ?? "" : tid),
        taskId: tid,
        taskTitle: String(tasksById.get(tid)?.title || "Untitled task"),
        outcome: "blocked",
        isDeviation: true,
        detail: blocker.slice(0, 180),
        fromMs,
        toMs,
      });
    }
  }

  // 6. Budget allocations
  const allocDecidedTs = new Map<string, number[]>();
  for (const alloc of raw.allocations || []) {
    const tid = String(alloc.task_id || "");
    const pid = taskProjectMap.get(tid);
    if (!pid) continue;
    const projTitle = String(projectsById.get(pid)?.title || "Untitled project");
    const taskTitle = String(tasksById.get(tid)?.title || "Untitled task");
    const amt = asNumber(alloc.amount, 0);
    const status = String(alloc.status || "pending");
    addEvent(eventsByCase, {
      eventId: `alloc:req:${String(alloc.id ?? "")}`,
      caseId: pid,
      caseTitle: projTitle,
      activity: "Task Budget Requested",
      stage: "Budget & Funding",
      tsMs: parseTimestampMs(alloc.requested_at),
      actorId: alloc.requested_by,
      actorName: resolveActorName(alloc.requested_by, null, profilesById),
      entityType: "budget_allocation",
      entityId: String(alloc.id || ""),
      taskId: tid,
      taskTitle,
      detail: `${formatPhpAmount(amt)} requested for ${taskTitle}`,
      metadata: { amount: amt },
      fromMs,
      toMs,
    });
    const decMs = parseTimestampMs(alloc.decided_at);
    if (decMs !== null) {
      pushMapArray(allocDecidedTs, tid, decMs);
      const rejected = status === "rejected" || status === "cancelled";
      addEvent(eventsByCase, {
        eventId: `alloc:dec:${String(alloc.id ?? "")}`,
        caseId: pid,
        caseTitle: projTitle,
        activity: rejected ? "Budget Allocation Declined" : "Task Budget Approved",
        stage: "Budget & Funding",
        tsMs: decMs,
        actorId: alloc.decided_by,
        actorName: resolveActorName(alloc.decided_by, null, profilesById),
        entityType: "budget_allocation",
        entityId: String(alloc.id || ""),
        taskId: tid,
        taskTitle,
        outcome: status,
        isRework: rejected,
        detail: String(alloc.decision_reason || `${formatPhpAmount(amt)} ${status}`),
        metadata: { amount: amt, status },
        fromMs,
        toMs,
      });
    }
  }

  // 7. Petty cash requests, releases, liquidations & independent reviews
  const cashTraces = new Map<string, CashTrace>();
  for (const pcr of raw.petty_cash_requests || []) {
    const rid = String(pcr.id || "");
    const tid = String(pcr.task_id || "");
    const pid = taskProjectMap.get(tid);
    if (!rid || !pid) continue;
    const projTitle = String(projectsById.get(pid)?.title || "Untitled project");
    const taskTitle = String(tasksById.get(tid)?.title || "Untitled task");
    const createdMs = parseTimestampMs(pcr.created_at);
    const leaderMs = parseTimestampMs(pcr.leader_decided_at);
    const decMs = parseTimestampMs(pcr.decided_at);
    const settledMs = parseTimestampMs(pcr.settled_at);
    const dueMs = parseTimestampMs(pcr.liquidation_due_at);
    const status = String(pcr.status || "");
    const amt = asNumber(pcr.requested_amount, 0);

    cashTraces.set(rid, {
      requestId: rid,
      projectId: pid,
      projectTitle: projTitle,
      taskId: tid,
      taskTitle,
      purpose: String(pcr.purpose || "Cash advance"),
      status,
      createdAt: createdMs,
      leaderDecidedAt: leaderMs,
      decidedAt: decMs,
      settledAt: settledMs,
      liquidationDueAt: dueMs,
      releasedAt: null,
      acknowledgedAt: null,
      liquidations: [],
      independentReviews: [],
    });

    addEvent(eventsByCase, {
      eventId: `pcr:created:${rid}`,
      caseId: pid,
      caseTitle: projTitle,
      activity: "Cash Advance Requested",
      stage: "Cash Advance & Liquidation",
      tsMs: createdMs,
      actorId: pcr.requester_id,
      actorName: resolveActorName(pcr.requester_id, null, profilesById, "Requester"),
      entityType: "petty_cash_request",
      entityId: rid,
      taskId: tid,
      taskTitle,
      requestId: rid,
      detail: `${formatPhpAmount(amt)} · ${String(pcr.purpose || "Petty cash")}`,
      fromMs,
      toMs,
    });

    if (leaderMs !== null) {
      const leaderReturned = status === "leader_changes_requested";
      addEvent(eventsByCase, {
        eventId: `pcr:leader:${rid}`,
        caseId: pid,
        caseTitle: projTitle,
        activity: leaderReturned ? "Cash Request Returned by Lead" : "Cash Request Lead Reviewed",
        stage: "Cash Advance & Liquidation",
        tsMs: leaderMs,
        entityType: "petty_cash_request",
        entityId: rid,
        taskId: tid,
        taskTitle,
        requestId: rid,
        outcome: leaderReturned ? "changes_requested" : "reviewed",
        isRework: leaderReturned,
        detail: String(pcr.purpose || "Lead review"),
        fromMs,
        toMs,
      });
    }

    if (decMs !== null) {
      const deptReturned =
        status === "department_changes_requested" ||
        status === "changes_requested" ||
        status === "rejected";
      addEvent(eventsByCase, {
        eventId: `pcr:decided:${rid}`,
        caseId: pid,
        caseTitle: projTitle,
        activity: deptReturned ? "Cash Advance Returned / Rejected" : "Cash Advance Approved",
        stage: "Cash Advance & Liquidation",
        tsMs: decMs,
        entityType: "petty_cash_request",
        entityId: rid,
        taskId: tid,
        taskTitle,
        requestId: rid,
        outcome: status,
        isRework: deptReturned,
        detail: `${formatPhpAmount(asNumber(pcr.approved_amount || amt, amt))} · ${status.replace(/_/g, " ")}`,
        fromMs,
        toMs,
      });
    }

    if (settledMs !== null) {
      addEvent(eventsByCase, {
        eventId: `pcr:settled:${rid}`,
        caseId: pid,
        caseTitle: projTitle,
        activity: "Liquidation Settled",
        stage: "Cash Advance & Liquidation",
        tsMs: settledMs,
        entityType: "petty_cash_request",
        entityId: rid,
        taskId: tid,
        taskTitle,
        requestId: rid,
        outcome: "settled",
        isDeviation: Boolean(dueMs !== null && settledMs > dueMs),
        detail: `Actual spent: ${formatPhpAmount(asNumber(pcr.actual_spent, 0))}`,
        fromMs,
        toMs,
      });
    }
  }

  for (const rel of raw.petty_cash_releases || []) {
    const rid = String(rel.request_id || "");
    const trace = cashTraces.get(rid);
    if (!trace) continue;
    const relMs = parseTimestampMs(rel.released_at);
    const ackMs = parseTimestampMs(rel.acknowledged_at);
    if (relMs !== null && (trace.releasedAt === null || relMs < trace.releasedAt)) {
      trace.releasedAt = relMs;
    }
    if (ackMs !== null && (trace.acknowledgedAt === null || ackMs < trace.acknowledgedAt)) {
      trace.acknowledgedAt = ackMs;
    }
    addEvent(eventsByCase, {
      eventId: `rel:released:${String(rel.id ?? "")}`,
      caseId: trace.projectId,
      caseTitle: trace.projectTitle,
      activity: "Cash Released",
      stage: "Cash Advance & Liquidation",
      tsMs: relMs,
      entityType: "petty_cash_release",
      entityId: String(rel.id || ""),
      taskId: trace.taskId,
      taskTitle: trace.taskTitle,
      requestId: rid,
      detail: trace.purpose,
      fromMs,
      toMs,
    });
    addEvent(eventsByCase, {
      eventId: `rel:ack:${String(rel.id ?? "")}`,
      caseId: trace.projectId,
      caseTitle: trace.projectTitle,
      activity: "Cash Receipt Acknowledged",
      stage: "Cash Advance & Liquidation",
      tsMs: ackMs,
      entityType: "petty_cash_release",
      entityId: String(rel.id || ""),
      taskId: trace.taskId,
      taskTitle: trace.taskTitle,
      requestId: rid,
      detail: trace.purpose,
      fromMs,
      toMs,
    });
  }

  const liquidationsById = new Map<string, { row: RawRow; trace: CashTrace }>();
  for (const liq of raw.petty_cash_liquidations || []) {
    const lid = String(liq.id || "");
    const rid = String(liq.request_id || "");
    const trace = cashTraces.get(rid);
    if (!lid || !trace) continue;
    liquidationsById.set(lid, { row: liq, trace });
    const version = asInt(liq.version, 1);
    const subMs = parseTimestampMs(liq.submitted_at);
    const decMs =
      parseTimestampMs(liq.department_decided_at) ??
      parseTimestampMs(liq.decided_at) ??
      parseTimestampMs(liq.leader_decided_at);
    const status = String(liq.status || "pending");
    trace.liquidations.push({
      id: lid,
      version,
      status,
      submittedAt: subMs,
      decidedAt: decMs,
      leaderDecidedAt: parseTimestampMs(liq.leader_decided_at),
      departmentDecidedAt: parseTimestampMs(liq.department_decided_at),
    });

    addEvent(eventsByCase, {
      eventId: `liq:sub:${lid}`,
      caseId: trace.projectId,
      caseTitle: trace.projectTitle,
      activity: version > 1 ? "Liquidation Resubmitted" : "Liquidation Submitted",
      stage: "Cash Advance & Liquidation",
      tsMs: subMs,
      actorId: liq.submitted_by,
      actorName: resolveActorName(liq.submitted_by, null, profilesById, "Submitter"),
      entityType: "petty_cash_liquidation",
      entityId: lid,
      taskId: trace.taskId,
      taskTitle: trace.taskTitle,
      requestId: rid,
      outcome: `version_${version}`,
      isRework: version > 1,
      detail: `Liquidation v${version} · Declared spent ${formatPhpAmount(asNumber(liq.declared_spent, 0))}`,
      fromMs,
      toMs,
    });

    if (decMs !== null && status === "changes_requested") {
      addEvent(eventsByCase, {
        eventId: `liq:ret:${lid}`,
        caseId: trace.projectId,
        caseTitle: trace.projectTitle,
        activity: "Liquidation Returned for Revision",
        stage: "Cash Advance & Liquidation",
        tsMs: decMs,
        actorId: liq.decided_by,
        actorName: resolveActorName(liq.decided_by, null, profilesById, "Reviewer"),
        entityType: "petty_cash_liquidation",
        entityId: lid,
        taskId: trace.taskId,
        taskTitle: trace.taskTitle,
        requestId: rid,
        outcome: status,
        isRework: true,
        detail: String(liq.decision_reason || `Liquidation v${version} returned`),
        fromMs,
        toMs,
      });
    }
  }

  for (const rev of raw.liquidation_independent_reviews || []) {
    const lid = String(rev.liquidation_id || "");
    const parent = liquidationsById.get(lid);
    if (!parent) continue;
    const { trace } = parent;
    const routedMs = parseTimestampMs(rev.routed_at);
    const decMs = parseTimestampMs(rev.decided_at);
    const status = String(rev.status || "pending");
    trace.independentReviews.push({
      routedAt: routedMs,
      decidedAt: decMs,
      status,
    });
    addEvent(eventsByCase, {
      eventId: `ind_rev:route:${String(rev.id ?? "")}`,
      caseId: trace.projectId,
      caseTitle: trace.projectTitle,
      activity: "Independent Liquidation Review Routed",
      stage: "Cash Advance & Liquidation",
      tsMs: routedMs,
      entityType: "liquidation_review",
      entityId: String(rev.id || ""),
      taskId: trace.taskId,
      taskTitle: trace.taskTitle,
      requestId: trace.requestId,
      detail: String(rev.route_reason || "Conflict-of-interest review"),
      fromMs,
      toMs,
    });
    if (decMs !== null) {
      const returned = status === "changes_requested" || status === "rejected";
      addEvent(eventsByCase, {
        eventId: `ind_rev:dec:${String(rev.id ?? "")}`,
        caseId: trace.projectId,
        caseTitle: trace.projectTitle,
        activity: returned ? "Independent Review Returned" : "Independent Review Approved",
        stage: "Cash Advance & Liquidation",
        tsMs: decMs,
        actorId: rev.reviewer_id,
        actorName: resolveActorName(rev.reviewer_id, null, profilesById, "Reviewer"),
        entityType: "liquidation_review",
        entityId: String(rev.id || ""),
        taskId: trace.taskId,
        taskTitle: trace.taskTitle,
        requestId: trace.requestId,
        outcome: status,
        isRework: returned,
        detail: String(rev.decision_reason || status),
        fromMs,
        toMs,
      });
    }
  }

  // 8. Selected project/budget audit events
  const trackedAuditActions = new Set([
    "project.funding_authorized",
    "project.task_funding_allocated",
    "work_proposal.submitted",
    "work_proposal.changes_requested",
    "work_proposal.approved",
  ]);
  for (const ae of raw.audit_events || []) {
    const action = String(ae.action || "");
    if (!trackedAuditActions.has(action)) continue;
    const eid = String(ae.entity_id || "");
    const etype = String(ae.entity_type || "");
    let pid =
      etype === "project" && projectsById.has(eid) ? eid : taskProjectMap.get(eid) || "";
    if (!pid) {
      const meta =
        ae.metadata && typeof ae.metadata === "object"
          ? (ae.metadata as Record<string, unknown>)
          : {};
      const metaPid = String(meta.projectId || "");
      if (projectsById.has(metaPid)) pid = metaPid;
    }
    if (!pid) continue;
    const projTitle = String(projectsById.get(pid)?.title || "Untitled project");
    const tid = etype === "task" ? eid : null;
    const aeTs = parseTimestampMs(ae.created_at);
    if (action === "project.task_funding_allocated" && tid && nearAny(allocDecidedTs.get(tid), aeTs)) {
      continue;
    }
    const taskTitle = tid ? String(tasksById.get(tid)?.title || "") || null : null;
    let act: string;
    let stg: WorkflowStageName;
    let isRw = false;
    if (action === "project.funding_authorized") {
      act = "Project Funding Authorized";
      stg = "Budget & Funding";
    } else if (action === "project.task_funding_allocated") {
      act = "Task Budget Allocated";
      stg = "Budget & Funding";
    } else if (action === "work_proposal.changes_requested") {
      act = "Contributor Proposal Returned";
      stg = "Work Review & Approval";
      isRw = true;
    } else if (action === "work_proposal.approved") {
      act = "Contributor Proposal Approved";
      stg = "Work Review & Approval";
    } else {
      act = "Contributor Proposal Submitted";
      stg = "Work Review & Approval";
    }

    addEvent(eventsByCase, {
      eventId: `audit:${String(ae.id ?? "")}`,
      caseId: pid,
      caseTitle: projTitle,
      activity: act,
      stage: stg,
      tsMs: aeTs,
      actorId: ae.actor_id,
      actorName: resolveActorName(ae.actor_id, ae.actor_name, profilesById),
      entityType: etype || "project",
      entityId: eid || pid,
      taskId: tid,
      taskTitle,
      isRework: isRw,
      detail: String(ae.reason || ae.change_summary || action),
      fromMs,
      toMs,
    });
  }

  // Sort each case chronologically
  for (const list of eventsByCase.values()) {
    list.sort((a, b) => {
      if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
      const sa = STAGE_INDEX[a.stage] ?? 99;
      const sb = STAGE_INDEX[b.stage] ?? 99;
      if (sa !== sb) return sa - sb;
      if (a.activity !== b.activity) return a.activity < b.activity ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  // Per-project summary facts
  const projectFacts = new Map<string, ProjectFacts>();
  for (const [pid, proj] of projectsById.entries()) {
    const projTasks = tasksList.filter((t) => taskProjectMap.get(String(t.id)) === pid);
    const projTaskIds = new Set(projTasks.map((t) => String(t.id)));
    let budgetAllocated = 0;
    for (const a of raw.allocations || []) {
      if (
        projTaskIds.has(String(a.task_id || "")) &&
        (a.subtask_id === null || a.subtask_id === undefined) &&
        a.status === "approved"
      ) {
        budgetAllocated += asNumber(a.amount, 0);
      }
    }
    let cashSpent = 0;
    for (const r of raw.petty_cash_requests || []) {
      if (projTaskIds.has(String(r.task_id || ""))) {
        cashSpent += asNumber(r.actual_spent ?? r.released_amount ?? 0, 0);
      }
    }
    projectFacts.set(pid, {
      project: proj,
      tasks: projTasks,
      taskCount: projTasks.filter((t) => t.status !== "cancelled").length,
      completedTasks: projTasks.filter((t) => t.status === "completed").length,
      budgetAllocated: roundTo(budgetAllocated, 2),
      cashSpent: roundTo(cashSpent, 2),
    });
  }

  return {
    nowMs: currentMs,
    projectsById,
    tasksById,
    taskProjectMap,
    eventsByCase,
    taskTraces,
    cashTraces,
    projectFacts,
  };
}
