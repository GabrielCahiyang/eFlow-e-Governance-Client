import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockGetSession,
  mockRefreshSession,
  mockFrom,
  mockGetAiEndpointStatus,
} = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockRefreshSession: vi.fn(),
  mockFrom: vi.fn(),
  mockGetAiEndpointStatus: vi.fn(),
}));

vi.mock("../../src/lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: mockGetSession,
      refreshSession: mockRefreshSession,
    },
    from: mockFrom,
  },
}));

vi.mock("../../src/app/shared/controlPanelClient", () => ({
  getAiEndpointStatus: mockGetAiEndpointStatus,
  isAiServiceUnavailableError: (e: unknown) =>
    e instanceof Error && e.name === "AiServiceUnavailableError",
  ControlPanelUnavailableError: class ControlPanelUnavailableError extends Error {},
}));

import {
  AiProviderConfigError,
  AiQuotaExhaustedError,
  AiRateLimitedError,
  AiUpstreamUnavailableError,
  getGeminiCascadeChain,
  invalidateAiProviderConfigCache,
  isLocalUnavailableError,
  isNonRetryableAiError,
  runWithAiProvider,
} from "../../src/app/features/ai/services/geminiEdgeClient";
import { validateGeminiApiKeyDraft } from "../../src/app/features/administration/configuration/aiProviderService";
import { searchNavigation } from "../../src/app/features/navigation/presentationNavigation";

function mockSystemConfigRows(rows: Array<{ key: string; value: string }>) {
  mockFrom.mockReturnValue({
    select: () => ({
      in: () => Promise.resolve({ data: rows, error: null }),
    }),
  });
}

