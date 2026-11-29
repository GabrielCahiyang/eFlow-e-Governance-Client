import {
  MAX_ARCHIVE_BYTES,
  MAX_FILE_BYTES,
  canonicalBytes,
  objectPath,
  prepareArchive,
  sha256Hex,
  type ManifestFileEntry,
} from "./archive.ts";
import {
  getConfiguration,
  reconcileSnapshot,
  signSnapshot,
  type SealEnvConfig,
} from "./registry.ts";
import { PublicationStore, StoreHttpError } from "./store.ts";

const uuidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256Regex = /^[a-f0-9]{64}$/;

export interface HandlerConfig {
  url: string;
  serviceKey: string;
  extraOrigins?: string;
  ipfsApi?: string;
  sealEnv: SealEnvConfig;
}

function reply(status: number, body: string | Record<string, unknown>) {
  return Response.json(typeof body === "string" ? { detail: body } : body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function parseExtraOrigins(raw?: string) {
  let allowAny = false;
  const exact = new Set<string>();
  if (!raw) return { allowAny, exact };
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed === "*") {
      allowAny = true;
      continue;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        exact.add(parsed.origin);
      }
    } catch {
      // Ignore malformed entries.
    }
  }
  return { allowAny, exact };
}

function browserOrigin(
  request: Request,
  extra: { allowAny: boolean; exact: Set<string> },
) {
  const raw = request.headers.get("Origin");
  if (!raw) return { requested: false, allowed: "" };
  try {
    const origin = new URL(raw);
    const isHttp = origin.protocol === "http:" || origin.protocol === "https:";
    const local =
      origin.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    const vercelApp =
      origin.protocol === "https:" &&
      (origin.hostname === "vercel.app" ||
        origin.hostname.endsWith(".vercel.app"));
    const figmaPreview =
      origin.protocol === "https:" &&
      (origin.hostname === "figma.site" ||
        origin.hostname.endsWith(".figma.site"));
    const configured =
      isHttp && (extra.allowAny || extra.exact.has(origin.origin));
    return {
      requested: true,
      allowed: local || vercelApp || figmaPreview || configured ? raw : "",
    };
  } catch {
    return { requested: true, allowed: "" };
  }
}

