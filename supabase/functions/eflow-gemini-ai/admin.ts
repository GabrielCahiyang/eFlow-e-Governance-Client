import {
  DEFAULT_GEMINI_HELP_MODEL,
  DEFAULT_GEMINI_PRIMARY_MODEL,
  GEMINI_MODEL_CATALOG,
  formatManilaTimestamp,
  getGeminiModelSpec,
  getNextPacificMidnightUtc,
  maskApiKey,
  validateGeminiApiKeyFormat,
  type AiProviderId,
} from "./models.ts";
import { testGeminiConnection } from "./gemini.ts";
import {
  HttpStatusError,
  isAdminRole,
  type ProviderState,
  type SupabaseRest,
  type VerifiedCaller,
} from "./supabaseRest.ts";

function isLocalHeartbeatFresh(heartbeat: string): boolean {
  if (!heartbeat) return false;
  const ts = Date.parse(heartbeat);
  return Number.isFinite(ts) && Date.now() - ts <= 45_000;
}

export function serializeAdminProviderState(state: ProviderState) {
  const nextReset = getNextPacificMidnightUtc();
  const localEffectiveStatus =
    state.localStatus === "online" && !isLocalHeartbeatFresh(state.localHeartbeat)
      ? "offline"
      : state.localStatus || "offline";

  const usage = GEMINI_MODEL_CATALOG.map((spec) => {
    const row = state.usageByModel[spec.id];
    const requestsCount = row?.requests_count ?? 0;
    const exhausted =
      Boolean(row?.exhausted_at) || (spec.rpd > 0 && requestsCount >= spec.rpd);
    return {
      modelId: spec.id,
      displayName: spec.displayName,
      rpm: spec.rpm,
      tpm: spec.tpm,
      dailyLimit: spec.rpd,
      requestsCount,
      remaining: exhausted ? 0 : Math.max(0, spec.rpd - requestsCount),
      tokensIn: row?.tokens_in ?? 0,
      tokensOut: row?.tokens_out ?? 0,
      rateLimitHits: row?.rate_limit_hits ?? 0,
      exhausted,
      exhaustedAt: row?.exhausted_at ?? null,
      resetAtUtc: row?.reset_at_utc ?? nextReset.toISOString(),
      lastErrorCode: row?.last_error_code ?? null,
      lastErrorMessage: row?.last_error_message ?? null,
      updatedAt: row?.updated_at ?? null,
    };
  });

  return {
    provider: state.provider,
    geminiModel: state.geminiModel,
    geminiHelpModel: state.geminiHelpModel,
    quotaCascade: state.quotaCascade,
    autoFallback: state.autoFallback,
    geminiKeyConfigured: state.geminiKeyConfigured,
    geminiKeyMasked: state.geminiKeyMasked,
    geminiKeySource: state.geminiKeySource,
    updatedBy: state.updatedBy,
    updatedAt: state.updatedAt,
    localServer: {
      status: localEffectiveStatus,
      endpointConfigured: Boolean(state.localEndpoint),
      heartbeat: state.localHeartbeat || null,
    },
    quotaDayPt: state.quotaDayPt,
    nextResetAtUtc: nextReset.toISOString(),
    nextResetAtManila: formatManilaTimestamp(nextReset),
    catalog: GEMINI_MODEL_CATALOG,
    usage,
  };
}

export async function handleAdminGet(
  caller: VerifiedCaller,
  rest: SupabaseRest,
  fallbackGeminiKey: string,
) {
  if (
    !isAdminRole(caller.role) ||
    !(await rest.hasPermission(caller.id, "navigation.system_settings"))
  ) {
    throw new HttpStatusError(403, "Administrator access is required to manage AI engine settings.");
  }
  const state = await rest.loadProviderState(fallbackGeminiKey);
  // Keep public.system_config key flag synced when key is supplied solely via Edge env secret
  if (state.geminiKeySource === "env" && state.geminiKeyConfigured) {
    const nowIso = new Date().toISOString();
    await rest
      .serviceUpsert(
        "system_config",
        [
          { key: "ai_gemini_key_configured", value: "true", updated_at: nowIso },
          { key: "ai_gemini_key_masked", value: state.geminiKeyMasked, updated_at: nowIso },
        ],
        "key",
      )
      .catch(() => {});
  }
  return serializeAdminProviderState(state);
}

