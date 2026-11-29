import type {
  ActivityEdge,
  DfgEdge,
  DfgNode,
  ProcessMiningReport,
  ProcessRecommendation,
  ProjectProcessSummary,
  ReworkDeviationItem,
  StageBreakdownItem,
  WorkflowStageName,
  WorkflowVariant,
} from "../types";
import {
  buildEventLog,
  eventToItem,
  parseTimestampMs,
  toIso,
  WORKFLOW_STAGES,
  type ProcessEventRecord,
} from "./eventLog";
import {
  computeStats,
  DAY_HOURS,
  HOUR_MS,
  hoursBetween,
  humanHours,
  mean,
  median,
  roundTo,
} from "./stats";
import type { ProgressReporter, RawProcessMiningSources } from "./supabaseReader";

const REFERENCE_STAGE_EDGES = new Set<string>([
  "Planning & Setup->Budget & Funding",
  "Planning & Setup->Task Execution",
  "Budget & Funding->Task Execution",
  "Task Execution->Budget & Funding",
  "Task Execution->Work Review & Approval",
  "Task Execution->Cash Advance & Liquidation",
  "Task Execution->Project Closure",
  "Budget & Funding->Cash Advance & Liquidation",
  "Work Review & Approval->Cash Advance & Liquidation",
  "Work Review & Approval->Project Closure",
  "Cash Advance & Liquidation->Work Review & Approval",
  "Cash Advance & Liquidation->Project Closure",
]);

interface StageNodeData {
  eventCount: number;
  projects: Set<string>;
  reworkCount: number;
}

interface ActivityEdgeMeta {
  fromActivity: string;
  toActivity: string;
  stageFrom: WorkflowStageName;
  stageTo: WorkflowStageName;
  isRework: boolean;
}

function pairKey(a: string, b: string): string {
  return `${a}\u0000${b}`;
}

function splitPairKey(key: string): [string, string] {
  const sep = key.indexOf("\u0000");
  return [key.slice(0, sep), key.slice(sep + 1)];
}

function incMap(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) || 0) + by);
}

function dedupeProjects(
  items: readonly ReworkDeviationItem[],
  limit?: number,
): Array<{ id: string; title: string }> {
  const seen = new Map<string, { id: string; title: string }>();
  for (const item of items) {
    if (!seen.has(item.projectId)) {
      seen.set(item.projectId, { id: item.projectId, title: item.projectTitle });
    }
  }
  const values = Array.from(seen.values());
  return limit !== undefined ? values.slice(0, limit) : values;
}

