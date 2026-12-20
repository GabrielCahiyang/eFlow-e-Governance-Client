import { supabase } from "../../../../lib/supabase";
import { boundedReads } from "../../../shared/boundedReads";

export type RawRow = Record<string, unknown>;

export interface RawProcessMiningSources {
  projects: RawRow[];
  tasks: RawRow[];
  task_status_history: RawRow[];
  task_submissions: RawRow[];
  subtask_submissions: RawRow[];
  task_progress: RawRow[];
  subtask_progress: RawRow[];
  allocations: RawRow[];
  petty_cash_requests: RawRow[];
  petty_cash_releases: RawRow[];
  petty_cash_liquidations: RawRow[];
  liquidation_independent_reviews: RawRow[];
  project_field_history: RawRow[];
  project_seals: RawRow[];
  proposal_revisions: RawRow[];
  proposal_change_requests: RawRow[];
  audit_events: RawRow[];
  profiles: RawRow[];
}

export type ProgressReporter = (
  stage: string,
  message: string,
  current: number | null,
  total: number | null,
) => void;

const CHUNK_SIZE = 40;
const PAGE_SIZE = 500;
const MAX_PAGES_PER_QUERY = 20;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
}

export function isMissingSchemaError(error: {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  status?: number;
} | null | undefined): boolean {
  if (!error) return false;
  if (error.status === 404) return true;
  const combined = `${error.code || ""} ${error.message || ""} ${error.details || ""}`.toLowerCase();
  return (
    combined.includes("does not exist") ||
    combined.includes("pgrst204") ||
    combined.includes("pgrst205") ||
    combined.includes("could not find")
  );
}

export function descendantOrgIds(orgs: readonly RawRow[], rootOrgId: string): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  const pathsById = new Map<string, string>();
  let rootPath: string | null = null;

  for (const row of orgs) {
    const oid = row.id;
    if (!oid) continue;
    const oidStr = String(oid);
    const parent = row.parent_id;
    if (parent) {
      const parentStr = String(parent);
      const list = childrenByParent.get(parentStr);
      if (list) list.push(oidStr);
      else childrenByParent.set(parentStr, [oidStr]);
    }
    const rawPath = row.path;
    if (typeof rawPath === "string" && rawPath.trim()) {
      const pathStr = rawPath.trim();
      pathsById.set(oidStr, pathStr);
      if (oidStr === rootOrgId) {
        rootPath = pathStr;
      }
    }
  }

  const scoped = new Set<string>([rootOrgId]);
  if (rootPath) {
    const prefix = `${rootPath}.`;
    for (const [oidStr, pathStr] of pathsById.entries()) {
      if (pathStr === rootPath || pathStr.startsWith(prefix)) {
        scoped.add(oidStr);
      }
    }
  }

  const queue = Array.from(scoped);
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current) || [];
    for (const child of children) {
      if (!scoped.has(child)) {
        scoped.add(child);
        queue.push(child);
      }
    }
  }

  return scoped;
}

function emptySources(): RawProcessMiningSources {
  return {
    projects: [],
    tasks: [],
    task_status_history: [],
    task_submissions: [],
    subtask_submissions: [],
    task_progress: [],
    subtask_progress: [],
    allocations: [],
    petty_cash_requests: [],
    petty_cash_releases: [],
    petty_cash_liquidations: [],
    liquidation_independent_reviews: [],
    project_field_history: [],
    project_seals: [],
    proposal_revisions: [],
    proposal_change_requests: [],
    audit_events: [],
    profiles: [],
  };
}

interface QueryOptions {
  orderColumn?: string;
  ascending?: boolean;
  optional?: boolean;
  signal?: AbortSignal;
  eqFilter?: { column: string; value: string };
  isNullColumn?: string;
  inFilter?: { column: string; values: string[] };
}

async function readAllRows(
  table: string,
  select: string,
  options: QueryOptions = {},
): Promise<RawRow[]> {
  const {
    orderColumn = "id",
    ascending = true,
    optional = false,
    signal,
    eqFilter,
    isNullColumn,
    inFilter,
  } = options;
  const rows: RawRow[] = [];

  for (let page = 0; page < MAX_PAGES_PER_QUERY; page += 1) {
    throwIfAborted(signal);
    const offset = page * PAGE_SIZE;
    let query = supabase
      .from(table)
      .select(select)
      .order(orderColumn, { ascending })
      .range(offset, offset + PAGE_SIZE - 1);

    if (eqFilter) {
      query = query.eq(eqFilter.column, eqFilter.value);
    }
    if (isNullColumn) {
      query = query.is(isNullColumn, null);
    }
    if (inFilter) {
      query = query.in(inFilter.column, inFilter.values);
    }

    const { data, error, status } = await query;
    throwIfAborted(signal);

    if (error) {
      if (status === 401 || status === 403) {
        throw new Error("Your eFlow access could not be verified. Sign in again.");
      }
      if (optional && isMissingSchemaError({ ...error, status })) {
        return [];
      }
      throw new Error(`Could not load workflow records (${status || error.code || "error"}).`);
    }

    if (!Array.isArray(data)) throw new Error("Could not verify workflow record coverage.");
    const batch = data as unknown as RawRow[];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) {
      return rows;
    }
  }

  throw new Error("Too many workflow records to verify complete coverage. Narrow the report scope.");
}

