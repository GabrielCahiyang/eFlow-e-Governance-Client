import { supabase } from "../../../../lib/supabase";
import { jsonRequest, phase2Request } from "../../../shared/phase2Api";
import type {
  PublicArchiveMode,
  RetentionOverview,
  RetentionPolicy,
  RetentionPurgePreview,
} from "./types";

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  project_auto_archive_days: 30,
  archive_retention_days: 1825,
  archive_retention_notice_days: 30,
  archive_retention_require_seal: true,
  archive_retention_auto_purge: false,
  archive_retention_public_mode: "keep_manifest_purge_files",
};

const GATEWAY_OUTAGE_STATUSES = new Set([502, 503, 504, 524, 530]);
const CLIENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 409, 422]);
const TRANSPORT_ERROR_NAMES = new Set([
  "ControlPanelUnavailableError",
  "AiServiceUnavailableError",
  "GatewayHttpStatusError",
  "Phase2Unavailable",
  "Phase2UnavailableError",
  "AbortError",
  "TimeoutError",
]);
const TRANSPORT_MESSAGE_RE =
  /\b(failed to fetch|networkerror|load failed|fetch failed|econnrefused|unreachable|gateway.*offline|control service is unavailable|service is unavailable|phase2unavailable|not configured|timed out|timeout|502|503|504)\b/i;
const AUTH_OR_PERMISSION_MESSAGE_RE =
  /\b(session needs to be refreshed|sign in again|permission|forbidden|unauthorized|401|403|422)\b/i;

export function isPhase2UnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; status?: unknown; message?: unknown };
  const status = typeof err.status === "number" ? err.status : undefined;

  if (status !== undefined && CLIENT_HTTP_STATUSES.has(status)) {
    return false;
  }
  if (status !== undefined && GATEWAY_OUTAGE_STATUSES.has(status)) {
    return true;
  }
  if (error instanceof TypeError) {
    return true;
  }
  if (typeof err.name === "string" && TRANSPORT_ERROR_NAMES.has(err.name)) {
    return true;
  }
  if (typeof err.message === "string" && TRANSPORT_MESSAGE_RE.test(err.message)) {
    if (AUTH_OR_PERMISSION_MESSAGE_RE.test(err.message)) {
      return false;
    }
    return true;
  }
  return false;
}

async function runWithSupabaseRpcFallback<T>(
  phase2Call: () => Promise<T>,
  rpcFallback: () => Promise<T>,
): Promise<T> {
  try {
    return await phase2Call();
  } catch (caught) {
    if (!isPhase2UnavailableError(caught)) {
      throw caught;
    }
    return await rpcFallback();
  }
}

async function invokeRetentionRpc<T>(
  fnName: string,
  params?: Record<string, unknown>,
  fallbackError = "Archive retention request failed.",
): Promise<T> {
  const result =
    params !== undefined
      ? await supabase.rpc(fnName, params)
      : await supabase.rpc(fnName);
  if (result.error) {
    throw new Error(result.error.message || fallbackError);
  }
  return result.data as T;
}

export function fetchRetentionOverview(): Promise<RetentionOverview> {
  return runWithSupabaseRpcFallback(
    () =>
      phase2Request<RetentionOverview>("/admin/retention/overview", {
        method: "GET",
      }),
    async () => {
      const raw = await invokeRetentionRpc<Partial<RetentionOverview> | null>(
        "admin_get_retention_overview",
        undefined,
        "Could not load archive retention overview.",
      );
      return {
        policy: raw?.policy ?? DEFAULT_RETENTION_POLICY,
        archivedProjects: Array.isArray(raw?.archivedProjects)
          ? raw.archivedProjects
          : [],
        dispositions: Array.isArray(raw?.dispositions) ? raw.dispositions : [],
        storageQueue: raw?.storageQueue ?? {
          pending: 0,
          deleted: 0,
          failed: 0,
          bytesReclaimed: 0,
          bytesPending: 0,
        },
      };
    },
  );
}

export function saveRetentionPolicy(
  policy: RetentionPolicy,
): Promise<RetentionPolicy> {
  return runWithSupabaseRpcFallback(
    () =>
      phase2Request<RetentionPolicy>(
        "/admin/retention/policy",
        jsonRequest("PUT", policy),
      ),
    async () => {
      const saved = await invokeRetentionRpc<RetentionPolicy | null>(
        "retention_admin_save_policy",
        { p_policy: policy },
        "Could not save retention policy.",
      );
      return saved ?? policy;
    },
  );
}

