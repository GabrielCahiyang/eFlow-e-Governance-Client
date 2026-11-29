import { supabase } from "../../../../lib/supabase";
import { recordAudit } from "../../../services/auditService";
import type {
  AdminSealOverview,
  ProcessMiningMaintenanceConfig,
  ProcessMiningMaintenanceData,
  ProcessMiningMaintenanceSummary,
  ProcessMiningRunRow,
} from "./types";

export const DEFAULT_PM_MAINTENANCE_CONFIG: ProcessMiningMaintenanceConfig = {
  enabled: true,
  bottleneckMedianHours: 12,
  bottleneckP90Hours: 48,
  snapshotRetentionDays: 30,
};

const PM_CONFIG_KEYS = [
  "process_mining_enabled",
  "process_mining_bottleneck_median_hours",
  "process_mining_bottleneck_p90_hours",
  "process_mining_snapshot_retention_days",
] as const;

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

function getEdgeFunctionEnv(): { baseUrl: string; anonKey: string } {
  const baseUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined)
    ?.trim()
    .replace(/\/+$/, "");
  const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim();
  if (!baseUrl || !anonKey) {
    throw new Error("Supabase environment variables are not configured.");
  }
  return { baseUrl, anonKey };
}

async function getValidAccessToken(): Promise<string> {
  let {
    data: { session },
  } = await supabase.auth.getSession();

  if (session?.expires_at && session.expires_at * 1000 < Date.now() + 60_000) {
    const refreshed = await supabase.auth.refreshSession();
    if (refreshed.data.session) {
      session = refreshed.data.session;
    }
  }

  if (!session?.access_token) {
    throw new Error("Sign in again to access blockchain telemetry.");
  }
  return session.access_token;
}