export function runProcessMining(
  raw: Partial<RawProcessMiningSources>,
  options: {
    projectId?: string | null;
    includeCompleted?: boolean;
    fromMs?: number | null;
    toMs?: number | null;
    nowMs?: number | null;
    bottleneckMedianHours?: number;
    bottleneckP90Hours?: number;
    onProgress?: ProgressReporter;
  } = {},
): ProcessMiningReport {
  const {
    projectId = null,
    includeCompleted = true,
    fromMs = null,
    toMs = null,
    nowMs = null,
    onProgress,
  } = options;
  const bottleneckMedianHours =
    typeof options.bottleneckMedianHours === "number" &&
    Number.isFinite(options.bottleneckMedianHours) &&
    options.bottleneckMedianHours > 0
      ? options.bottleneckMedianHours
      : 12;
  const bottleneckP90Hours =
    typeof options.bottleneckP90Hours === "number" &&
    Number.isFinite(options.bottleneckP90Hours) &&
    options.bottleneckP90Hours > 0
      ? options.bottleneckP90Hours
      : 48;

  const report: ProgressReporter = (stage, message, current, total) => {
    onProgress?.(stage, message, current, total);
  };

  report(
    "reconstructing_traces",
    "Reconstructing chronological project and task workflow traces…",
    null,
    null,
  );
  const log = buildEventLog(raw, { nowMs, fromMs, toMs });
  const {
    nowMs: currentMs,
    projectsById,
    tasksById,
    taskProjectMap,
    eventsByCase,
    taskTraces,
    cashTraces,
    projectFacts,
  } = log;

  let targetProjectIds =
    projectId && projectsById.has(projectId)
      ? [projectId]
      : Array.from(projectsById.keys());
  if (!includeCompleted && !projectId) {
    targetProjectIds = targetProjectIds.filter((pid) => {
      const status = String(projectsById.get(pid)?.status || "");
      return status !== "completed" && status !== "archived";
    });
  }
  const targetProjectSet = new Set(targetProjectIds);

  report(
    "discovering_workflow",
    `Discovering Directly-Follows workflow graph across ${targetProjectIds.length} project(s)…`,
    targetProjectIds.length,
    targetProjectIds.length,
  );

  // ── 1. Directly-Follows Graph (Stage-level + Activity-level) ──
  const stageNodes = new Map<WorkflowStageName, StageNodeData>();
  for (const stg of WORKFLOW_STAGES) {
    stageNodes.set(stg, { eventCount: 0, projects: new Set(), reworkCount: 0 });
  }

  const stageEdgeDurations = new Map<string, number[]>();
  const stageEdgeProjects = new Map<string, Set<string>>();
  const stageEdgeRework = new Map<string, number>();

  const activityEdgeDurations = new Map<string, number[]>();
  const activityEdgeMeta = new Map<string, ActivityEdgeMeta>();

  const allEventsFlat: ProcessEventRecord[] = [];
  const projectStageSequences = new Map<string, string[]>();
  const projectReworkCounts = new Map<string, number>();
  const projectDeviationCounts = new Map<string, number>();
  const projectUnexpectedJumps = new Map<string, number>();
  const reworkAndDeviations: ReworkDeviationItem[] = [];

  function recordTransition(
    pid: string,
    prev: ProcessEventRecord,
    curr: ProcessEventRecord,
    allowSelfActivity = true,
  ): void {
    if (curr.timestampMs < prev.timestampMs) return;
    const deltaH = hoursBetween(prev.timestampMs, curr.timestampMs) ?? 0;
    const isGenuineReturn = Boolean(
      curr.isRework ||
        (prev.stage === "Work Review & Approval" && curr.stage === "Task Execution") ||
        curr.activity === "Work Resumed After Fixes" ||
        curr.activity === "Task Reopened After Completion",
    );

    if (allowSelfActivity && prev.activity !== curr.activity) {
      const actKey = pairKey(prev.activity, curr.activity);
      const list = activityEdgeDurations.get(actKey);
      if (list) list.push(deltaH);
      else activityEdgeDurations.set(actKey, [deltaH]);

      let meta = activityEdgeMeta.get(actKey);
      if (!meta) {
        meta = {
          fromActivity: prev.activity,
          toActivity: curr.activity,
          stageFrom: prev.stage,
          stageTo: curr.stage,
          isRework: false,
        };
        activityEdgeMeta.set(actKey, meta);
      }
      if (isGenuineReturn) meta.isRework = true;
    }

    if (prev.stage !== curr.stage) {
      const sKey = pairKey(prev.stage, curr.stage);
      const list = stageEdgeDurations.get(sKey);
      if (list) list.push(deltaH);
      else stageEdgeDurations.set(sKey, [deltaH]);

      let pset = stageEdgeProjects.get(sKey);
      if (!pset) {
        pset = new Set();
        stageEdgeProjects.set(sKey, pset);
      }
      pset.add(pid);

      if (isGenuineReturn) {
        incMap(stageEdgeRework, sKey);
      } else if (!REFERENCE_STAGE_EDGES.has(`${prev.stage}->${curr.stage}`)) {
        incMap(projectUnexpectedJumps, pid);
      }
    }
  }

  for (const pid of targetProjectIds) {
    const evList = eventsByCase.get(pid) || [];
    allEventsFlat.push(...evList);

    const streams = new Map<string, ProcessEventRecord[]>();
    const stagesSeenOrder: WorkflowStageName[] = [];
    const reworkedStages = new Set<WorkflowStageName>();

    for (const ev of evList) {
      const node = stageNodes.get(ev.stage)!;
      node.eventCount += 1;
      node.projects.add(pid);
      if (ev.isRework) {
        node.reworkCount += 1;
        incMap(projectReworkCounts, pid);
        reworkedStages.add(ev.stage);
      }
      if (!stagesSeenOrder.includes(ev.stage)) {
        stagesSeenOrder.push(ev.stage);
      }

      const streamKey = ev.requestId
        ? `cash:${ev.requestId}`
        : ev.taskId
          ? `task:${ev.taskId}`
          : `project:${pid}`;
      const stream = streams.get(streamKey);
      if (stream) stream.push(ev);
      else streams.set(streamKey, [ev]);
    }

    for (const streamEvents of streams.values()) {
      for (let idx = 1; idx < streamEvents.length; idx += 1) {
        recordTransition(pid, streamEvents[idx - 1], streamEvents[idx]);
      }
    }

    const projectStream = streams.get(`project:${pid}`) || [];
    const projEvents = projectStream.filter((e) => e.stage !== "Project Closure");
    const projClosure = projectStream.filter((e) => e.stage === "Project Closure");
    const projAnchor =
      projEvents.length > 0
        ? projEvents[projEvents.length - 1]
        : evList.length > 0
          ? evList[0]
          : null;

    if (projAnchor) {
      for (const [key, streamEvents] of streams.entries()) {
        if (key.startsWith("task:") && streamEvents.length > 0) {
          recordTransition(pid, projAnchor, streamEvents[0], false);
        }
      }
    }
    for (const [key, streamEvents] of streams.entries()) {
      if (key.startsWith("cash:") && streamEvents.length > 0) {
        const tid = streamEvents[0].taskId;
        const taskEvents = tid ? streams.get(`task:${tid}`) || [] : [];
        const prior = taskEvents.filter((e) => e.timestampMs <= streamEvents[0].timestampMs);
        const bridgeSrc = prior.length > 0 ? prior[prior.length - 1] : projAnchor;
        if (bridgeSrc) {
          recordTransition(pid, bridgeSrc, streamEvents[0], false);
        }
      }
    }
    if (projClosure.length > 0) {
      const nonClosure = evList.filter((e) => e.stage !== "Project Closure");
      if (nonClosure.length > 0) {
        recordTransition(pid, nonClosure[nonClosure.length - 1], projClosure[0], false);
      }
    }

    const compactPath = stagesSeenOrder.map((stg) =>
      reworkedStages.has(stg) ? `${stg} (Sent back)` : stg,
    );
    projectStageSequences.set(pid, compactPath.length ? compactPath : ["Planning & Setup"]);
  }

  report(
    "analyzing_bottlenecks",
    "Measuring stage waiting times, bottlenecks, and rework loops…",
    null,
    null,
  );

  // ── 2. Paired-Entity Bottleneck & Waiting Time Measurement ──
  const stageWaits = new Map<WorkflowStageName, number[]>();
  const stageActiveWaiting = new Map<WorkflowStageName, number>();
  for (const stg of WORKFLOW_STAGES) {
    stageWaits.set(stg, []);
    stageActiveWaiting.set(stg, 0);
  }
  const stageWaitsByProject = new Map<string, Map<WorkflowStageName, number[]>>();
  for (const pid of targetProjectIds) {
    const byStage = new Map<WorkflowStageName, number[]>();
    for (const stg of WORKFLOW_STAGES) byStage.set(stg, []);
    stageWaitsByProject.set(pid, byStage);
  }

  function recordWait(
    pid: string,
    stage: WorkflowStageName,
    hours: number | null,
    active = false,
  ): void {
    const byProject = stageWaitsByProject.get(pid);
    if (!byProject || hours === null) return;
    const clamped = Math.max(0, hours);
    stageWaits.get(stage)!.push(clamped);
    byProject.get(stage)!.push(clamped);
    if (active) {
      stageActiveWaiting.set(stage, (stageActiveWaiting.get(stage) || 0) + 1);
    }
  }

  // 2a. Planning & Closure waits per project
  for (const pid of targetProjectIds) {
    const proj = projectsById.get(pid)!;
    const projTitle = String(proj.title || "Untitled project");
    let createdMs: number | null = null;
    let setupMs: number | null = null;
    let pubMs: number | null = null;
    let compMs: number | null = null;
    let sealMs: number | null = null;

    for (const ev of eventsByCase.get(pid) || []) {
      if (ev.activity === "Project Created" && createdMs === null) {
        createdMs = ev.timestampMs;
      } else if (ev.activity === "Project Setup Completed") {
        setupMs = ev.timestampMs;
      } else if (ev.activity === "Project Published") {
        pubMs = ev.timestampMs;
      } else if (ev.activity === "Project Completed") {
        compMs = ev.timestampMs;
      } else if (ev.activity === "Project Sealed on Ledger") {
        sealMs = ev.timestampMs;
      }
      if (ev.isDeviation && ev.activity.includes("Scope / Schedule Change")) {
        incMap(projectDeviationCounts, pid);
        reworkAndDeviations.push({
          id: ev.id,
          category: "deviation",
          kind: "mid_execution_change",
          severity: "medium",
          title: "Mid-project scope or schedule change",
          description: ev.detail,
          projectId: pid,
          projectTitle: projTitle,
          taskId: ev.taskId,
          taskTitle: ev.taskTitle,
          entityType: ev.entityType,
          entityId: ev.entityId,
          count: 1,
          durationHours: null,
          occurredAt: ev.isoTime,
        });
      }
    }

    if (createdMs !== null) {
      if (pubMs !== null) {
        recordWait(pid, "Planning & Setup", hoursBetween(createdMs, pubMs));
      } else if (setupMs !== null) {
        recordWait(pid, "Planning & Setup", hoursBetween(createdMs, setupMs));
      } else if (String(proj.status || "") === "planning") {
        recordWait(pid, "Planning & Setup", hoursBetween(createdMs, currentMs), true);
      }
    }

    if (compMs !== null) {
      if (sealMs !== null) {
        recordWait(pid, "Project Closure", hoursBetween(compMs, sealMs));
      } else {
        recordWait(pid, "Project Closure", 0);
      }
    }
  }

  // 2b. Budget & Funding allocation approval waits
  for (const alloc of raw.allocations || []) {
    const tid = String(alloc.task_id || "");
    const pid = taskProjectMap.get(tid);
    if (!pid || !stageWaitsByProject.has(pid)) continue;
    const reqMs = parseTimestampMs(alloc.requested_at);
    const decMs = parseTimestampMs(alloc.decided_at);
    if (fromMs !== null && reqMs !== null && reqMs < fromMs) continue;
    if (toMs !== null && reqMs !== null && reqMs > toMs) continue;
    if (reqMs !== null) {
      if (decMs !== null) {
        recordWait(pid, "Budget & Funding", hoursBetween(reqMs, decMs));
      } else if (String(alloc.status || "") === "pending") {
        recordWait(pid, "Budget & Funding", hoursBetween(reqMs, currentMs), true);
      }
    }
  }

  // 2c. Task Execution & Work Review waits + rework / skipped-review deviations
  for (const [tid, trace] of taskTraces.entries()) {
    const pid = taskProjectMap.get(tid);
    if (!pid || !stageWaitsByProject.has(pid)) continue;
    const task = tasksById.get(tid) || {};
    const projTitle = String(projectsById.get(pid)?.title || "Untitled project");
    const taskTitle = String(task.title || "Untitled task");
    const traceSorted = [...trace].sort((a, b) => a.ts - b.ts);

    let inProgressStart: number | null = null;
    const submissionsForTask = traceSorted.filter((item) => item.kind === "submission");
    const statusEvents = traceSorted.filter((item) => item.kind === "status");

    for (const item of statusEvents) {
      const toStatus = item.toStatus || "";
      const fromStatus = item.fromStatus || "";
      if (toStatus === "in_progress" && inProgressStart === null) {
        inProgressStart = item.ts;
      } else if (toStatus === "for_review" && inProgressStart !== null) {
        recordWait(pid, "Task Execution", hoursBetween(inProgressStart, item.ts));
        inProgressStart = null;
      } else if (
        (toStatus === "changes_requested" || toStatus === "in_progress") &&
        (fromStatus === "for_review" || fromStatus === "changes_requested")
      ) {
        inProgressStart = item.ts;
      }
      if (item.reopened) {
        incMap(projectDeviationCounts, pid);
        reworkAndDeviations.push({
          id: `reopened:${tid}:${item.ts}`,
          category: "deviation",
          kind: "reopened_after_completion",
          severity: "high",
          title: `Task reopened after completion: ${taskTitle}`,
          description: `Moved from completed back to ${toStatus.replace(/_/g, " ")}.`,
          projectId: pid,
          projectTitle: projTitle,
          taskId: tid,
          taskTitle,
          entityType: "task",
          entityId: tid,
          count: 1,
          durationHours: null,
          occurredAt: toIso(item.ts),
        });
      }
    }

    const taskStatus = String(task.status || "");
    if (
      inProgressStart !== null &&
      (taskStatus === "in_progress" || taskStatus === "stuck" || taskStatus === "changes_requested")
    ) {
      recordWait(pid, "Task Execution", hoursBetween(inProgressStart, currentMs), true);
    }

    let returnedCount = 0;
    for (const sub of submissionsForTask) {
      const subTs = sub.submittedAt ?? sub.ts;
      const decTs = sub.decidedAt ?? null;
      if (decTs !== null) {
        recordWait(pid, "Work Review & Approval", hoursBetween(subTs, decTs));
      } else if (sub.status === "pending") {
        recordWait(pid, "Work Review & Approval", hoursBetween(subTs, currentMs), true);
      }
      if (sub.status === "changes_requested" || sub.status === "rejected") {
        returnedCount += 1;
      }
    }

    if (returnedCount > 0 || submissionsForTask.length > 1) {
      const loops = Math.max(returnedCount, submissionsForTask.length - 1);
      const lastSub = submissionsForTask[submissionsForTask.length - 1];
      reworkAndDeviations.push({
        id: `task_rework:${tid}`,
        category: "rework",
        kind: "task_review_rework",
        severity: loops >= 2 ? "high" : "medium",
        title: `Sent back during review: '${taskTitle}'`,
        description: `${submissionsForTask.length} submission attempt(s) (${returnedCount} returned for changes).`,
        projectId: pid,
        projectTitle: projTitle,
        taskId: tid,
        taskTitle,
        entityType: "task",
        entityId: tid,
        count: loops,
        durationHours: null,
        occurredAt: toIso(lastSub?.submittedAt ?? null),
      });
    }

    if (taskStatus === "completed" && submissionsForTask.length === 0) {
      incMap(projectDeviationCounts, pid);
      const lastStatusTs =
        statusEvents.length > 0 ? statusEvents[statusEvents.length - 1].ts : null;
      reworkAndDeviations.push({
        id: `skipped_review:${tid}`,
        category: "deviation",
        kind: "skipped_review",
        severity: "medium",
        title: `Finished without review submission: ${taskTitle}`,
        description: "Marked completed without a recorded formal work submission.",
        projectId: pid,
        projectTitle: projTitle,
        taskId: tid,
        taskTitle,
        entityType: "task",
        entityId: tid,
        count: 1,
        durationHours: null,
        occurredAt: toIso(lastStatusTs),
      });
    }
  }

  // 2d. Subtask submissions review times
  for (const sub of raw.subtask_submissions || []) {
    const tid = String(sub.task_id || "");
    const pid = taskProjectMap.get(tid);
    if (!pid || !stageWaitsByProject.has(pid)) continue;
    const subMs = parseTimestampMs(sub.submitted_at);
    const decMs = parseTimestampMs(sub.decided_at);
    if (fromMs !== null && subMs !== null && subMs < fromMs) continue;
    if (toMs !== null && subMs !== null && subMs > toMs) continue;
    if (subMs !== null) {
      if (decMs !== null) {
        recordWait(pid, "Work Review & Approval", hoursBetween(subMs, decMs));
      } else if (String(sub.status || "") === "pending") {
        recordWait(pid, "Work Review & Approval", hoursBetween(subMs, currentMs), true);
      }
    }
  }

  // 2e. Cash Advance & Liquidation paired waits + overdue/return findings
  for (const [rid, trace] of cashTraces.entries()) {
    const pid = trace.projectId;
    if (!stageWaitsByProject.has(pid)) continue;
    const {
      createdAt: createdMs,
      decidedAt: decMs,
      releasedAt: relMs,
      acknowledgedAt: ackMs,
      settledAt: settledMs,
      liquidationDueAt: dueMs,
      status,
    } = trace;

    if (createdMs !== null) {
      if (decMs !== null) {
        recordWait(pid, "Cash Advance & Liquidation", hoursBetween(createdMs, decMs));
      } else if (
        status === "pending" ||
        status === "pending_leader_review" ||
        status === "pending_department_approval"
      ) {
        recordWait(pid, "Cash Advance & Liquidation", hoursBetween(createdMs, currentMs), true);
      }
    }

    if (relMs !== null) {
      if (ackMs !== null) {
        const ackLag = hoursBetween(relMs, ackMs);
        recordWait(pid, "Cash Advance & Liquidation", ackLag);
        if (ackLag !== null && ackLag > 48) {
          incMap(projectDeviationCounts, pid);
          reworkAndDeviations.push({
            id: `unack_lag:${rid}`,
            category: "deviation",
            kind: "release_acknowledgment_delay",
            severity: "low",
            title: `Delayed cash receipt acknowledgment (${humanHours(ackLag)})`,
            description: `${trace.purpose} on task '${trace.taskTitle}'.`,
            projectId: pid,
            projectTitle: trace.projectTitle,
            taskId: trace.taskId,
            taskTitle: trace.taskTitle,
            entityType: "petty_cash_request",
            entityId: rid,
            count: 1,
            durationHours: roundTo(ackLag, 1),
            occurredAt: toIso(ackMs),
          });
        }
      } else if (status === "approved" || status === "released") {
        recordWait(pid, "Cash Advance & Liquidation", hoursBetween(relMs, currentMs), true);
      }

      if (settledMs !== null) {
        recordWait(pid, "Cash Advance & Liquidation", hoursBetween(relMs, settledMs));
      } else if (
        status === "pending_leader_liquidation_review" ||
        status === "pending_department_settlement" ||
        status === "liquidation_submitted" ||
        status === "changes_requested"
      ) {
        recordWait(pid, "Cash Advance & Liquidation", hoursBetween(relMs, currentMs), true);
      }
    }

    if (dueMs !== null) {
      if (settledMs !== null && settledMs > dueMs) {
        const lateH = hoursBetween(dueMs, settledMs) ?? 0;
        incMap(projectDeviationCounts, pid);
        reworkAndDeviations.push({
          id: `late_liq:${rid}`,
          category: "deviation",
          kind: "overdue_liquidation",
          severity: lateH >= 72 ? "high" : "medium",
          title: `Liquidation settled ${humanHours(lateH)} past due date`,
          description: `${trace.purpose} on '${trace.taskTitle}'.`,
          projectId: pid,
          projectTitle: trace.projectTitle,
          taskId: trace.taskId,
          taskTitle: trace.taskTitle,
          entityType: "petty_cash_request",
          entityId: rid,
          count: 1,
          durationHours: roundTo(lateH, 1),
          occurredAt: toIso(settledMs),
        });
      } else if (
        settledMs === null &&
        relMs !== null &&
        currentMs > dueMs &&
        status !== "rejected" &&
        status !== "cancelled"
      ) {
        const lateH = hoursBetween(dueMs, currentMs) ?? 0;
        incMap(projectDeviationCounts, pid);
        reworkAndDeviations.push({
          id: `overdue_liq:${rid}`,
          category: "deviation",
          kind: "overdue_liquidation",
          severity: "high",
          title: `Open liquidation overdue by ${humanHours(lateH)}`,
          description: `${trace.purpose} on '${trace.taskTitle}' remains unsettled.`,
          projectId: pid,
          projectTitle: trace.projectTitle,
          taskId: trace.taskId,
          taskTitle: trace.taskTitle,
          entityType: "petty_cash_request",
          entityId: rid,
          count: 1,
          durationHours: roundTo(lateH, 1),
          occurredAt: toIso(dueMs),
        });
      }
    }

    const liqs = trace.liquidations;
    const returnedLiqs = liqs.filter((item) => item.status === "changes_requested");
    if (liqs.length > 1 || returnedLiqs.length > 0) {
      const loops = Math.max(returnedLiqs.length, liqs.length - 1);
      const lastLiq = liqs[liqs.length - 1];
      reworkAndDeviations.push({
        id: `liq_rework:${rid}`,
        category: "rework",
        kind: "liquidation_rework",
        severity: loops >= 2 ? "high" : "medium",
        title: `Returned liquidation on '${trace.purpose}'`,
        description: `${liqs.length} liquidation submissions on '${trace.taskTitle}' after corrections.`,
        projectId: pid,
        projectTitle: trace.projectTitle,
        taskId: trace.taskId,
        taskTitle: trace.taskTitle,
        entityType: "petty_cash_request",
        entityId: rid,
        count: loops,
        durationHours: null,
        occurredAt: lastLiq && lastLiq.submittedAt ? toIso(lastLiq.submittedAt) : null,
      });
    }
  }

  // ── 3. Stage Breakdown & Bottleneck Identification ──
  report(
    "checking_conformance",
    "Running conformance checks and building recommendations…",
    null,
    null,
  );

  const stageBreakdown: StageBreakdownItem[] = WORKFLOW_STAGES.map((stg) => {
    const waits = stageWaits.get(stg)!;
    const s = computeStats(waits);
    const nodeData = stageNodes.get(stg)!;
    return {
      stage: stg,
      eventCount: nodeData.eventCount,
      projectCount: nodeData.projects.size,
      transitionSamples: waits.length,
      activeWaitingCount: stageActiveWaiting.get(stg) || 0,
      medianWaitHours: s.median,
      meanWaitHours: s.mean,
      p90WaitHours: s.p90,
      maxWaitHours: s.max,
      totalWaitHours: s.total,
      reworkCount: nodeData.reworkCount,
      isBottleneck: false,
    };
  });

  let candidateStages = stageBreakdown.filter(
    (item) =>
      item.transitionSamples > 0 &&
      (item.medianWaitHours >= bottleneckMedianHours ||
        item.p90WaitHours >= bottleneckP90Hours ||
        item.maxWaitHours >= bottleneckP90Hours ||
        (item.activeWaitingCount > 0 &&
          item.maxWaitHours >= Math.min(24, bottleneckP90Hours))),
  );
  if (candidateStages.length === 0) {
    const nonzeroStages = stageBreakdown.filter(
      (item) => item.transitionSamples > 0 && item.maxWaitHours > 0,
    );
    if (nonzeroStages.length > 0) {
      const topNonzero = [...nonzeroStages].sort(
        (a, b) =>
          b.medianWaitHours - a.medianWaitHours || b.maxWaitHours - a.maxWaitHours,
      )[0];
      candidateStages = [topNonzero];
    }
  }

  const bottleneckStageNames = new Set(
    [...candidateStages]
      .sort(
        (a, b) =>
          b.medianWaitHours - a.medianWaitHours ||
          b.p90WaitHours - a.p90WaitHours ||
          b.maxWaitHours - a.maxWaitHours,
      )
      .slice(0, 2)
      .map((item) => item.stage),
  );
  for (const item of stageBreakdown) {
    item.isBottleneck = bottleneckStageNames.has(item.stage);
  }

  const sampledStages = stageBreakdown.filter((item) => item.transitionSamples > 0);
  const longestWaitItem =
    sampledStages.length > 0
      ? [...sampledStages].sort(
          (a, b) =>
            b.medianWaitHours - a.medianWaitHours || b.maxWaitHours - a.maxWaitHours,
        )[0]
      : null;

  // ── 4. Format DFG Payload ──
  const breakdownByStage = new Map(stageBreakdown.map((item) => [item.stage, item]));
  const dfgNodes: DfgNode[] = [];
  for (const stg of WORKFLOW_STAGES) {
    const nd = stageNodes.get(stg)!;
    const sb = breakdownByStage.get(stg)!;
    if (nd.eventCount === 0 && sb.transitionSamples === 0) continue;
    dfgNodes.push({
      id: stg,
      label: stg,
      stage: stg,
      eventCount: nd.eventCount,
      projectCount: nd.projects.size,
      reworkCount: nd.reworkCount,
      medianWaitHours: sb.medianWaitHours,
      maxWaitHours: sb.maxWaitHours,
      activeWaitingCount: sb.activeWaitingCount,
      isBottleneck: sb.isBottleneck,
    });
  }

  const dfgEdges: DfgEdge[] = [];
  for (const [key, durations] of stageEdgeDurations.entries()) {
    const [u, v] = splitPairKey(key);
    const s = computeStats(durations);
    const isRework = (stageEdgeRework.get(key) || 0) > 0;
    const kind: DfgEdge["kind"] = isRework
      ? "rework"
      : bottleneckStageNames.has(v) && s.median >= 12
        ? "bottleneck"
        : "normal";
    dfgEdges.push({
      id: `${u}->${v}`,
      source: u,
      target: v,
      count: durations.length,
      projectCount: stageEdgeProjects.get(key)?.size || 0,
      medianHours: s.median,
      meanHours: s.mean,
      p90Hours: s.p90,
      maxHours: s.max,
      kind,
    });
  }
  dfgEdges.sort((a, b) => b.count - a.count || b.medianHours - a.medianHours);

  const activityEdges: ActivityEdge[] = [];
  for (const [key, durations] of activityEdgeDurations.entries()) {
    const [u, v] = splitPairKey(key);
    const s = computeStats(durations);
    const meta = activityEdgeMeta.get(key)!;
    activityEdges.push({
      fromActivity: u,
      toActivity: v,
      stageFrom: meta.stageFrom,
      stageTo: meta.stageTo,
      count: durations.length,
      medianHours: s.median,
      p90Hours: s.p90,
      maxHours: s.max,
      isRework: meta.isRework,
      isBottleneck: s.median >= 24,
    });
  }
  activityEdges.sort((a, b) => b.medianHours - a.medianHours || b.count - a.count);

  // ── 5. Per-Project Conformance & Variants ──
  const projectsSummary: ProjectProcessSummary[] = [];
  const cycleDaysList: number[] = [];
  const variantGroups = new Map<string, { stages: string[]; members: ProjectProcessSummary[] }>();

  for (const pid of targetProjectIds) {
    const proj = projectsById.get(pid)!;
    const facts = projectFacts.get(pid)!;
    const evList = eventsByCase.get(pid) || [];
    const seq = projectStageSequences.get(pid) || ["Planning & Setup"];

    const unexpectedJumps = projectUnexpectedJumps.get(pid) || 0;
    const rw = projectReworkCounts.get(pid) || 0;
    const dev = (projectDeviationCounts.get(pid) || 0) + unexpectedJumps;
    const totalSignals = Math.max(1, evList.length + facts.taskCount);
    const penalty = Math.min(100, (rw * 4.5 + dev * 6) / Math.max(1, totalSignals / 4));
    const conformance = roundTo(Math.max(0, 100 - penalty), 1);

    const statusStr = String(proj.status || "planning");
    let cycleDays = 0;
    if (evList.length > 0) {
      const startMs = evList[0].timestampMs;
      const endMs =
        statusStr === "completed" || statusStr === "archived"
          ? evList[evList.length - 1].timestampMs
          : currentMs;
      cycleDays = roundTo(Math.max(0, (endMs - startMs) / (HOUR_MS * DAY_HOURS)), 1);
    }
    if (evList.length >= 2) {
      cycleDaysList.push(cycleDays);
    }

    const projStageMedians: Array<{ stage: string; med: number; max: number }> = [];
    const byStage = stageWaitsByProject.get(pid)!;
    for (const [stg, vals] of byStage.entries()) {
      if (vals.length > 0) {
        projStageMedians.push({
          stage: stg,
          med: median(vals),
          max: Math.max(...vals),
        });
      }
    }
    const topProjStage =
      projStageMedians.length > 0
        ? [...projStageMedians].sort((a, b) => b.med - a.med || b.max - a.max)[0]
        : null;

    const entry: ProjectProcessSummary = {
      projectId: pid,
      title: String(proj.title || "Untitled project"),
      status: statusStr,
      startDate: proj.start_date ? String(proj.start_date) : null,
      targetDate: proj.target_date ? String(proj.target_date) : null,
      completedAt: proj.completed_at ? String(proj.completed_at) : null,
      eventCount: evList.length,
      taskCount: facts.taskCount,
      completedTasks: facts.completedTasks,
      budgetAllocated: facts.budgetAllocated,
      cashSpent: facts.cashSpent,
      cycleDays,
      reworkLoops: rw,
      deviationCount: dev,
      conformanceRate: conformance,
      topBottleneckStage: topProjStage ? topProjStage.stage : null,
      longestWaitHours: topProjStage ? roundTo(topProjStage.max, 1) : 0,
      tracePreview: [...seq],
    };
    projectsSummary.push(entry);

    const seqKey = JSON.stringify(seq);
    const group = variantGroups.get(seqKey);
    if (group) group.members.push(entry);
    else variantGroups.set(seqKey, { stages: [...seq], members: [entry] });
  }

  const totalProjects = Math.max(1, projectsSummary.length);
  const sortedVariantEntries = Array.from(variantGroups.values()).sort((a, b) => {
    if (b.members.length !== a.members.length) return b.members.length - a.members.length;
    const sumA = a.members.reduce((acc, m) => acc + m.eventCount, 0);
    const sumB = b.members.reduce((acc, m) => acc + m.eventCount, 0);
    return sumB - sumA;
  });

  const variants: WorkflowVariant[] = sortedVariantEntries.map((group, idx) => {
    const variantId = `V${idx + 1}`;
    const cycles = group.members.map((m) => m.cycleDays);
    for (const m of group.members) {
      m.variantId = variantId;
    }
    return {
      variantId,
      stages: group.stages,
      projectCount: group.members.length,
      sharePercent: roundTo((100 * group.members.length) / totalProjects, 1),
      avgCycleDays: cycles.length ? roundTo(mean(cycles), 1) : 0,
      medianCycleDays: cycles.length ? roundTo(median(cycles), 1) : 0,
      reworkProjectCount: group.members.filter((m) => m.reworkLoops > 0).length,
      projects: group.members.map((m) => ({
        id: m.projectId,
        title: m.title,
        status: m.status,
        reworkLoops: m.reworkLoops,
        conformanceRate: m.conformanceRate,
      })),
    };
  });

  projectsSummary.sort(
    (a, b) =>
      b.reworkLoops - a.reworkLoops ||
      b.longestWaitHours - a.longestWaitHours ||
      b.eventCount - a.eventCount,
  );

  // ── 6. Measured Improvement Recommendations ──
  const recommendations: ProcessRecommendation[] = [];

  if (longestWaitItem && longestWaitItem.medianWaitHours >= 1) {
    const stg = longestWaitItem.stage as WorkflowStageName;
    const affected = projectsSummary
      .filter(
        (p) =>
          p.topBottleneckStage === stg ||
          (stageWaitsByProject.get(p.projectId)?.get(stg)?.length || 0) > 0,
      )
      .slice(0, 5)
      .map((p) => ({ id: p.projectId, title: p.title }));

    const actionByStage: Record<string, string> = {
      "Work Review & Approval":
        "Set reviewer turnaround SLAs, clear pending review queues, and require complete evidence checklists before routing for approval.",
      "Cash Advance & Liquidation":
        "Audit pending cash approvals, unacknowledged releases, and receipt submission requirements to reduce settlement wait times.",
      "Budget & Funding":
        "Pre-verify partition balances and quarterly alignments before routing task allocation approvals.",
      "Planning & Setup":
        "Finalize project scope, dates, lead appointment, and funding authorization earlier so work can activate cleanly.",
      "Task Execution":
        "Resolve active execution blockers and rebalance stalled tasks across available team members.",
      "Project Closure":
        "Complete final closeout verification and archive sealing promptly after work finishes.",
    };

    recommendations.push({
      id: `rec:bottleneck:${stg}`,
      priority: longestWaitItem.medianWaitHours >= 24 ? "high" : "medium",
      stage: stg,
      title: `Slowest stage: ${stg}`,
      finding:
        `Work typically waited ${humanHours(longestWaitItem.medianWaitHours)} ` +
        `(up to ${humanHours(longestWaitItem.maxWaitHours)}) across ` +
        `${longestWaitItem.transitionSamples} completed step(s)` +
        (longestWaitItem.activeWaitingCount
          ? `, with ${longestWaitItem.activeWaitingCount} still waiting.`
          : "."),
      recommendation:
        actionByStage[stg] || "Inspect delayed items in this stage and clear pending approvals.",
      metricLabel: "Typical wait",
      metricValue: humanHours(longestWaitItem.medianWaitHours),
      affectedProjects: affected,
      affectedTaskIds: [],
      affectedTasks: [],
    });
  }

  const totalRework = projectsSummary.reduce((acc, p) => acc + p.reworkLoops, 0);
  if (totalRework > 0) {
    const taskReworkItems = reworkAndDeviations.filter((r) => r.kind === "task_review_rework");
    const liqReworkItems = reworkAndDeviations.filter((r) => r.kind === "liquidation_rework");

    if (taskReworkItems.length > 0) {
      const topTasks = [...taskReworkItems].sort((a, b) => b.count - a.count).slice(0, 5);
      const returnedTotal = taskReworkItems.reduce((acc, i) => acc + i.count, 0);
      recommendations.push({
        id: "rec:rework:task_reviews",
        priority: taskReworkItems.length >= 2 ? "high" : "medium",
        stage: "Work Review & Approval",
        title: `Reduce repeated review returns (${returnedTotal} returned)`,
        finding: `${taskReworkItems.length} task(s) had to be fixed and resubmitted after review.`,
        recommendation:
          "Use clear deliverable checklists and pre-submission notes so work passes review on the first try.",
        metricLabel: "Sent back",
        metricValue: String(returnedTotal),
        affectedProjects: dedupeProjects(topTasks),
        affectedTaskIds: topTasks.map((i) => i.taskId).filter((id): id is string => Boolean(id)),
        affectedTasks: topTasks
          .filter((i): i is ReworkDeviationItem & { taskId: string } => Boolean(i.taskId))
          .map((i) => ({ id: i.taskId, title: i.taskTitle || "Task" })),
      });
    }

    if (liqReworkItems.length > 0) {
      recommendations.push({
        id: "rec:rework:liquidation",
        priority: "high",
        stage: "Cash Advance & Liquidation",
        title: `Reduce returned liquidations (${liqReworkItems.length} request(s))`,
        finding: `${liqReworkItems.length} cash liquidation submission(s) were sent back for receipt or amount fixes.`,
        recommendation:
          "Check official receipts, dates, and unspent cash return totals before submitting liquidations.",
        metricLabel: "Returned liquidations",
        metricValue: String(liqReworkItems.length),
        affectedProjects: dedupeProjects(liqReworkItems, 5),
        affectedTaskIds: liqReworkItems
          .map((i) => i.taskId)
          .filter((id): id is string => Boolean(id))
          .slice(0, 5),
        affectedTasks: liqReworkItems
          .filter((i): i is ReworkDeviationItem & { taskId: string } => Boolean(i.taskId))
          .slice(0, 5)
          .map((i) => ({ id: i.taskId, title: i.taskTitle || "Task" })),
      });
    }
  }

  const overdueLiqs = reworkAndDeviations.filter((r) => r.kind === "overdue_liquidation");
  if (overdueLiqs.length > 0) {
    recommendations.push({
      id: "rec:deviation:overdue_liquidation",
      priority: "high",
      stage: "Cash Advance & Liquidation",
      title: `Follow up on ${overdueLiqs.length} overdue liquidation(s)`,
      finding: `${overdueLiqs.length} cash advance(s) passed their liquidation due date.`,
      recommendation:
        "Remind cash recipients to submit receipts and finish review so balances stay settled on time.",
      metricLabel: "Overdue",
      metricValue: String(overdueLiqs.length),
      affectedProjects: dedupeProjects(overdueLiqs, 5),
      affectedTaskIds: overdueLiqs
        .map((i) => i.taskId)
        .filter((id): id is string => Boolean(id))
        .slice(0, 5),
      affectedTasks: overdueLiqs
        .filter((i): i is ReworkDeviationItem & { taskId: string } => Boolean(i.taskId))
        .slice(0, 5)
        .map((i) => ({ id: i.taskId, title: i.taskTitle || "Task" })),
    });
  }

  const skippedOrReopened = reworkAndDeviations.filter(
    (r) => r.kind === "skipped_review" || r.kind === "reopened_after_completion",
  );
  if (skippedOrReopened.length > 0) {
    recommendations.push({
      id: "rec:deviation:conformance",
      priority: "medium",
      stage: "Work Review & Approval",
      title: `Check ${skippedOrReopened.length} unusual task update(s)`,
      finding:
        "Some tasks were marked finished without a recorded review submission, or reopened after completion.",
      recommendation:
        "Require review evidence before marking tasks done, and check why finished work needed reopening.",
      metricLabel: "Alerts",
      metricValue: String(skippedOrReopened.length),
      affectedProjects: dedupeProjects(skippedOrReopened, 5),
      affectedTaskIds: skippedOrReopened
        .map((i) => i.taskId)
        .filter((id): id is string => Boolean(id))
        .slice(0, 5),
      affectedTasks: skippedOrReopened
        .filter((i): i is ReworkDeviationItem & { taskId: string } => Boolean(i.taskId))
        .slice(0, 5)
        .map((i) => ({ id: i.taskId, title: i.taskTitle || "Task" })),
    });
  }

  const overallConformance = projectsSummary.length
    ? roundTo(mean(projectsSummary.map((p) => p.conformanceRate)), 1)
    : 100;

  if (recommendations.length === 0 && projectsSummary.length > 0) {
    recommendations.push({
      id: "rec:healthy",
      priority: "low",
      stage: "Project Closure",
      title: "Projects are running smoothly",
      finding: `Checked ${allEventsFlat.length} recorded action(s) across ${projectsSummary.length} project(s) with no major delays or sent-back work.`,
      recommendation:
        "Keep monitoring review turnaround and cash liquidation due dates as tasks finish.",
      metricLabel: "Workflow compliance",
      metricValue: `${overallConformance}%`,
      affectedProjects: [],
      affectedTaskIds: [],
      affectedTasks: [],
    });
  }

  const severityOrder: Record<string, number> = { high: 0, medium: 1, low: 2 };
  reworkAndDeviations.sort((a, b) => {
    const sa = severityOrder[a.severity] ?? 3;
    const sb = severityOrder[b.severity] ?? 3;
    if (sa !== sb) return sa - sb;
    if ((b.count || 0) !== (a.count || 0)) return (b.count || 0) - (a.count || 0);
    return a.title.localeCompare(b.title);
  });

  allEventsFlat.sort((a, b) => b.timestampMs - a.timestampMs);

  let totalCashRequests = 0;
  for (const c of cashTraces.values()) {
    if (targetProjectSet.has(c.projectId)) totalCashRequests += 1;
  }

  return {
    scope: {
      projectId,
      includeCompleted,
      fromMs,
      toMs,
    },
    summary: {
      projectsAnalyzed: projectsSummary.length,
      totalEvents: allEventsFlat.length,
      totalTasks: projectsSummary.reduce((acc, p) => acc + p.taskCount, 0),
      totalCashRequests,
      variantCount: variants.length,
      bottleneckCount: bottleneckStageNames.size,
      reworkLoops: totalRework,
      deviationCount: projectsSummary.reduce((acc, p) => acc + p.deviationCount, 0),
      conformanceRate: overallConformance,
      avgProjectCycleDays: cycleDaysList.length ? roundTo(mean(cycleDaysList), 1) : null,
      longestWaitStage: longestWaitItem
        ? {
            stage: longestWaitItem.stage,
            label: humanHours(longestWaitItem.medianWaitHours),
            medianHours: longestWaitItem.medianWaitHours,
            maxHours: longestWaitItem.maxWaitHours,
            meanHours: longestWaitItem.meanWaitHours,
          }
        : null,
      generatedAt: new Date(currentMs).toISOString(),
    },
    dfg: {
      nodes: dfgNodes,
      edges: dfgEdges,
      activityEdges: activityEdges.slice(0, 25),
    },
    stageBreakdown,
    variants,
    projects: projectsSummary,
    reworkAndDeviations: reworkAndDeviations.slice(0, 100),
    recommendations,
    recentEvents: allEventsFlat.slice(0, 500).map(eventToItem),
  };
}