export async function handleAdminSave(
  caller: VerifiedCaller,
  body: Record<string, unknown>,
  rest: SupabaseRest,
  fallbackGeminiKey: string,
) {
  if (!isAdminRole(caller.role) || !(await rest.hasPermission(caller.id, "settings.manage"))) {
    throw new HttpStatusError(403, "Administrator settings permission is required to update AI engine settings.");
  }

  const current = await rest.loadProviderState(fallbackGeminiKey);
  const rawProvider = String(body.provider ?? current.provider).trim().toLowerCase();
  if (rawProvider !== "local" && rawProvider !== "gemini") {
    throw new HttpStatusError(422, "Select either Local AI Server or Google Gemini API.");
  }
  const provider: AiProviderId = rawProvider;

  const geminiModel = String(body.geminiModel ?? current.geminiModel ?? DEFAULT_GEMINI_PRIMARY_MODEL).trim();
  if (!getGeminiModelSpec(geminiModel)) {
    throw new HttpStatusError(422, "Select a supported Free-Tier Gemini primary model.");
  }

  const geminiHelpModel = String(
    body.geminiHelpModel ?? current.geminiHelpModel ?? DEFAULT_GEMINI_HELP_MODEL,
  ).trim();
  if (!getGeminiModelSpec(geminiHelpModel)) {
    throw new HttpStatusError(422, "Select a supported Free-Tier Gemini Help Assistant model.");
  }

  const quotaCascade =
    typeof body.quotaCascade === "boolean" ? body.quotaCascade : current.quotaCascade;
  const autoFallback =
    typeof body.autoFallback === "boolean" ? body.autoFallback : current.autoFallback;

  const clearApiKey = body.clearApiKey === true;
  const incomingKeyRaw = typeof body.geminiApiKey === "string" ? body.geminiApiKey.trim() : "";

  if (clearApiKey && incomingKeyRaw) {
    throw new HttpStatusError(422, "Cannot clear and set a Gemini API key in the same request.");
  }
  if (incomingKeyRaw) {
    const keyErr = validateGeminiApiKeyFormat(incomingKeyRaw);
    if (keyErr) throw new HttpStatusError(422, keyErr);
  }

  const willHaveKey = clearApiKey
    ? Boolean(fallbackGeminiKey.trim())
    : Boolean(incomingKeyRaw || current.geminiApiKey);

  if (provider === "gemini" && !willHaveKey) {
    throw new HttpStatusError(
      422,
      "Configure a valid Gemini API key before switching the active AI engine to Google Gemini API.",
    );
  }
  if (clearApiKey && provider === "gemini") {
    throw new HttpStatusError(
      422,
      "Switch the active AI engine to Local AI Server before clearing the stored Gemini API key.",
    );
  }

  const nowIso = new Date().toISOString();
  let nextMasked = current.geminiKeyMasked;
  let nextConfigured = current.geminiKeyConfigured;

  const keyRotatedOrCleared =
    clearApiKey || (Boolean(incomingKeyRaw) && incomingKeyRaw !== current.geminiApiKey);

  if (clearApiKey) {
    await rest.serviceUpsert(
      "app_config",
      [
        {
          key: "gemini_api_key",
          value: "",
          description: "Cleared by administrator",
          updated_at: nowIso,
        },
      ],
      "key",
    );
    nextConfigured = Boolean(fallbackGeminiKey.trim());
    nextMasked = maskApiKey(fallbackGeminiKey);
  } else if (incomingKeyRaw) {
    await rest.serviceUpsert(
      "app_config",
      [
        {
          key: "gemini_api_key",
          value: incomingKeyRaw,
          description: `Google Gemini API key updated by ${caller.fullName}`,
          updated_at: nowIso,
        },
      ],
      "key",
    );
    nextConfigured = true;
    nextMasked = maskApiKey(incomingKeyRaw);
  }

  // Clear today's cached exhaustion / usage counters when switching to a fresh API key or clearing the stored key
  if (keyRotatedOrCleared) {
    await rest.resetUsageForDay(current.quotaDayPt);
  }

  await rest.serviceUpsert(
    "system_config",
    [
      { key: "ai_provider", value: provider, updated_at: nowIso },
      { key: "ai_gemini_model", value: geminiModel, updated_at: nowIso },
      { key: "ai_gemini_help_model", value: geminiHelpModel, updated_at: nowIso },
      { key: "ai_gemini_quota_cascade", value: String(quotaCascade), updated_at: nowIso },
      { key: "ai_auto_fallback", value: String(autoFallback), updated_at: nowIso },
      { key: "ai_gemini_key_configured", value: String(nextConfigured), updated_at: nowIso },
      { key: "ai_gemini_key_masked", value: nextMasked, updated_at: nowIso },
      { key: "ai_gemini_updated_by", value: caller.fullName, updated_at: nowIso },
      { key: "ai_gemini_updated_at", value: nowIso, updated_at: nowIso },
    ],
    "key",
  );

  // Never log raw API keys into audit_events — masked summary only.
  const beforeData = {
    ai_provider: current.provider,
    ai_gemini_model: current.geminiModel,
    ai_gemini_help_model: current.geminiHelpModel,
    ai_gemini_quota_cascade: current.quotaCascade,
    ai_auto_fallback: current.autoFallback,
    gemini_key_masked: current.geminiKeyMasked || null,
  };
  const afterData = {
    ai_provider: provider,
    ai_gemini_model: geminiModel,
    ai_gemini_help_model: geminiHelpModel,
    ai_gemini_quota_cascade: quotaCascade,
    ai_auto_fallback: autoFallback,
    gemini_key_masked: nextMasked || null,
  };

  const changeParts: string[] = [];
  if (current.provider !== provider) {
    changeParts.push(
      `switched AI engine from ${current.provider === "gemini" ? "Google Gemini API" : "Local AI Server"} to ${provider === "gemini" ? "Google Gemini API" : "Local AI Server"}`,
    );
  }
  if (current.geminiModel !== geminiModel) changeParts.push(`primary model → ${geminiModel}`);
  if (current.geminiHelpModel !== geminiHelpModel) {
    changeParts.push(`Help model → ${geminiHelpModel}`);
  }
  if (current.quotaCascade !== quotaCascade) {
    changeParts.push(`quota cascade → ${quotaCascade ? "enabled" : "disabled"}`);
  }
  if (current.autoFallback !== autoFallback) {
    changeParts.push(`auto-failover → ${autoFallback ? "enabled" : "disabled"}`);
  }
  if (incomingKeyRaw) changeParts.push(`updated Gemini API key (${nextMasked})`);
  if (clearApiKey) changeParts.push("cleared stored Gemini API key");
  if (!changeParts.length) changeParts.push("saved AI Engine settings");

  await rest
    .serviceInsert("audit_events", {
      actor_id: caller.id,
      actor_name: caller.fullName,
      entity_type: "system_config",
      entity_id: "ai_engine",
      action: "settings.ai_engine.updated",
      target_label: "AI Engine Settings",
      change_summary: changeParts.join("; "),
      reason: `Admin ${changeParts.join("; ")}.`,
      before_data: beforeData,
      after_data: afterData,
    })
    .catch((err) => {
      console.error("[eflow-gemini-ai] Failed to log AI Engine audit event:", err);
    });

  const refreshed = await rest.loadProviderState(fallbackGeminiKey);
  return serializeAdminProviderState(refreshed);
}

export async function handleAdminTest(
  caller: VerifiedCaller,
  body: Record<string, unknown>,
  rest: SupabaseRest,
  fallbackGeminiKey: string,
) {
  if (!isAdminRole(caller.role) || !(await rest.hasPermission(caller.id, "settings.manage"))) {
    throw new HttpStatusError(403, "Administrator settings permission is required to test the Gemini connection.");
  }

  const current = await rest.loadProviderState(fallbackGeminiKey);
  const draftKey = typeof body.geminiApiKey === "string" ? body.geminiApiKey.trim() : "";
  if (draftKey) {
    const keyErr = validateGeminiApiKeyFormat(draftKey);
    if (keyErr) throw new HttpStatusError(422, keyErr);
  }
  const keyToTest = draftKey || current.geminiApiKey;
  if (!keyToTest) {
    throw new HttpStatusError(422, "Enter or save a Gemini API key before testing.");
  }
  const modelId = String(body.modelId ?? current.geminiModel ?? DEFAULT_GEMINI_PRIMARY_MODEL).trim();
  if (!getGeminiModelSpec(modelId)) {
    throw new HttpStatusError(422, "Choose a supported Gemini model to test.");
  }
  return await testGeminiConnection(keyToTest, modelId);
}
