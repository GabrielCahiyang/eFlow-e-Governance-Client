import { supabase } from "../../../../lib/supabase";
import type { ProjectSeal, SealStatus, SealConfiguration } from "../types";

export const PUBLICATION_SERVER_UNREACHABLE =
  "The blockchain sealing service is temporarily unreachable. Try again in a moment.";

const REQUEST_TIMEOUT_MS = 110_000;

function resolveSealsEndpoint(path: string): { url: string; anonKey: string } {
  const baseUrl = String(import.meta.env.VITE_SUPABASE_URL || "")
    .trim()
    .replace(/\/+$/, "");
  const anonKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || "").trim();
  if (!baseUrl || !anonKey) {
    throw new Error(PUBLICATION_SERVER_UNREACHABLE);
  }
  const cleanPath = path.replace(/^\/+/, "");
  return {
    url: `${baseUrl}/functions/v1/project-seals${cleanPath ? `/${cleanPath}` : ""}`,
    anonKey,
  };
}

async function getAccessToken(forceRefresh = false): Promise<string> {
  const {
    data: { session: initialSession },
    error,
  } = await supabase.auth.getSession();
  if (error || !initialSession) {
    throw new Error("Sign in again to review this project.");
  }
  let session = initialSession;
  const expiresSoon = Boolean(
    session.expires_at && session.expires_at * 1_000 <= Date.now() + 60_000,
  );
  if (forceRefresh || expiresSoon) {
    const {
      data: { session: refreshed },
      error: refreshError,
    } = await supabase.auth.refreshSession();
    if (refreshError || !refreshed?.access_token) {
      throw new Error("Sign in again to review this project.");
    }
    session = refreshed;
  }
  if (!session.access_token) {
    throw new Error("Sign in again to review this project.");
  }
  return session.access_token;
}

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(name, args);
  if (error)
    throw new Error(
      error.code === "PGRST202"
        ? "Project sealing is not installed on this server yet."
        : error.message,
    );
  return data as T;
}

async function fetchEdge(
  url: string,
  anonKey: string,
  accessToken: string,
  method: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {
    apikey: anonKey,
    Authorization: `Bearer ${accessToken}`,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS,
  );
  try {
    return await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error(
        "The blockchain sealing service took too long to respond. Check the status and try again.",
      );
    }
    if (error instanceof TypeError) {
      throw new Error(PUBLICATION_SERVER_UNREACHABLE);
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

async function request(path: string, method = "GET", body?: unknown) {
  const { url, anonKey } = resolveSealsEndpoint(path);
  let accessToken = await getAccessToken(false);
  let response = await fetchEdge(url, anonKey, accessToken, method, body);
  if (response.status === 401) {
    accessToken = await getAccessToken(true);
    response = await fetchEdge(url, anonKey, accessToken, method, body);
  }
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const detail =
      typeof data.detail === "string"
        ? data.detail
        : typeof data.error === "string"
          ? data.error
          : typeof data.message === "string"
            ? data.message
            : "";
    if (!detail && [502, 503, 504].includes(response.status)) {
      throw new Error(PUBLICATION_SERVER_UNREACHABLE);
    }
    throw new Error(
      detail || "The blockchain sealing service could not respond. Try again.",
    );
  }
  return response;
}

export async function advanceSealQueue(snapshotId?: string): Promise<{
  processed: boolean;
  snapshot_id?: string | null;
  state?: string | null;
  error?: string | null;
}> {
  const response = await request("step", "POST", {
    snapshot_id: snapshotId ?? null,
  });
  const data = (await response.json().catch(() => null)) as {
    processed?: boolean;
    snapshot_id?: string | null;
    state?: string | null;
    error?: string | null;
  } | null;
  return {
    processed: Boolean(data?.processed),
    snapshot_id: data?.snapshot_id ?? snapshotId ?? null,
    state: data?.state ?? null,
    error: data?.error ?? null,
  };
}

export const loadSealStatus = (projectId: string) =>
  rpc<SealStatus>("project_seal_status", { p_project_id: projectId });
export const loadSealConfiguration = async () =>
  (await request("configuration")).json() as Promise<SealConfiguration>;
export const prepareSeal = async (projectId: string, correction?: string) =>
  (
    await request(`${projectId}/prepare`, "POST", {
      correction: correction || null,
    })
  ).json() as Promise<{ id: string; state: string }>;
export const loadSealPreview = (id: string) =>
  rpc<ProjectSeal>("seal_snapshot_preview", { p_snapshot_id: id });
export async function approveSeal(seal: ProjectSeal) {
  const result = await rpc("approve_project_seal", {
    p_snapshot_id: seal.id,
    p_manifest_hash: seal.manifest_hash,
  });
  void advanceSealQueue(seal.id).catch(() => undefined);
  return result;
}
export const discardSeal = (id: string) =>
  rpc("discard_project_seal", { p_snapshot_id: id });
export async function retrySeal(id: string) {
  const result = await rpc("retry_project_seal", { p_snapshot_id: id });
  void advanceSealQueue(id).catch(() => undefined);
  return result;
}
export async function downloadPreviewFile(
  id: string,
  hash: string,
  name: string,
) {
  saveFile(await (await request(`snapshots/${id}/files/${hash}`)).blob(), name);
}
export function saveFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob),
    a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export async function replacePublicationFile(
  id: string,
  originalHash: string,
  file: File,
  reason: string,
) {
  if (!file.size || file.size > 25 * 1024 * 1024)
    throw new Error("Choose a nonempty publication copy up to 25 MB.");
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) throw new Error("Sign in again to review this project.");
  const path = `${id}/${session.user.id}/${crypto.randomUUID()}`;
  const { error } = await supabase.storage
    .from("project-seal-copies")
    .upload(path, file, {
      upsert: false,
      contentType: file.type || "application/octet-stream",
    });
  if (error) throw new Error(error.message);
  return (
    await request(`snapshots/${id}/publication-copy`, "POST", {
      original_sha256: originalHash,
      copy_path: path,
      file_name: file.name,
      mime_type: file.type || "application/octet-stream",
      reason: reason.trim(),
    })
  ).json();
}
