import {
  DEFAULT_GEMINI_HELP_MODEL,
  DEFAULT_GEMINI_PRIMARY_MODEL,
  getPacificQuotaDay,
  maskApiKey,
  resolveValidModelId,
  type AiProviderId,
} from "./models.ts";

export interface EdgeEnv {
  url: string;
  serviceKey: string;
  anonKey: string;
  fallbackGeminiKey: string;
}

export interface VerifiedCaller {
  id: string;
  email: string;
  fullName: string;
  role: string;
  orgId: string | null;
  token: string;
}

export interface UsageRow {
  quota_day_pt: string;
  model_id: string;
  requests_count: number;
  daily_limit: number;
  tokens_in: number;
  tokens_out: number;
  rate_limit_hits: number;
  exhausted_at: string | null;
  reset_at_utc: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  updated_at: string;
}

export interface ProviderState {
  provider: AiProviderId;
  geminiModel: string;
  geminiHelpModel: string;
  quotaCascade: boolean;
  autoFallback: boolean;
  geminiApiKey: string;
  geminiKeyConfigured: boolean;
  geminiKeyMasked: string;
  geminiKeySource: "app_config" | "env" | "none";
  updatedBy: string;
  updatedAt: string;
  localEndpoint: string;
  localStatus: string;
  localHeartbeat: string;
  quotaDayPt: string;
  usageByModel: Record<string, UsageRow>;
}

export class HttpStatusError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly extra?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    code?: string,
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function isAdminRole(role: string | null | undefined): boolean {
  const normalized = (role || "").trim().toLowerCase();
  return normalized === "admin" || normalized === "super_admin";
}

export class SupabaseRest {
  readonly baseUrl: string;
  readonly serviceKey: string;
  readonly anonKey: string;

  constructor(env: EdgeEnv) {
    this.baseUrl = env.url.replace(/\/+$/, "");
    this.serviceKey = env.serviceKey;
    this.anonKey = env.anonKey || env.serviceKey;
  }

