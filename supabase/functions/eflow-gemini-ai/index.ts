import { handleAdminGet, handleAdminSave, handleAdminTest } from "./admin.ts";
import { GeminiApiError, type ChatMessageInput } from "./gemini.ts";
import {
  buildStaffingContext,
  runCollaborationRecommend,
  runDirectGeminiChat,
  runHelpChat,
  runHelpProjects,
  runHelpTranscribe,
  runPdfOfficeExtraction,
  runPdfTableEnrichment,
  runWorkspaceDecomposition,
  runWorkspaceStaffing,
  validateProposalDocument,
} from "./pipelines.ts";
import { HttpStatusError, SupabaseRest, type EdgeEnv } from "./supabaseRest.ts";
import { runWorkflowAiBuild } from "./workflowAi.ts";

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
      // Ignore malformed origin entries.
    }
  }
  return { allowAny, exact };
}

function resolveAllowedOrigin(
  request: Request,
  extra: { allowAny: boolean; exact: Set<string> },
): string | null {
  const raw = request.headers.get("Origin");
  if (!raw) return "";
  try {
    const origin = new URL(raw);
    const local =
      origin.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    const vercel =
      origin.protocol === "https:" &&
      (origin.hostname === "vercel.app" || origin.hostname.endsWith(".vercel.app"));
    const figmaPreview =
      origin.protocol === "https:" &&
      (origin.hostname === "figma.site" || origin.hostname.endsWith(".figma.site"));
    if (local || vercel || figmaPreview || extra.allowAny || extra.exact.has(origin.origin)) {
      return origin.origin;
    }
  } catch {
    // Malformed origin rejected below
  }
  return null;
}

function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, apikey, x-client-info",
    "Cache-Control": "no-store",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return headers;
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  origin: string | null,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin),
      ...extraHeaders,
    },
  });
}

const env: EdgeEnv = {
  url: Deno.env.get("SUPABASE_URL") ?? "",
  serviceKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  anonKey: Deno.env.get("SUPABASE_ANON_KEY") ?? "",
  fallbackGeminiKey: Deno.env.get("GEMINI_API_KEY") ?? "",
};

const extraOrigins = parseExtraOrigins(Deno.env.get("EFLOW_ALLOWED_ORIGINS") ?? "");