async function callProjectSealsEdge<T>(path: string, method: "GET" | "POST"): Promise<T> {
  const { baseUrl, anonKey } = getEdgeFunctionEnv();
  const accessToken = await getValidAccessToken();
  const url = `${baseUrl}/functions/v1/project-seals/${path.replace(/^\/+/, "")}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(25_000),
    });
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === "AbortError") {
      throw new Error("Blockchain telemetry request timed out. Try refreshing.");
    }
    throw new Error("Unable to reach the blockchain sealing service.");
  }

  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const detail =
      typeof body.detail === "string"
        ? body.detail
        : typeof body.error === "string"
          ? body.error
          : typeof body.message === "string"
            ? body.message
            : "";
    throw new Error(detail || `Blockchain service returned HTTP ${response.status}.`);
  }
  return body as T;
}

export function fetchAdminSealOverview(): Promise<AdminSealOverview> {
  return callProjectSealsEdge<AdminSealOverview>("admin/overview", "GET");
}

export function triggerAdminSealStep(): Promise<Record<string, unknown>> {
  return callProjectSealsEdge<Record<string, unknown>>("step", "POST");
}

function parseBoundedInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function toFiniteNumber(raw: unknown, fallback = 0): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function toNullableNumber(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function validateProcessMiningMaintenanceConfig(
  cfg: ProcessMiningMaintenanceConfig,
): string | null {
  if (
    !Number.isInteger(cfg.bottleneckMedianHours) ||
    cfg.bottleneckMedianHours < 1 ||
    cfg.bottleneckMedianHours > 720
  ) {
    return "Bottleneck Median must be a whole number between 1 and 720 hours.";
  }
  if (
    !Number.isInteger(cfg.bottleneckP90Hours) ||
    cfg.bottleneckP90Hours < 4 ||
    cfg.bottleneckP90Hours > 2160
  ) {
    return "Bottleneck P90/Max must be a whole number between 4 and 2160 hours.";
  }
  if (cfg.bottleneckP90Hours < cfg.bottleneckMedianHours) {
    return `Bottleneck P90/Max (${cfg.bottleneckP90Hours}h) must be >= Bottleneck Median (${cfg.bottleneckMedianHours}h).`;
  }
  if (
    !Number.isInteger(cfg.snapshotRetentionDays) ||
    cfg.snapshotRetentionDays < 7 ||
    cfg.snapshotRetentionDays > 365
  ) {
    return "Snapshot Retention must be a whole number between 7 and 365 days.";
  }
  return null;
}

export async function fetchProcessMiningMaintenanceData(): Promise<ProcessMiningMaintenanceData> {
  const [configRes, summaryRes, runsRes] = await Promise.all([
    supabase
      .from("system_config")
      .select("key,value")
      .in("key", [...PM_CONFIG_KEYS]),
    supabase.rpc("admin_process_mining_maintenance_summary"),
    supabase
      .from("process_mining_runs")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(200),
  ]);

  if (configRes.error) {
    throw new Error(configRes.error.message || "Could not load process mining configuration.");
  }
  if (summaryRes.error) {
    throw new Error(
      summaryRes.error.code === "PGRST202"
        ? "Process mining maintenance summary RPC is not installed yet."
        : summaryRes.error.message || "Could not load process mining maintenance summary.",
    );
  }
  if (runsRes.error) {
    throw new Error(runsRes.error.message || "Could not load process mining run logs.");
  }

  const config: ProcessMiningMaintenanceConfig = { ...DEFAULT_PM_MAINTENANCE_CONFIG };
  for (const row of configRes.data ?? []) {
    if (!row || typeof row.key !== "string") continue;
    if (row.key === "process_mining_enabled") {
      const normalized = typeof row.value === "string" ? row.value.trim().toLowerCase() : "";
      if (normalized === "false") config.enabled = false;
      else if (normalized === "true") config.enabled = true;
    } else if (row.key === "process_mining_bottleneck_median_hours") {
      config.bottleneckMedianHours = parseBoundedInt(row.value, 1, 720, 12);
    } else if (row.key === "process_mining_bottleneck_p90_hours") {
      config.bottleneckP90Hours = parseBoundedInt(row.value, 4, 2160, 48);
    } else if (row.key === "process_mining_snapshot_retention_days") {
      config.snapshotRetentionDays = parseBoundedInt(row.value, 7, 365, 30);
    }
  }
  if (config.bottleneckP90Hours < config.bottleneckMedianHours) {
    config.bottleneckP90Hours = Math.min(2160, Math.max(4, config.bottleneckMedianHours));
  }

  const rawSummary = (summaryRes.data ?? {}) as Record<string, unknown>;
  const summary: ProcessMiningMaintenanceSummary = {
    snapshot_count: toFiniteNumber(rawSummary.snapshot_count, 0),
    stale_snapshot_count: toFiniteNumber(rawSummary.stale_snapshot_count, 0),
    oldest_snapshot_at:
      typeof rawSummary.oldest_snapshot_at === "string" ? rawSummary.oldest_snapshot_at : null,
    newest_snapshot_at:
      typeof rawSummary.newest_snapshot_at === "string" ? rawSummary.newest_snapshot_at : null,
    run_count: toFiniteNumber(rawSummary.run_count, 0),
    retention_days: toFiniteNumber(rawSummary.retention_days, config.snapshotRetentionDays),
  };

  const runs: ProcessMiningRunRow[] = ((runsRes.data ?? []) as Record<string, unknown>[]).map(
    (row) => ({
      id: String(row.id || ""),
      org_id: typeof row.org_id === "string" ? row.org_id : null,
      org_name: typeof row.org_name === "string" ? row.org_name : null,
      actor_id: String(row.actor_id || ""),
      actor_name: typeof row.actor_name === "string" ? row.actor_name : "",
      actor_role: typeof row.actor_role === "string" ? row.actor_role : "",
      scope_key: typeof row.scope_key === "string" ? row.scope_key : "",
      project_id: typeof row.project_id === "string" ? row.project_id : null,
      project_title: typeof row.project_title === "string" ? row.project_title : null,
      include_completed: row.include_completed !== false,
      from_date: typeof row.from_date === "string" ? row.from_date : null,
      to_date: typeof row.to_date === "string" ? row.to_date : null,
      projects_analyzed: toFiniteNumber(row.projects_analyzed, 0),
      total_events: toFiniteNumber(row.total_events, 0),
      total_tasks: toFiniteNumber(row.total_tasks, 0),
      bottleneck_count: toFiniteNumber(row.bottleneck_count, 0),
      rework_loops: toFiniteNumber(row.rework_loops, 0),
      conformance_rate: toNullableNumber(row.conformance_rate),
      duration_ms: toNullableNumber(row.duration_ms),
      status: row.status === "failed" ? "failed" : "completed",
      error_message: typeof row.error_message === "string" ? row.error_message : null,
      created_at: typeof row.created_at === "string" ? row.created_at : "",
    }),
  );

  return { config, summary, runs };
}

export async function saveProcessMiningMaintenanceConfig(
  cfg: ProcessMiningMaintenanceConfig,
): Promise<ProcessMiningMaintenanceConfig> {
  const normalized: ProcessMiningMaintenanceConfig = {
    enabled: Boolean(cfg.enabled),
    bottleneckMedianHours: Number(cfg.bottleneckMedianHours),
    bottleneckP90Hours: Number(cfg.bottleneckP90Hours),
    snapshotRetentionDays: Number(cfg.snapshotRetentionDays),
  };

  const validationError = validateProcessMiningMaintenanceConfig(normalized);
  if (validationError) {
    throw new Error(validationError);
  }

  const nowIso = new Date().toISOString();
  const rows = [
    {
      key: "process_mining_enabled",
      value: normalized.enabled ? "true" : "false",
      updated_at: nowIso,
    },
    {
      key: "process_mining_bottleneck_median_hours",
      value: String(normalized.bottleneckMedianHours),
      updated_at: nowIso,
    },
    {
      key: "process_mining_bottleneck_p90_hours",
      value: String(normalized.bottleneckP90Hours),
      updated_at: nowIso,
    },
    {
      key: "process_mining_snapshot_retention_days",
      value: String(normalized.snapshotRetentionDays),
      updated_at: nowIso,
    },
  ];

  const { error } = await supabase.from("system_config").upsert(rows, { onConflict: "key" });
  if (error) {
    throw new Error(error.message || "Could not save process mining configuration.");
  }

  await recordAudit({
    entityType: "system_config",
    entityId: "process_mining_config",
    action: "process_mining.config_updated",
    afterData: normalized,
  });

  return normalized;
}

export async function clearProcessMiningSnapshots(
  olderThanDays: number | null,
): Promise<{ deletedCount: number }> {
  if (
    olderThanDays !== null &&
    (!Number.isInteger(olderThanDays) || olderThanDays < 1 || olderThanDays > 3650)
  ) {
    throw new Error("Snapshot age filter must be a whole number between 1 and 3650 days.");
  }

  let query = supabase.from("process_mining_snapshots").delete({ count: "exact" });
  if (olderThanDays !== null) {
    const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
    query = query.lt("saved_at", cutoff);
  } else {
    query = query.neq("id", ZERO_UUID);
  }

  const { count, error } = await query;
  if (error) {
    throw new Error(error.message || "Could not clear process mining snapshots.");
  }

  const deletedCount = count ?? 0;

  await recordAudit({
    entityType: "system_config",
    entityId: "process_mining_snapshots",
    action: "process_mining.snapshots_cleared",
    afterData: {
      deleted_count: deletedCount,
      older_than_days: olderThanDays,
    },
  });

  return { deletedCount };
}

export async function pruneProcessMiningRuns(
  olderThanDays = 90,
): Promise<{ deletedCount: number }> {
  if (!Number.isInteger(olderThanDays) || olderThanDays < 7 || olderThanDays > 3650) {
    throw new Error("Prune threshold must be a whole number between 7 and 3650 days.");
  }

  const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
  const { count, error } = await supabase
    .from("process_mining_runs")
    .delete({ count: "exact" })
    .lt("created_at", cutoff);

  if (error) {
    throw new Error(error.message || "Could not prune process mining run logs.");
  }

  const deletedCount = count ?? 0;

  await recordAudit({
    entityType: "system_config",
    entityId: "process_mining_runs",
    action: "process_mining.runs_pruned",
    afterData: {
      deleted_count: deletedCount,
      older_than_days: olderThanDays,
    },
  });

  return { deletedCount };
}