describe("Gemini AI provider routing & quota validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateAiProviderConfigCache();
    mockGetAiEndpointStatus.mockResolvedValue({
      endpoint: "",
      status: "offline",
      message: "offline",
    });
  });

  it("validates Gemini API key format strictly", () => {
    expect(validateGeminiApiKeyDraft("")).toBeUndefined();
    expect(validateGeminiApiKeyDraft("AIzaSyDUMMY1234567890abcdefghijk")).toBeUndefined();
    expect(validateGeminiApiKeyDraft("not-a-valid-key")).toMatch(/start with 'AIza'/i);
    expect(validateGeminiApiKeyDraft("AIzaSyDUMMY 1234567890abcdef")).toMatch(/spaces/i);
    expect(validateGeminiApiKeyDraft("AIza" + "a".repeat(125))).toMatch(/120 characters/i);
  });

  it("marks quota, rate-limit, and API-key errors as non-retryable", () => {
    expect(
      isNonRetryableAiError(
        new AiQuotaExhaustedError({
          code: "GEMINI_QUOTA_EXHAUSTED_RPD",
          message: "Daily quota reached",
        }),
      ),
    ).toBe(true);
    expect(
      isNonRetryableAiError(
        new AiRateLimitedError({
          code: "GEMINI_RATE_LIMITED_RPM",
          message: "Rate limited",
          retryAfterSec: 20,
        }),
      ),
    ).toBe(true);
    expect(
      isNonRetryableAiError(
        new AiProviderConfigError({
          code: "GEMINI_API_KEY_INVALID",
          message: "Invalid key",
        }),
      ),
    ).toBe(true);
    expect(isNonRetryableAiError(new Error("Generic error"))).toBe(false);
  });

  it("routes straight to Gemini Cloud without touching local server when provider=gemini", async () => {
    mockSystemConfigRows([
      { key: "ai_provider", value: "gemini" },
      { key: "ai_gemini_model", value: "gemini-3.5-flash-lite" },
      { key: "ai_gemini_help_model", value: "gemma-4-31b-it" },
      { key: "ai_gemini_quota_cascade", value: "true" },
      { key: "ai_auto_fallback", value: "true" },
      { key: "ai_gemini_key_configured", value: "true" },
    ]);

    const runLocal = vi.fn().mockResolvedValue("local-result");
    const runGemini = vi.fn().mockResolvedValue("gemini-result");

    const out = await runWithAiProvider({ runGemini, runLocal });
    expect(out).toBe("gemini-result");
    expect(runGemini).toHaveBeenCalledTimes(1);
    expect(runLocal).not.toHaveBeenCalled();
  });

  it("fails fast with AiQuotaExhaustedError when Gemini daily usage runs out and local PC is offline", async () => {
    mockSystemConfigRows([
      { key: "ai_provider", value: "gemini" },
      { key: "ai_gemini_model", value: "gemini-3.5-flash-lite" },
      { key: "ai_auto_fallback", value: "true" },
      { key: "ai_gemini_key_configured", value: "true" },
    ]);
    mockGetAiEndpointStatus.mockResolvedValue({
      endpoint: "",
      status: "offline",
      message: "offline",
    });

    const quotaErr = new AiQuotaExhaustedError({
      code: "GEMINI_QUOTA_EXHAUSTED_RPD",
      message: "Gemini AI daily usage limit reached (500/500). Resets 12/02/2026 04:00PM PHT.",
      used: 500,
      limit: 500,
    });
    const runGemini = vi.fn().mockRejectedValue(quotaErr);
    const runLocal = vi.fn().mockResolvedValue("should-not-run");

    await expect(runWithAiProvider({ runGemini, runLocal })).rejects.toThrow(
      AiQuotaExhaustedError,
    );
    expect(runLocal).not.toHaveBeenCalled();
  });

  it("automatically fails over to Local AI when Gemini hits quota AND local server is online", async () => {
    mockSystemConfigRows([
      { key: "ai_provider", value: "gemini" },
      { key: "ai_gemini_model", value: "gemini-3.5-flash-lite" },
      { key: "ai_auto_fallback", value: "true" },
      { key: "ai_gemini_key_configured", value: "true" },
    ]);
    mockGetAiEndpointStatus.mockResolvedValue({
      endpoint: "https://example.trycloudflare.com/controlpanelEflow/api",
      status: "online",
      message: "",
    });

    const runGemini = vi.fn().mockRejectedValue(
      new AiQuotaExhaustedError({
        code: "GEMINI_QUOTA_EXHAUSTED_RPD",
        message: "Daily quota reached",
      }),
    );
    const runLocal = vi.fn().mockResolvedValue("local-fallback-ok");

    const out = await runWithAiProvider({ runGemini, runLocal });
    expect(out).toBe("local-fallback-ok");
    expect(runLocal).toHaveBeenCalledTimes(1);
  });

  it("automatically fails over to Gemini Cloud when provider=local and local server is offline", async () => {
    mockSystemConfigRows([
      { key: "ai_provider", value: "local" },
      { key: "ai_gemini_model", value: "gemini-3.5-flash-lite" },
      { key: "ai_auto_fallback", value: "true" },
      { key: "ai_gemini_key_configured", value: "true" },
    ]);

    const localDown = Object.assign(new Error("Offline"), {
      name: "AiServiceUnavailableError",
    });
    const runLocal = vi.fn().mockRejectedValue(localDown);
    const runGemini = vi.fn().mockResolvedValue("gemini-fallback-ok");

    const out = await runWithAiProvider({ runGemini, runLocal });
    expect(out).toBe("gemini-fallback-ok");
    expect(runGemini).toHaveBeenCalledTimes(1);
    // Pre-check skips runLocal immediately when local is offline (no 5-minute hang!)
    expect(runLocal).not.toHaveBeenCalled();
  });

  it("does NOT fail over to Local AI on 403/422 validation or authorization errors in Gemini mode", async () => {
    mockSystemConfigRows([
      { key: "ai_provider", value: "gemini" },
      { key: "ai_gemini_model", value: "gemini-3.5-flash-lite" },
      { key: "ai_auto_fallback", value: "true" },
      { key: "ai_gemini_key_configured", value: "true" },
    ]);
    mockGetAiEndpointStatus.mockResolvedValue({
      endpoint: "https://example.trycloudflare.com/controlpanelEflow/api",
      status: "online",
      message: "",
    });

    const authErr = Object.assign(new Error("Only an Office Head can run staffing."), {
      status: 403,
    });
    const runGemini = vi.fn().mockRejectedValue(authErr);
    const runLocal = vi.fn().mockResolvedValue("should-never-run");

    await expect(runWithAiProvider({ runGemini, runLocal })).rejects.toThrow(/Office Head/);
    expect(runLocal).not.toHaveBeenCalled();
  });

  it("preserves original AiQuotaExhaustedError when local failover dies mid-request", async () => {
    mockSystemConfigRows([
      { key: "ai_provider", value: "gemini" },
      { key: "ai_gemini_model", value: "gemini-3.5-flash-lite" },
      { key: "ai_auto_fallback", value: "true" },
      { key: "ai_gemini_key_configured", value: "true" },
    ]);
    mockGetAiEndpointStatus.mockResolvedValue({
      endpoint: "https://example.trycloudflare.com/controlpanelEflow/api",
      status: "online",
      message: "",
    });

    const quotaErr = new AiQuotaExhaustedError({
      code: "GEMINI_QUOTA_EXHAUSTED_RPD",
      message: "Daily quota reached",
    });
    const localGateway503 = Object.assign(new Error("Bad gateway"), {
      name: "JobHttpStatusError",
      status: 503,
    });
    expect(isLocalUnavailableError(localGateway503)).toBe(true);

    const runGemini = vi.fn().mockRejectedValue(quotaErr);
    const runLocal = vi.fn().mockRejectedValue(localGateway503);

    await expect(runWithAiProvider({ runGemini, runLocal })).rejects.toThrow(
      AiQuotaExhaustedError,
    );
    expect(runLocal).toHaveBeenCalledWith({ fastFail: true });
  });

  it("keeps frontend cascade chains synchronized with backend Free-Tier buckets", () => {
    expect(getGeminiCascadeChain("gemini-3.5-flash-lite", true)).toEqual([
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
    ]);
    expect(getGeminiCascadeChain("gemma-4-31b-it", true)).toEqual([
      "gemma-4-31b-it",
      "gemma-4-26b-a4b-it",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
    ]);
    expect(getGeminiCascadeChain("gemini-3.8-flash", true)).toEqual([
      "gemini-3.8-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
    ]);
    expect(getGeminiCascadeChain("gemini-3.8-flash", false)).toEqual(["gemini-3.8-flash"]);
    expect(
      new AiUpstreamUnavailableError({
        code: "GEMINI_UPSTREAM_UNAVAILABLE",
        message: "Timeout",
      }).status,
    ).toBe(503);
  });

  it("makes AI Engine searchable for Admin accounts in Global Navigation Search", () => {
    const adminItems = [
      {
        id: "users",
        label: "Admin Center",
        group: "admin-center" as const,
        pages: [
          { label: "People & Accounts" },
          { label: "Roles & Access" },
          { label: "Account Audit" },
          { label: "System & Maintenance" },
          { label: "Backup & Export" },
        ],
      },
    ];
    const results = searchNavigation("AI Engine", adminItems as any, []);
    expect(results.some((r) => r.title === "AI Engine" && r.page === "AI Engine")).toBe(true);
  });
});