Deno.serve(async (request: Request) => {
  const origin = resolveAllowedOrigin(request, extraOrigins);

  if (origin === null) {
    return jsonResponse(403, { detail: "Origin not allowed." }, null);
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") {
    return jsonResponse(405, { detail: "Method not allowed." }, origin);
  }
  if (!env.url || !env.serviceKey) {
    return jsonResponse(
      503,
      { detail: "Supabase Edge runtime credentials are not configured." },
      origin,
    );
  }

  try {
    const rest = new SupabaseRest(env);
    const caller = await rest.verifyCaller(request);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      throw new HttpStatusError(400, "Send a valid JSON request body.");
    }

    const action = String(body.action || "").trim();
    const payload = (body.payload && typeof body.payload === "object"
      ? body.payload
      : body) as Record<string, unknown>;

    // ── Admin AI Engine management (always available even when local PC is OFF) ──
    if (action === "admin_provider_get") {
      return jsonResponse(
        200,
        await handleAdminGet(caller, rest, env.fallbackGeminiKey),
        origin,
      );
    }
    if (action === "admin_provider_save") {
      return jsonResponse(
        200,
        await handleAdminSave(caller, payload, rest, env.fallbackGeminiKey),
        origin,
      );
    }
    if (action === "admin_provider_test") {
      return jsonResponse(
        200,
        await handleAdminTest(caller, payload, rest, env.fallbackGeminiKey),
        origin,
      );
    }

    // ── Deterministic Proposal Validator (zero LLM cost, works offline from local PC) ──
    if (action === "validate_proposal") {
      const text = String(payload.document_text || "");
      const fileName = String(payload.file_name || "");
      const mode: "proposal" | "workspace" =
        payload.mode === "workspace" ? "workspace" : "proposal";
      if (!text.trim() || text.length > 500_000) {
        throw new HttpStatusError(422, "Provide proposal text between 1 and 500,000 characters.");
      }
      return jsonResponse(200, validateProposalDocument(text, fileName, mode), origin);
    }

    // ── Staffing Context Builder (DB-backed, works without local :8322) ──
    if (action === "staffing_context") {
      const context = await buildStaffingContext(
        caller,
        {
          taskId: typeof payload.taskId === "string" ? payload.taskId : undefined,
          autoAssign: payload.autoAssign === true,
          projectId: typeof payload.projectId === "string" ? payload.projectId : undefined,
          draftTask: payload.draftTask as
            | { title?: string; description?: string; requiredSkills?: string[]; subitems?: string[] }
            | undefined,
          plannedAssignments: payload.plannedAssignments as
            | Array<{ lead?: string; contributors?: string[]; members?: string[] }>
            | undefined,
        },
        rest,
      );
      return jsonResponse(200, context, origin);
    }

    // ── Help Assistant Projects (RLS caller read, zero LLM cost) ──
    if (action === "help_projects") {
      return jsonResponse(200, await runHelpProjects(caller, rest), origin);
    }

    // ── Gemini-Powered Actions ──
    const state = await rest.loadProviderState(env.fallbackGeminiKey);

    // Enforce Admin AI provider policy: block outbound Gemini calls when Admin locked Local-only mode
    if (state.provider !== "gemini" && !state.autoFallback) {
      throw new HttpStatusError(
        409,
        "Google Gemini API is currently disabled by your administrator (Local AI Server only). Ask an Admin to enable Google Gemini API or automatic failover in System & Maintenance → AI Engine.",
        "GEMINI_PROVIDER_DISABLED",
      );
    }

    if (action === "help_chat") {
      return jsonResponse(200, await runHelpChat(caller, payload, state, rest), origin);
    }

    if (action === "workflow_ai_build") {
      return jsonResponse(
        200,
        await runWorkflowAiBuild(caller, payload, state, rest),
        origin,
      );
    }

    if (action === "help_transcribe") {
      return jsonResponse(200, await runHelpTranscribe(payload, state, rest), origin);
    }

    if (action === "collaboration_recommend") {
      const draftId = String(payload.draftId || "");
      const rawTaskKeys = Array.isArray(payload.taskKeys) ? payload.taskKeys : [];
      if (rawTaskKeys.length > 500) {
        throw new HttpStatusError(422, "Provide at most 500 collaboration task keys.");
      }
      const taskKeys = rawTaskKeys.map((k) => String(k));
      return jsonResponse(
        200,
        await runCollaborationRecommend(caller, draftId, taskKeys, state, rest),
        origin,
      );
    }

    if (action === "ai_chat") {
      if (payload.workspace_decomposition && typeof payload.workspace_decomposition === "object") {
        return jsonResponse(
          200,
          await runWorkspaceDecomposition(
            caller,
            payload.workspace_decomposition as Record<string, unknown>,
            state,
            rest,
          ),
          origin,
        );
      }
      if (payload.pdf_table_enrichment && typeof payload.pdf_table_enrichment === "object") {
        return jsonResponse(
          200,
          await runPdfTableEnrichment(
            payload.pdf_table_enrichment as Record<string, unknown>,
            state,
            rest,
          ),
          origin,
        );
      }
      if (payload.pdf_office_extraction && typeof payload.pdf_office_extraction === "object") {
        return jsonResponse(
          200,
          await runPdfOfficeExtraction(
            payload.pdf_office_extraction as Record<string, unknown>,
            state,
            rest,
          ),
          origin,
        );
      }
      if (payload.workspace_staffing && typeof payload.workspace_staffing === "object") {
        return jsonResponse(
          200,
          await runWorkspaceStaffing(
            caller,
            payload.workspace_staffing as Record<string, unknown>,
            state,
            rest,
          ),
          origin,
        );
      }

      const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
      if (rawMessages.length > 200) {
        throw new HttpStatusError(422, "Provide at most 200 chat messages.");
      }
      const messages: ChatMessageInput[] = rawMessages
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
        .map((m) => ({
          role:
            m.role === "system" || m.role === "assistant" ? m.role : "user",
          content: String(m.content || ""),
        }))
        .filter((m) => m.content.trim().length > 0);
      if (!messages.length) {
        throw new HttpStatusError(422, "Provide at least one chat message.");
      }
      const totalChars = messages.reduce((sum, m) => sum + m.content.length, 0);
      if (totalChars > 500_000) {
        throw new HttpStatusError(422, "Total chat prompt size cannot exceed 500,000 characters.");
      }
      const maxTokens =
        typeof payload.max_tokens === "number" && Number.isFinite(payload.max_tokens)
          ? Math.max(64, Math.min(8192, Math.round(payload.max_tokens)))
          : undefined;
      return jsonResponse(
        200,
        await runDirectGeminiChat(messages, maxTokens, state, rest),
        origin,
      );
    }

    throw new HttpStatusError(400, `Unsupported action "${action}".`);
  } catch (err) {
    if (err instanceof GeminiApiError) {
      const headers = err.payload.retryAfterSec
        ? { "Retry-After": String(err.payload.retryAfterSec) }
        : undefined;
      return jsonResponse(
        err.status,
        {
          detail: err.payload.message,
          error: err.payload,
        },
        origin,
        headers,
      );
    }
    if (err instanceof HttpStatusError) {
      return jsonResponse(
        err.status,
        {
          detail: err.message,
          ...(err.code ? { error: { code: err.code, message: err.message, ...(err.extra || {}) } } : {}),
        },
        origin,
      );
    }
    const msg = err instanceof Error ? err.message : "Unexpected Gemini AI service error.";
    return jsonResponse(
      500,
      { detail: msg, error: { code: "INTERNAL_ERROR", message: msg } },
      origin,
    );
  }
});