async function readRowsIn(
  table: string,
  select: string,
  column: string,
  ids: readonly string[],
  options: Omit<QueryOptions, "inFilter"> = {},
): Promise<RawRow[]> {
  const cleanIds = Array.from(new Set(ids.map((id) => String(id || "").trim()).filter(Boolean)));
  if (!cleanIds.length) return [];

  const rows: RawRow[] = [];
  for (let offset = 0; offset < cleanIds.length; offset += CHUNK_SIZE) {
    throwIfAborted(options.signal);
    const chunk = cleanIds.slice(offset, offset + CHUNK_SIZE);
    const chunkRows = await readAllRows(table, select, {
      ...options,
      inFilter: { column, values: chunk },
    });
    rows.push(...chunkRows);
  }
  return rows;
}

export async function fetchProcessMiningSources(options: {
  projectId?: string | null;
  includeCompleted?: boolean;
  signal?: AbortSignal;
  onProgress?: ProgressReporter;
}): Promise<RawProcessMiningSources> {
  const { projectId = null, includeCompleted = true, signal, onProgress } = options;
  const report: ProgressReporter = (stage, message, current, total) => {
    onProgress?.(stage, message, current, total);
  };

  throwIfAborted(signal);
  report("loading_scope", "Verifying Office scope and loading permitted projects…", null, null);

  const { data: userData, error: userError } = await supabase.auth.getUser();
  throwIfAborted(signal);
  const authUser = userData?.user;
  if (userError || !authUser?.id) {
    throw new Error("A current eFlow session is required.");
  }

  const { data: profileData, error: profileError } = await supabase
    .from("profiles")
    .select("id,role,org_id,is_active,full_name")
    .eq("id", authUser.id)
    .maybeSingle();
  throwIfAborted(signal);

  if (profileError || !profileData) {
    throw new Error("Your eFlow access could not be verified. Sign in again.");
  }
  if (profileData.is_active !== true) {
    throw new Error("An active eFlow account is required.");
  }
  const role = String(profileData.role || "").toLowerCase();
  if (role === "admin" || !profileData.org_id) {
    throw new Error("Deep Process Analysis is available only to active operational office accounts.");
  }

  const orgs = await readAllRows("organizations", "*", {
    orderColumn: "id",
    ascending: true,
    signal,
  });
  const scopedOrgs = descendantOrgIds(orgs, String(profileData.org_id));

  let projects: RawRow[];
  if (projectId) {
    const trimmedPid = projectId.trim();
    if (!UUID_PATTERN.test(trimmedPid)) {
      throw new Error("Invalid project identifier.");
    }
    projects = await readAllRows("projects", "*", {
      orderColumn: "id",
      ascending: true,
      eqFilter: { column: "id", value: trimmedPid },
      signal,
    });
    if (!projects.length) {
      throw new Error("This project is unavailable to your account.");
    }
  } else {
    const allVisibleProjects = await readAllRows("projects", "*", {
      orderColumn: "updated_at",
      ascending: false,
      signal,
    });
    projects = allVisibleProjects.filter((p) => {
      const orgOk = !p.org_id || scopedOrgs.has(String(p.org_id));
      const statusOk =
        includeCompleted || !["completed", "archived"].includes(String(p.status || ""));
      return orgOk && statusOk;
    });
  }

  const projectIds = projects.map((p) => String(p.id || "")).filter(Boolean);
  if (!projectIds.length) {
    return emptySources();
  }

  report(
    "extracting_logs",
    `Loading tasks, revisions, and closure records for ${projectIds.length} project(s)…`,
    1,
    4,
  );

  const draftIds = Array.from(
    new Set(
      projects
        .map((p) => (p.source_collaboration_draft_id ? String(p.source_collaboration_draft_id) : ""))
        .filter(Boolean),
    ),
  );

  const [tasks, fieldHistory, projectSeals, proposalRevs, proposalCrs] = await boundedReads<RawRow[]>([
    () => readRowsIn("tasks", "*", "linked_project_id", projectIds, {
      isNullColumn: "deleted_at",
      orderColumn: "id",
      ascending: true,
      signal,
    }),
    () => readRowsIn("project_field_history", "*", "project_id", projectIds, {
      orderColumn: "id",
      ascending: true,
      optional: true,
      signal,
    }),
    () => readRowsIn("project_seal_certificates", "*", "project_id", projectIds, {
      orderColumn: "id",
      ascending: true,
      optional: true,
      signal,
    }),
    () => draftIds.length
      ? readRowsIn("proposal_collaboration_revisions", "*", "draft_id", draftIds, {
          orderColumn: "id",
          ascending: true,
          optional: true,
          signal,
        })
      : Promise.resolve([]),
    () => draftIds.length
      ? readRowsIn("proposal_collaboration_change_requests", "*", "draft_id", draftIds, {
          orderColumn: "id",
          ascending: true,
          optional: true,
          signal,
        })
      : Promise.resolve([]),
  ]);

  const taskIds = tasks.map((t) => String(t.id || "")).filter(Boolean);
  report(
    "extracting_logs",
    `Collecting status histories, review submissions, and budget requests across ${taskIds.length} task(s)…`,
    2,
    4,
  );

  const [
    statusHistory,
    taskSubmissions,
    subtaskSubmissions,
    taskProgress,
    subtaskProgress,
    allocations,
    pettyCashRequests,
    auditEvents,
  ] = await boundedReads<RawRow[]>([
    () => readRowsIn("task_status_history", "*", "task_id", taskIds, {
      orderColumn: "id",
      ascending: true,
      signal,
    }),
    () => readRowsIn("task_submissions", "*", "task_id", taskIds, {
      orderColumn: "id",
      ascending: true,
      signal,
    }),
    () => readRowsIn("subtask_submissions", "*", "task_id", taskIds, {
      orderColumn: "id",
      ascending: true,
      signal,
    }),
    () => readRowsIn("task_progress_updates", "*", "task_id", taskIds, {
      orderColumn: "id",
      ascending: true,
      signal,
    }),
    () => readRowsIn("subtask_progress_updates", "*", "task_id", taskIds, {
      orderColumn: "id",
      ascending: true,
      signal,
    }),
    () => readRowsIn("work_budget_allocations", "*", "task_id", taskIds, {
      orderColumn: "id",
      ascending: true,
      optional: true,
      signal,
    }),
    () => readRowsIn("petty_cash_requests", "*", "task_id", taskIds, {
      orderColumn: "id",
      ascending: true,
      optional: true,
      signal,
    }),
    () => readRowsIn("audit_events", "*", "entity_id", [...projectIds, ...taskIds], {
      orderColumn: "id",
      ascending: true,
      optional: true,
      signal,
    }),
  ]);

  const requestIds = pettyCashRequests.map((r) => String(r.id || "")).filter(Boolean);
  report(
    "extracting_logs",
    `Collecting cash releases, liquidations, and actor names for ${requestIds.length} cash request(s)…`,
    3,
    4,
  );

  const [releases, liquidations] = await Promise.all([
    readRowsIn("petty_cash_releases", "*", "request_id", requestIds, {
      orderColumn: "id",
      ascending: true,
      optional: true,
      signal,
    }),
    readRowsIn("petty_cash_liquidations", "*", "request_id", requestIds, {
      orderColumn: "id",
      ascending: true,
      optional: true,
      signal,
    }),
  ]);

  const liquidationIds = liquidations.map((l) => String(l.id || "")).filter(Boolean);
  const independentReviews = liquidationIds.length
    ? await readRowsIn(
        "liquidation_independent_reviews",
        "*",
        "liquidation_id",
        liquidationIds,
        {
          orderColumn: "id",
          ascending: true,
          optional: true,
          signal,
        },
      )
    : [];

  const actorIds = new Set<string>();
  for (const row of projects) {
    for (const k of ["created_by", "published_by", "project_lead_id"]) {
      if (row[k]) actorIds.add(String(row[k]));
    }
  }
  for (const row of allocations) {
    for (const k of ["requested_by", "decided_by"]) {
      if (row[k]) actorIds.add(String(row[k]));
    }
  }
  for (const row of pettyCashRequests) {
    if (row.requester_id) actorIds.add(String(row.requester_id));
  }
  for (const row of liquidations) {
    for (const k of ["submitted_by", "decided_by"]) {
      if (row[k]) actorIds.add(String(row[k]));
    }
  }
  for (const row of independentReviews) {
    if (row.reviewer_id) actorIds.add(String(row.reviewer_id));
  }
  for (const row of statusHistory) {
    if (row.actor_id && !row.actor_name) {
      actorIds.add(String(row.actor_id));
    }
  }

  const profiles = actorIds.size
    ? await readRowsIn("profiles", "id,full_name", "id", Array.from(actorIds), {
        orderColumn: "id",
        ascending: true,
        optional: true,
        signal,
      })
    : [];

  report(
    "extracting_logs",
    `Collected records across ${projects.length} project(s), ${tasks.length} task(s), and ${pettyCashRequests.length} cash request(s).`,
    4,
    4,
  );

  return {
    projects,
    tasks,
    task_status_history: statusHistory,
    task_submissions: taskSubmissions,
    subtask_submissions: subtaskSubmissions,
    task_progress: taskProgress,
    subtask_progress: subtaskProgress,
    allocations,
    petty_cash_requests: pettyCashRequests,
    petty_cash_releases: releases,
    petty_cash_liquidations: liquidations,
    liquidation_independent_reviews: independentReviews,
    project_field_history: fieldHistory,
    project_seals: projectSeals,
    proposal_revisions: proposalRevs,
    proposal_change_requests: proposalCrs,
    audit_events: auditEvents,
    profiles,
  };
}