export function fetchProjectPurgePreview(
  projectId: string,
  publicMode?: PublicArchiveMode,
): Promise<RetentionPurgePreview> {
  const qs = publicMode ? `?public_mode=${encodeURIComponent(publicMode)}` : "";
  return runWithSupabaseRpcFallback(
    () =>
      phase2Request<RetentionPurgePreview>(
        `/admin/retention/projects/${encodeURIComponent(projectId)}/preview${qs}`,
        { method: "GET" },
      ),
    () =>
      invokeRetentionRpc<RetentionPurgePreview>(
        "admin_preview_project_purge",
        {
          p_project_id: projectId,
          p_public_mode: publicMode ?? null,
        },
        "Could not preview project retention purge.",
      ),
  );
}

export function updateProjectLegalHold(
  projectId: string,
  hold: boolean,
  reason: string,
): Promise<{ projectId: string; legalHold: boolean; saved: boolean }> {
  return runWithSupabaseRpcFallback(
    () =>
      phase2Request(
        `/admin/retention/projects/${encodeURIComponent(projectId)}/legal-hold`,
        jsonRequest("POST", { hold, reason }),
      ),
    async () => {
      const data = await invokeRetentionRpc<Record<string, unknown> | null>(
        "admin_set_project_legal_hold",
        {
          p_project_id: projectId,
          p_hold: hold,
          p_reason: reason,
        },
        "Could not update legal hold.",
      );
      return {
        projectId:
          typeof data?.projectId === "string" ? data.projectId : projectId,
        legalHold: typeof data?.legalHold === "boolean" ? data.legalHold : hold,
        saved: typeof data?.saved === "boolean" ? data.saved : true,
      };
    },
  );
}

export async function executeProjectPurge(
  projectId: string,
  payload: {
    confirm_title: string;
    reason: string;
    early_override: boolean;
    public_mode?: PublicArchiveMode;
  },
): Promise<{
  disposition: Record<string, unknown>;
  storageDrain: { claimed: number; deleted: number; failed: number };
}> {
  try {
    return await phase2Request(
      `/admin/retention/projects/${encodeURIComponent(projectId)}/purge`,
      jsonRequest("POST", payload),
    );
  } catch (caught) {
    if (isPhase2UnavailableError(caught)) {
      throw new Error(
        "Executing a permanent project purge requires the local eFlow maintenance worker to drain Storage files. Start the local eFlow gateway and try again.",
      );
    }
    throw caught;
  }
}

export function runRetentionMaintenanceNow(): Promise<{
  evaluation: {
    purged: number;
    notified: number;
    blockedUnsealed: number;
    autoPurgeEnabled: boolean;
  };
  storageDrain: { claimed: number; deleted: number; failed: number };
}> {
  return runWithSupabaseRpcFallback(
    () =>
      phase2Request("/admin/retention/run-maintenance", { method: "POST" }),
    async () => {
      const raw = await invokeRetentionRpc<Record<string, unknown> | null>(
        "admin_evaluate_retention_due",
        undefined,
        "Could not run retention evaluation.",
      );
      return {
        evaluation: {
          purged: Number(raw?.purged ?? 0) || 0,
          notified: Number(raw?.notified ?? 0) || 0,
          blockedUnsealed: Number(raw?.blockedUnsealed ?? 0) || 0,
          autoPurgeEnabled: Boolean(raw?.autoPurgeEnabled),
        },
        storageDrain: { claimed: 0, deleted: 0, failed: 0 },
      };
    },
  );
}

export function fetchDispositionCertificate(
  dispositionId: string,
): Promise<Record<string, unknown>> {
  return runWithSupabaseRpcFallback(
    () =>
      phase2Request(
        `/admin/retention/dispositions/${encodeURIComponent(dispositionId)}/certificate`,
        { method: "GET" },
      ),
    async () => {
      const data = await invokeRetentionRpc<Record<string, unknown> | null>(
        "admin_get_retention_disposition_detail",
        { p_disposition_id: dispositionId },
        "Could not load disposition certificate.",
      );
      if (!data) {
        throw new Error("Disposition certificate not found.");
      }
      return data;
    },
  );
}

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}
