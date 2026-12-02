import { supabase } from "../../../../lib/supabase";
import { runProcessMining } from "../engine/engine";
import { parseTimestampMs } from "../engine/eventLog";
import { fetchProcessMiningSources } from "../engine/supabaseReader";
import type {
  ProcessMiningFilters,
  ProcessMiningProgress,
  ProcessMiningProgressStep,
  ProcessMiningReport,
  SavedProcessMiningSnapshot,
} from "../types";

export interface ProcessMiningRuntimeConfig {
  enabled: boolean;
  bottleneckMedianHours: number;
  bottleneckP90Hours: number;
  snapshotRetentionDays: number;
}

const DEFAULT_SNAPSHOT_RETENTION_DAYS = 90;
const MIN_SNAPSHOT_RETENTION_DAYS = 7;
const MAX_SNAPSHOT_RETENTION_DAYS = 3650;
const MS_PER_DAY = 86_400_000;

export const DEFAULT_PROCESS_MINING_RUNTIME_CONFIG: ProcessMiningRuntimeConfig = {
  enabled: true,
  bottleneckMedianHours: 12,
  bottleneckP90Hours: 48,
  snapshotRetentionDays: DEFAULT_SNAPSHOT_RETENTION_DAYS,
};

const PROCESS_MINING_CONFIG_KEYS = [
  "process_mining_enabled",
  "process_mining_bottleneck_median_hours",
  "process_mining_bottleneck_p90_hours",
  "process_mining_snapshot_retention_days",
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseBoundedInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

function parseClampedInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "string" && typeof raw !== "number") return fallback;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  if (!Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

async function fetchLiveSnapshotRetentionDays(): Promise<number> {
  try {
    const { data, error } = await supabase
      .from("system_config")
      .select("value")
      .eq("key", "process_mining_snapshot_retention_days")
      .maybeSingle();
    if (error || !data) return DEFAULT_SNAPSHOT_RETENTION_DAYS;
    return parseClampedInt(
      (data as { value?: unknown }).value,
      MIN_SNAPSHOT_RETENTION_DAYS,
      MAX_SNAPSHOT_RETENTION_DAYS,
      DEFAULT_SNAPSHOT_RETENTION_DAYS,
    );
  } catch {
    return DEFAULT_SNAPSHOT_RETENTION_DAYS;
  }
}

export async function fetchProcessMiningRuntimeConfig(): Promise<ProcessMiningRuntimeConfig> {
  const result: ProcessMiningRuntimeConfig = { ...DEFAULT_PROCESS_MINING_RUNTIME_CONFIG };
  try {
    const { data, error } = await supabase
      .from("system_config")
      .select("key,value")
      .in("key", [...PROCESS_MINING_CONFIG_KEYS]);

    if (error || !Array.isArray(data)) {
      return result;
    }

    for (const row of data) {
      if (!row || typeof row.key !== "string") continue;
      if (row.key === "process_mining_enabled") {
        const normalized = typeof row.value === "string" ? row.value.trim().toLowerCase() : "";
        if (normalized === "false") result.enabled = false;
        else if (normalized === "true") result.enabled = true;
      } else if (row.key === "process_mining_bottleneck_median_hours") {
        result.bottleneckMedianHours = parseBoundedInt(row.value, 1, 720, 12);
      } else if (row.key === "process_mining_bottleneck_p90_hours") {
        result.bottleneckP90Hours = parseBoundedInt(row.value, 4, 2160, 48);
      } else if (row.key === "process_mining_snapshot_retention_days") {
        result.snapshotRetentionDays = parseClampedInt(
          row.value,
          MIN_SNAPSHOT_RETENTION_DAYS,
          MAX_SNAPSHOT_RETENTION_DAYS,
          DEFAULT_SNAPSHOT_RETENTION_DAYS,
        );
      }
    }

    if (result.bottleneckP90Hours < result.bottleneckMedianHours) {
      result.bottleneckP90Hours = Math.min(2160, Math.max(4, result.bottleneckMedianHours));
    }
    return result;
  } catch {
    return result;
  }
}

export interface ProcessMiningRunEntry {
  orgId?: string | null;
  orgName?: string | null;
  actorId: string;
  actorName?: string | null;
  actorRole?: string | null;
  filters: ProcessMiningFilters;
  projectTitle?: string | null;
  report?: ProcessMiningReport | null;
  projectsAnalyzed?: number;
  totalEvents?: number;
  totalTasks?: number;
  bottleneckCount?: number;
  reworkLoops?: number;
  conformanceRate?: number | null;
  durationMs?: number | null;
  status: "completed" | "failed";
  errorMessage?: string | null;
}

export async function recordProcessMiningRun(entry: ProcessMiningRunEntry): Promise<void> {
  try {
    const actorId = (entry.actorId || "").trim();
    if (!UUID_RE.test(actorId)) return;

    let resolvedOrgId = entry.orgId && UUID_RE.test(entry.orgId.trim()) ? entry.orgId.trim() : null;
    let resolvedOrgName = (entry.orgName || "").trim() || null;
    let resolvedActorName = (entry.actorName || "").trim();
    let resolvedActorRole = (entry.actorRole || "").trim();

    if (!resolvedActorName || !resolvedActorRole || !resolvedOrgId) {
      const { data: profile } = await supabase
        .from("profiles")
        .select("full_name, role, org_id")
        .eq("id", actorId)
        .maybeSingle();

      if (profile) {
        if (!resolvedActorName && typeof profile.full_name === "string") {
          resolvedActorName = profile.full_name.trim();
        }
        if (!resolvedActorRole && typeof profile.role === "string") {
          resolvedActorRole = profile.role.trim();
        }
        if (!resolvedOrgId && typeof profile.org_id === "string" && UUID_RE.test(profile.org_id)) {
          resolvedOrgId = profile.org_id;
        }
      }
    }

    if (resolvedOrgId && !resolvedOrgName) {
      const { data: org } = await supabase
        .from("organizations")
        .select("name")
        .eq("id", resolvedOrgId)
        .maybeSingle();
      if (org && typeof org.name === "string" && org.name.trim()) {
        resolvedOrgName = org.name.trim();
      }
    }

    const summary = entry.report?.summary;
    const rawProjectId = (entry.filters.projectId || "").trim();
    const projectId = UUID_RE.test(rawProjectId) ? rawProjectId : null;
    const resolvedProjectTitle =
      (entry.projectTitle || "").trim() ||
      (projectId
        ? entry.report?.projects.find((p) => p.projectId === projectId)?.title?.trim() || null
        : null);

    const rawConformance =
      entry.conformanceRate !== undefined
        ? entry.conformanceRate
        : summary
          ? summary.conformanceRate
          : null;
    const conformanceRate =
      typeof rawConformance === "number" && Number.isFinite(rawConformance)
        ? Math.min(100, Math.max(0, Math.round(rawConformance * 100) / 100))
        : null;

    const durationMs =
      typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
        ? Math.max(0, Math.round(entry.durationMs))
        : null;

    const toNonNegativeInt = (v: number | undefined | null): number =>
      typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0;

    const fromDate = DATE_RE.test((entry.filters.fromDate || "").trim())
      ? entry.filters.fromDate.trim()
      : null;
    const toDate = DATE_RE.test((entry.filters.toDate || "").trim())
      ? entry.filters.toDate.trim()
      : null;

    await supabase.from("process_mining_runs").insert({
      org_id: resolvedOrgId,
      org_name: resolvedOrgName,
      actor_id: actorId,
      actor_name: resolvedActorName,
      actor_role: resolvedActorRole,
      scope_key: buildProcessMiningScopeKey(entry.filters),
      project_id: projectId,
      project_title: resolvedProjectTitle,
      include_completed: Boolean(entry.filters.includeCompleted),
      from_date: fromDate,
      to_date: toDate,
      projects_analyzed: toNonNegativeInt(entry.projectsAnalyzed ?? summary?.projectsAnalyzed),
      total_events: toNonNegativeInt(entry.totalEvents ?? summary?.totalEvents),
      total_tasks: toNonNegativeInt(entry.totalTasks ?? summary?.totalTasks),
      bottleneck_count: toNonNegativeInt(entry.bottleneckCount ?? summary?.bottleneckCount),
      rework_loops: toNonNegativeInt(entry.reworkLoops ?? summary?.reworkLoops),
      conformance_rate: conformanceRate,
      duration_ms: durationMs,
      status: entry.status,
      error_message:
        entry.status === "failed" && entry.errorMessage
          ? entry.errorMessage.trim().slice(0, 500)
          : null,
    });
  } catch {
    // Telemetry logging must never block or break Deep Process Analysis.
  }
}

export function buildProcessMiningScopeKey(filters: ProcessMiningFilters): string {
  return [
    `project=${filters.projectId || "all"}`,
    `completed=${filters.includeCompleted ? "1" : "0"}`,
    `from=${filters.fromDate || ""}`,
    `to=${filters.toDate || ""}`,
  ].join("|");
}

function yieldToUi(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, 0);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function fetchSavedProcessMiningSnapshot(
  orgId: string,
  filters: ProcessMiningFilters,
): Promise<SavedProcessMiningSnapshot | null> {
  if (!orgId) return null;
  try {
    const [snapshotRes, retentionDays] = await Promise.all([
      supabase
        .from("process_mining_snapshots")
        .select("report, saved_at, generated_at, saved_by_name")
        .eq("org_id", orgId)
        .eq("scope_key", buildProcessMiningScopeKey(filters))
        .is("archived_at", null)
        .maybeSingle(),
      fetchLiveSnapshotRetentionDays(),
    ]);

    const { data, error } = snapshotRes;
    if (error || !data || !data.report || typeof data.report !== "object") {
      return null;
    }

    const savedAt = String(data.saved_at || data.generated_at || "");
    const snapshotTimestampMs =
      parseTimestampMs(data.saved_at) ?? parseTimestampMs(data.generated_at);
    if (
      snapshotTimestampMs !== null &&
      Date.now() - snapshotTimestampMs > retentionDays * MS_PER_DAY
    ) {
      return null;
    }

    return {
      report: data.report as ProcessMiningReport,
      savedAt,
      savedByName:
        typeof data.saved_by_name === "string" && data.saved_by_name.trim()
          ? data.saved_by_name.trim()
          : null,
    };
  } catch {
    return null;
  }
}

export async function saveProcessMiningSnapshot(params: {
  orgId: string;
  userId?: string;
  userName?: string;
  filters: ProcessMiningFilters;
  report: ProcessMiningReport;
}): Promise<SavedProcessMiningSnapshot | null> {
  if (!params.orgId) return null;
  const nowIso = new Date().toISOString();
  const actorName = (params.userName || "").trim();
  try {
    const { data, error } = await supabase
      .from("process_mining_snapshots")
      .upsert(
        {
          org_id: params.orgId,
          scope_key: buildProcessMiningScopeKey(params.filters),
          project_id: params.filters.projectId || null,
          include_completed: params.filters.includeCompleted,
          from_date: params.filters.fromDate || null,
          to_date: params.filters.toDate || null,
          report: params.report,
          summary: params.report.summary,
          generated_at: params.report.summary.generatedAt || nowIso,
          saved_at: nowIso,
          saved_by: params.userId || null,
          saved_by_name: actorName,
          archived_at: null,
        },
        { onConflict: "org_id,scope_key" },
      )
      .select("saved_at, saved_by_name")
      .maybeSingle();

    if (error) {
      return null;
    }
    return {
      report: params.report,
      savedAt: String(data?.saved_at || nowIso),
      savedByName:
        (typeof data?.saved_by_name === "string" && data.saved_by_name.trim()) ||
        actorName ||
        null,
    };
  } catch {
    return null;
  }
}

export async function runProcessMiningAnalysis(
  filters: ProcessMiningFilters,
  options: {
    requestId?: string;
    signal?: AbortSignal;
    onProgress?: (progress: ProcessMiningProgress) => void;
  } = {},
): Promise<ProcessMiningReport> {
  const fromMs = filters.fromDate ? parseTimestampMs(filters.fromDate) : null;
  let toMs = filters.toDate ? parseTimestampMs(filters.toDate) : null;
  if (filters.toDate && filters.toDate.trim().length === 10 && toMs !== null) {
    // Include the entire end calendar day
    toMs += 86_399_999;
  }
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw new Error("The end date must be on or after the start date.");
  }

  const runtimeConfig = await fetchProcessMiningRuntimeConfig();
  if (options.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  if (!runtimeConfig.enabled) {
    throw new Error(
      "Live Process Mining is paused by an administrator for maintenance. Saved reports remain viewable.",
    );
  }

  const history: ProcessMiningProgressStep[] = [];
  const emitProgress = (
    stage: string,
    message: string,
    current: number | null,
    total: number | null,
  ) => {
    const last = history[history.length - 1];
    if (!last || last.stage !== stage || last.message !== message) {
      history.push({ stage, message });
    }
    options.onProgress?.({
      stage,
      message,
      current,
      total,
      updated_at: Date.now() / 1000,
      history: [...history],
    });
  };

  const raw = await fetchProcessMiningSources({
    projectId: filters.projectId || null,
    includeCompleted: filters.includeCompleted,
    signal: options.signal,
    onProgress: emitProgress,
  });

  await yieldToUi(options.signal);

  return runProcessMining(raw, {
    projectId: filters.projectId || null,
    includeCompleted: filters.includeCompleted,
    fromMs,
    toMs,
    bottleneckMedianHours: runtimeConfig.bottleneckMedianHours,
    bottleneckP90Hours: runtimeConfig.bottleneckP90Hours,
    onProgress: emitProgress,
  });
}