function addBrowserCors(response: Response, origin: string) {
  if (!origin) return response;
  response.headers.set("Access-Control-Allow-Origin", origin);
  response.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.headers.set(
    "Access-Control-Allow-Headers",
    "apikey, authorization, content-type",
  );
  response.headers.set("Vary", "Origin");
  return response;
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

function subPath(request: Request): string {
  const pathname = new URL(request.url).pathname;
  const marker = "/project-seals";
  const idx = pathname.indexOf(marker);
  const tail = idx >= 0 ? pathname.slice(idx + marker.length) : pathname;
  return tail.replace(/^\/+|\/+$/g, "");
}

async function processClaimedSnapshot(
  snapshot: Record<string, unknown>,
  store: PublicationStore,
  workerId: string,
  sealEnv: SealEnvConfig,
): Promise<Record<string, unknown>> {
  if (snapshot.state === "preparing") {
    return await prepareArchive(snapshot, store);
  }
  if (sealEnv.mode === "simulation") {
    if (snapshot.signed_tx || snapshot.archive_uri) {
      throw new Error(
        "This live publication already started. Restore live mode to resume its saved transaction.",
      );
    }
    return {
      state: "simulation",
      error: "Simulation finished. No public upload or blockchain transaction was made.",
    };
  }
  const claimedWallet = await store.rpc<boolean>("seal_wallet_claim", {
    p_worker: workerId,
  });
  if (!claimedWallet) {
    return { state: snapshot.state };
  }
  if (!snapshot.archive_uri) {
    const patch = await store.publishArchive(snapshot);
    return { state: "uploading", ...patch };
  }
  if (!snapshot.signed_tx) {
    return await signSnapshot(sealEnv, snapshot);
  }
  return await reconcileSnapshot(sealEnv, snapshot);
}

export async function runOneOutboxStep(
  store: PublicationStore,
  sealEnv: SealEnvConfig,
): Promise<{
  processed: boolean;
  snapshot_id: string | null;
  state: string | null;
  error: string | null;
}> {
  const workerId = crypto.randomUUID();
  const snapshot = await store.rpc<Record<string, unknown> | null>(
    "seal_worker_claim",
    { p_worker: workerId },
  );
  if (!snapshot || !snapshot.id) {
    return { processed: false, snapshot_id: null, state: null, error: null };
  }
  const snapshotId = String(snapshot.id);
  let patch: Record<string, unknown>;
  try {
    patch = await processClaimedSnapshot(snapshot, store, workerId, sealEnv);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    patch = {
      state: "failed",
      error: rawMsg.slice(0, 400) || "Publication failed. Retry the saved job.",
    };
  } finally {
    // Wallet release happens after durable save below.
  }

  try {
    await store.rpc("seal_worker_save", {
      p_worker: workerId,
      p_snapshot_id: snapshotId,
      p_patch: patch,
    });
  } finally {
    await store
      .rpc("seal_wallet_release", { p_worker: workerId })
      .catch(() => undefined);
  }

  return {
    processed: true,
    snapshot_id: snapshotId,
    state: typeof patch.state === "string" ? patch.state : null,
    error: typeof patch.error === "string" ? patch.error : null,
  };
}

export function createProjectSealsHandler(
  config: HandlerConfig,
  fetchUpstream: typeof fetch = fetch,
) {
  const parsedExtraOrigins = parseExtraOrigins(config.extraOrigins);

  async function handleRequest(request: Request): Promise<Response> {
    if (!config.url || !config.serviceKey) {
      return reply(503, "Project sealing service is not configured.");
    }
    const token = bearerToken(request);
    if (!token) {
      return reply(401, "Sign in again to review this project.");
    }

    const store = new PublicationStore(
      config.url,
      config.serviceKey,
      config.ipfsApi ?? "",
      fetchUpstream,
    );
    const path = subPath(request);

    try {
      // Verify the caller holds a valid Supabase session before any action.
      const user = await store.authUser(token);

      // GET /configuration
      if (request.method === "GET" && path === "configuration") {
        const cfg = await getConfiguration(config.sealEnv);
        return reply(200, cfg as unknown as Record<string, unknown>);
      }

      // GET /admin/overview (strict Admin-only)
      if (request.method === "GET" && path === "admin/overview") {
        const isAdmin = await store.isActiveAdmin(user.id);
        if (!isAdmin) {
          return reply(403, "Only an active administrator can view blockchain telemetry.");
        }
        const [sealConfig, overview] = await Promise.all([
          getConfiguration(config.sealEnv),
          store.rpc<{
            counts: {
              confirmed: number;
              pending: number;
              review_ready: number;
              failed: number;
              total: number;
            };
            last_sealed_at: string | null;
            snapshots: unknown[];
          }>("admin_seal_snapshots_overview", { p_limit: 50 }, token),
        ]);
        return reply(200, {
          configuration: sealConfig,
          counts: overview?.counts ?? {
            confirmed: 0,
            pending: 0,
            review_ready: 0,
            failed: 0,
            total: 0,
          },
          last_sealed_at: overview?.last_sealed_at ?? null,
          snapshots: Array.isArray(overview?.snapshots) ? overview.snapshots : [],
        });
      }

      // POST /step — advances one atomic outbox transition
      if (request.method === "POST" && path === "step") {
        const result = await runOneOutboxStep(store, config.sealEnv);
        return reply(200, result);
      }

      // POST /{projectId}/prepare
      const prepareMatch = /^([^/]+)\/prepare$/.exec(path);
      if (request.method === "POST" && prepareMatch) {
        const projectId = decodeURIComponent(prepareMatch[1]);
        if (!uuidRegex.test(projectId)) {
          return reply(422, "Choose a valid project.");
        }
        const body = (await request.json().catch(() => ({}))) as {
          correction?: string | null;
        };
        const correction =
          typeof body?.correction === "string" ? body.correction : null;
        if (correction !== null && correction.length > 4000) {
          return reply(422, "Keep the correction note under 4,000 characters.");
        }
        const created = await store.rpc<{ id: string; state: string }>(
          "prepare_project_seal",
          { p_project_id: projectId, p_correction: correction },
          token,
        );
        // Advance the preparing step inline so the preview is ready immediately.
        if (created?.state === "preparing") {
          const stepped = await runOneOutboxStep(store, config.sealEnv).catch(
            () => null,
          );
          if (stepped?.snapshot_id === created.id && stepped.state) {
            return reply(200, { id: created.id, state: stepped.state });
          }
        }
        return reply(200, created);
      }

      // GET /snapshots/{snapshotId}
      const previewMatch = /^snapshots\/([^/]+)$/.exec(path);
      if (request.method === "GET" && previewMatch) {
        const snapshotId = decodeURIComponent(previewMatch[1]);
        if (!uuidRegex.test(snapshotId)) {
          return reply(422, "Choose a valid snapshot.");
        }
        const record = await store.rpc<Record<string, unknown>>(
          "seal_snapshot_preview",
          { p_snapshot_id: snapshotId },
          token,
        );
        return reply(200, record);
      }

      // GET /snapshots/{snapshotId}/files/{sha256}
      const fileMatch = /^snapshots\/([^/]+)\/files\/([^/]+)$/.exec(path);
      if (request.method === "GET" && fileMatch) {
        const snapshotId = decodeURIComponent(fileMatch[1]);
        const sha256 = decodeURIComponent(fileMatch[2]);
        if (!uuidRegex.test(snapshotId) || !sha256Regex.test(sha256)) {
          return reply(422, "Choose a valid archive file.");
        }
        const record = await store.rpc<{ manifest?: string }>(
          "seal_snapshot_preview",
          { p_snapshot_id: snapshotId },
          token,
        );
        const manifestObj = JSON.parse(record.manifest || "{}") as {
          files?: Array<{ sha256?: string }>;
        };
        if (!(manifestObj.files || []).some((f) => f.sha256 === sha256)) {
          return reply(404, "This file is not in the reviewed archive.");
        }
        const data = await store.download(
          "project-seal-private",
          `${snapshotId}/files/${sha256}`,
          MAX_FILE_BYTES,
        );
        if ((await sha256Hex(data)) !== sha256) {
          return reply(409, "The archive file failed verification.");
        }
        return new Response(data as BodyInit, {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": "attachment",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
          },
        });
      }

      // POST /snapshots/{snapshotId}/publication-copy
      const copyMatch = /^snapshots\/([^/]+)\/publication-copy$/.exec(path);
      if (request.method === "POST" && copyMatch) {
        const snapshotId = decodeURIComponent(copyMatch[1]);
        if (!uuidRegex.test(snapshotId)) {
          return reply(422, "Choose a valid snapshot.");
        }
        const rawBody = await request.text();
        if (rawBody.length > 10_000) {
          return reply(413, "This publication copy request is too large.");
        }
        const body = JSON.parse(rawBody) as {
          original_sha256?: string;
          copy_path?: string;
          file_name?: string;
          mime_type?: string;
          reason?: string;
        };
        if (
          !body ||
          typeof body.original_sha256 !== "string" ||
          !sha256Regex.test(body.original_sha256) ||
          typeof body.copy_path !== "string" ||
          body.copy_path.length < 1 ||
          body.copy_path.length > 200 ||
          typeof body.file_name !== "string" ||
          body.file_name.length < 1 ||
          body.file_name.length > 200 ||
          typeof body.mime_type !== "string" ||
          body.mime_type.length < 1 ||
          body.mime_type.length > 120 ||
          typeof body.reason !== "string" ||
          body.reason.trim().length < 5 ||
          body.reason.length > 2000
        ) {
          return reply(422, "Check the publication copy fields.");
        }

        const record = await store.rpc<{
          state: string;
          approved_at?: string | null;
          manifest: string;
          manifest_hash: string;
        }>("seal_snapshot_preview", { p_snapshot_id: snapshotId }, token);

        if (record.state !== "review_ready" || record.approved_at) {
          return reply(
            409,
            "This record is already approved. Its files cannot change.",
          );
        }

        const safePath = objectPath(body.copy_path);
        if (!safePath.startsWith(`${snapshotId}/${user.id}/`)) {
          return reply(403, "Choose your publication copy for this project preview.");
        }

        const manifest = JSON.parse(record.manifest) as {
          files: ManifestFileEntry[];
          [key: string]: unknown;
        };
        const targets = manifest.files.filter(
          (f) => f.sha256 === body.original_sha256,
        );
        const data = await store.download(
          "project-seal-copies",
          safePath,
          MAX_FILE_BYTES,
        );
        if (!data.byteLength) {
          return reply(422, "Choose a nonempty publication copy.");
        }
        const sha = await sha256Hex(data);

        if (targets.length === 0) {
          const alreadyApplied = manifest.files.some(
            (f) =>
              f.publication_copy_of === body.original_sha256 &&
              f.sha256 === sha &&
              f.publication_copy_note === body.reason,
          );
          if (alreadyApplied) {
            return reply(200, {
              id: snapshotId,
              manifest_hash: record.manifest_hash,
            });
          }
          return reply(
            409,
            "The preview changed. Review the latest file before replacing it.",
          );
        }

        await store.putImmutable(
          "project-seal-private",
          `${snapshotId}/files/${sha}`,
          data,
        );
        for (const file of targets) {
          file.sha256 = sha;
          file.path = `files/${sha}`;
          file.size = data.byteLength;
          file.name = body.file_name;
          file.mime_type = body.mime_type;
          file.publication_copy_of =
            file.publication_copy_of || body.original_sha256;
          file.publication_copy_note = body.reason;
        }
        const totalSize = manifest.files.reduce((sum, f) => sum + f.size, 0);
        if (totalSize > MAX_ARCHIVE_BYTES) {
          return reply(422, "Project files exceed the 500 MB archive limit.");
        }
        const encoded = canonicalBytes(manifest);
        const nextHash = await sha256Hex(encoded);
        await store.putImmutable(
          "project-seal-private",
          `${snapshotId}/manifests/${nextHash}.json`,
          encoded,
        );
        await store.rpc("seal_replace_preview", {
          p_snapshot_id: snapshotId,
          p_actor: user.id,
          p_previous_hash: record.manifest_hash,
          p_manifest: new TextDecoder("utf-8").decode(encoded),
          p_manifest_hash: nextHash,
        });
        return reply(200, { id: snapshotId, manifest_hash: nextHash });
      }

      return reply(404, "Endpoint not found.");
    } catch (err) {
      if (err instanceof StoreHttpError) {
        return reply(err.status, err.message);
      }
      const message =
        err instanceof Error && err.message
          ? err.message
          : "Project sealing could not complete. Try again.";
      return reply(409, message);
    }
  }

  return async (request: Request) => {
    const origin = browserOrigin(request, parsedExtraOrigins);
    if (origin.requested && !origin.allowed) {
      return reply(403, "This browser origin is not allowed.");
    }
    if (request.method === "OPTIONS") {
      return addBrowserCors(
        new Response(null, {
          status: 204,
          headers: { "Cache-Control": "no-store" },
        }),
        origin.allowed,
      );
    }
    return addBrowserCors(await handleRequest(request), origin.allowed);
  };
}