  private serviceHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      apikey: this.serviceKey,
      Authorization: `Bearer ${this.serviceKey}`,
      ...extra,
    };
  }

  private callerHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
    return {
      apikey: this.anonKey,
      Authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  async verifyCaller(request: Request): Promise<VerifiedCaller> {
    const authHeader = request.headers.get("Authorization") || "";
    const [scheme, ...rest] = authHeader.trim().split(" ");
    const token = rest.join(" ").trim();
    if (scheme.toLowerCase() !== "bearer" || !token) {
      throw new HttpStatusError(401, "A valid eFlow session is required.", "AUTH_REQUIRED");
    }

    const userRes = await fetch(`${this.baseUrl}/auth/v1/user`, {
      headers: {
        apikey: this.serviceKey,
        Authorization: `Bearer ${token}`,
      },
    });
    if (!userRes.ok) {
      throw new HttpStatusError(401, "Your session expired. Sign in again.", "AUTH_EXPIRED");
    }
    const authUser = (await userRes.json()) as { id?: string; email?: string };
    const userId = String(authUser.id || "").trim();
    if (!userId) {
      throw new HttpStatusError(401, "Your session could not be verified.", "AUTH_INVALID");
    }

    const profiles = await this.serviceGet<
      Array<{
        id: string;
        full_name?: string | null;
        role?: string | null;
        org_id?: string | null;
        is_active?: boolean | null;
        email?: string | null;
      }>
    >(
      `profiles?select=id,full_name,role,org_id,is_active,email&id=eq.${encodeURIComponent(userId)}&limit=1`,
    );
    const profile = profiles[0];
    if (!profile || profile.is_active !== true) {
      throw new HttpStatusError(403, "This eFlow account is inactive.", "ACCOUNT_INACTIVE");
    }

    return {
      id: profile.id,
      email: String(profile.email || authUser.email || ""),
      fullName: String(profile.full_name || profile.email || authUser.email || "User").trim(),
      role: String(profile.role || "member").trim().toLowerCase(),
      orgId: profile.org_id ? String(profile.org_id) : null,
      token,
    };
  }

  async serviceGet<T>(pathAndQuery: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}/rest/v1/${pathAndQuery.replace(/^\/+/, "")}`, {
      headers: this.serviceHeaders(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new HttpStatusError(
        503,
        `Database read failed (${res.status}): ${text.slice(0, 200)}`,
        "DB_READ_FAILED",
      );
    }
    return (await res.json()) as T;
  }

  async callerGet<T>(token: string, pathAndQuery: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}/rest/v1/${pathAndQuery.replace(/^\/+/, "")}`, {
      headers: this.callerHeaders(token),
    });
    if (res.status === 401 || res.status === 403) {
      throw new HttpStatusError(
        res.status,
        "Your eFlow access could not be verified. Sign in again.",
        "ACCESS_DENIED",
      );
    }
    if (!res.ok) {
      throw new HttpStatusError(503, "Visible eFlow records could not be loaded.", "DB_READ_FAILED");
    }
    return (await res.json()) as T;
  }

  async serviceUpsert(
    table: string,
    rows: Record<string, unknown>[],
    onConflict: string,
  ): Promise<void> {
    const res = await fetch(
      `${this.baseUrl}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`,
      {
        method: "POST",
        headers: this.serviceHeaders({
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal",
        }),
        body: JSON.stringify(rows),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new HttpStatusError(
        500,
        `Database write failed (${res.status}): ${text.slice(0, 200)}`,
        "DB_WRITE_FAILED",
      );
    }
  }

  async serviceInsert(table: string, row: Record<string, unknown>): Promise<void> {
    const res = await fetch(`${this.baseUrl}/rest/v1/${table}`, {
      method: "POST",
      headers: this.serviceHeaders({
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      }),
      body: JSON.stringify(row),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new HttpStatusError(
        500,
        `Database insert failed (${res.status}): ${text.slice(0, 200)}`,
        "DB_WRITE_FAILED",
      );
    }
  }

  async callerRpc<T>(
    token: string,
    fnName: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}/rest/v1/rpc/${encodeURIComponent(fnName)}`, {
      method: "POST",
      headers: this.callerHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const status = res.status === 403 || text.includes("42501") ? 403 : res.status >= 400 && res.status < 500 ? res.status : 503;
      throw new HttpStatusError(status, text.slice(0, 260) || `RPC ${fnName} failed.`, "RPC_FAILED");
    }
    const raw = await res.text();
    return (raw ? JSON.parse(raw) : null) as T;
  }

  async serviceRpc<T>(fnName: string, args: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${this.baseUrl}/rest/v1/rpc/${encodeURIComponent(fnName)}`, {
      method: "POST",
      headers: this.serviceHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const status = res.status === 403 || text.includes("42501") ? 403 : res.status >= 400 && res.status < 500 ? res.status : 503;
      throw new HttpStatusError(status, text.slice(0, 260) || `RPC ${fnName} failed.`, "RPC_FAILED");
    }
    const raw = await res.text();
    return (raw ? JSON.parse(raw) : null) as T;
  }

  async hasPermission(userId: string, permission: string): Promise<boolean> {
    try {
      const allowed = await this.serviceRpc<boolean>("has_permission", {
        p_user_id: userId,
        p_permission: permission,
      });
      return allowed === true;
    } catch {
      return false;
    }
  }

  async isOfficeHead(userId: string, orgId: string): Promise<boolean> {
    try {
      const allowed = await this.serviceRpc<boolean>("phase2_is_office_head", {
        p_user: userId,
        p_office: orgId,
      });
      return allowed === true;
    } catch {
      return false;
    }
  }

  async resetUsageForDay(quotaDayPt: string): Promise<number> {
    try {
      const updated = await this.serviceRpc<number>("reset_ai_provider_usage_for_day", {
        p_quota_day_pt: quotaDayPt,
      });
      return Number(updated || 0);
    } catch (err) {
      console.error("[eflow-gemini-ai] Failed to reset usage for day:", err);
      return 0;
    }
  }

  async loadProviderState(fallbackGeminiKey: string): Promise<ProviderState> {
    const quotaDayPt = getPacificQuotaDay();
    const configKeys = [
      "ai_provider",
      "ai_gemini_model",
      "ai_gemini_help_model",
      "ai_gemini_quota_cascade",
      "ai_auto_fallback",
      "ai_gemini_updated_by",
      "ai_gemini_updated_at",
      "ai_endpoint",
      "ai_endpoint_status",
      "ai_endpoint_heartbeat",
    ];
    const [sysRows, appRows, usageRows] = await Promise.all([
      this.serviceGet<Array<{ key: string; value: string | null }>>(
        `system_config?select=key,value&key=in.(${configKeys.join(",")})`,
      ),
      this.serviceGet<Array<{ key: string; value: string | null }>>(
        `app_config?select=key,value&key=eq.gemini_api_key&limit=1`,
      ).catch(() => []),
      this.serviceGet<UsageRow[]>(
        `ai_provider_usage?select=*&quota_day_pt=eq.${encodeURIComponent(quotaDayPt)}`,
      ).catch(() => []),
    ]);

    const sys = new Map<string, string>();
    for (const row of sysRows || []) {
      if (row?.key) sys.set(row.key, String(row.value ?? "").trim());
    }

    const dbKey = String(appRows?.[0]?.value ?? "").trim();
    const envKey = fallbackGeminiKey.trim();
    const geminiApiKey = dbKey || envKey;
    const geminiKeySource: "app_config" | "env" | "none" = dbKey
      ? "app_config"
      : envKey
        ? "env"
        : "none";

    const usageByModel: Record<string, UsageRow> = {};
    for (const row of usageRows || []) {
      if (row?.model_id) usageByModel[row.model_id] = row;
    }

    const rawProvider = sys.get("ai_provider");
    const provider: AiProviderId = rawProvider === "gemini" ? "gemini" : "local";

    return {
      provider,
      geminiModel: resolveValidModelId(sys.get("ai_gemini_model"), DEFAULT_GEMINI_PRIMARY_MODEL),
      geminiHelpModel: resolveValidModelId(
        sys.get("ai_gemini_help_model"),
        DEFAULT_GEMINI_HELP_MODEL,
      ),
      quotaCascade: sys.get("ai_gemini_quota_cascade") !== "false",
      autoFallback: sys.get("ai_auto_fallback") !== "false",
      geminiApiKey,
      geminiKeyConfigured: Boolean(geminiApiKey),
      geminiKeyMasked: maskApiKey(geminiApiKey),
      geminiKeySource,
      updatedBy: sys.get("ai_gemini_updated_by") || "",
      updatedAt: sys.get("ai_gemini_updated_at") || "",
      localEndpoint: sys.get("ai_endpoint") || "",
      localStatus: sys.get("ai_endpoint_status") || "offline",
      localHeartbeat: sys.get("ai_endpoint_heartbeat") || "",
      quotaDayPt,
      usageByModel,
    };
  }

  async recordUsage(params: {
    quotaDayPt: string;
    modelId: string;
    dailyLimit: number;
    requestDelta?: number;
    tokensInDelta?: number;
    tokensOutDelta?: number;
    rateLimitDelta?: number;
    markExhausted?: boolean;
    resetAtUtc?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
  }): Promise<UsageRow | null> {
    try {
      return await this.serviceRpc<UsageRow>("record_ai_provider_usage", {
        p_quota_day_pt: params.quotaDayPt,
        p_model_id: params.modelId,
        p_daily_limit: params.dailyLimit,
        p_request_delta: params.requestDelta ?? 0,
        p_tokens_in_delta: params.tokensInDelta ?? 0,
        p_tokens_out_delta: params.tokensOutDelta ?? 0,
        p_rate_limit_delta: params.rateLimitDelta ?? 0,
        p_mark_exhausted: params.markExhausted ?? false,
        p_reset_at_utc: params.resetAtUtc ?? null,
        p_error_code: params.errorCode ?? null,
        p_error_message: params.errorMessage ?? null,
      });
    } catch {
      return null;
    }
  }
}
