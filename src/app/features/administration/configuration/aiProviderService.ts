import {
  invokeGeminiEdge,
  invalidateAiProviderConfigCache,
  type AiProviderId,
} from "../../ai";

export interface GeminiModelCatalogEntry {
  id: string;
  displayName: string;
  category: "recommended" | "high_volume" | "high_reasoning";
  rpm: number;
  tpm: number;
  rpd: number;
  inputTokenLimit: number;
  outputTokenLimit: number;
  lowQuotaWarning: boolean;
  cascadeNext?: string;
  summary: string;
}

export interface GeminiModelUsageEntry {
  modelId: string;
  displayName: string;
  rpm: number;
  tpm: number;
  dailyLimit: number;
  requestsCount: number;
  remaining: number;
  tokensIn: number;
  tokensOut: number;
  rateLimitHits: number;
  exhausted: boolean;
  exhaustedAt: string | null;
  resetAtUtc: string;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  updatedAt: string | null;
}

export interface AdminAiProviderState {
  provider: AiProviderId;
  geminiModel: string;
  geminiHelpModel: string;
  quotaCascade: boolean;
  autoFallback: boolean;
  geminiKeyConfigured: boolean;
  geminiKeyMasked: string;
  geminiKeySource: "app_config" | "env" | "none";
  updatedBy: string;
  updatedAt: string;
  localServer: {
    status: string;
    endpointConfigured: boolean;
    heartbeat: string | null;
  };
  quotaDayPt: string;
  nextResetAtUtc: string;
  nextResetAtManila: string;
  catalog: GeminiModelCatalogEntry[];
  usage: GeminiModelUsageEntry[];
}

export interface AdminAiProviderSavePayload {
  provider: AiProviderId;
  geminiModel: string;
  geminiHelpModel: string;
  quotaCascade: boolean;
  autoFallback: boolean;
  geminiApiKey?: string;
  clearApiKey?: boolean;
}

export interface GeminiConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  modelDisplayName: string;
  code?: string;
  message: string;
  resetAtUtc?: string;
  resetAtManila?: string;
  testedAt: string;
}

export const GEMINI_API_KEY_MAX_LENGTH = 120;

export function validateGeminiApiKeyDraft(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > GEMINI_API_KEY_MAX_LENGTH) {
    return `Gemini API key must be ${GEMINI_API_KEY_MAX_LENGTH} characters or fewer.`;
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return "Gemini API key cannot contain spaces or control characters.";
  }
  if (!/^AIza[A-Za-z0-9_-]{20,116}$/.test(trimmed)) {
    return "Gemini API keys start with 'AIza' followed by letters, numbers, hyphens, or underscores.";
  }
  return undefined;
}

export async function fetchAdminAiProviderState(): Promise<AdminAiProviderState> {
  return invokeGeminiEdge<AdminAiProviderState>("admin_provider_get", {}, { timeoutMs: 20_000 });
}

export async function saveAdminAiProviderState(
  payload: AdminAiProviderSavePayload,
): Promise<AdminAiProviderState> {
  const saved = await invokeGeminiEdge<AdminAiProviderState>(
    "admin_provider_save",
    payload as unknown as Record<string, unknown>,
    { timeoutMs: 25_000 },
  );
  invalidateAiProviderConfigCache();
  return saved;
}

export async function testAdminGeminiConnection(params: {
  modelId: string;
  geminiApiKey?: string;
}): Promise<GeminiConnectionTestResult> {
  return invokeGeminiEdge<GeminiConnectionTestResult>(
    "admin_provider_test",
    {
      modelId: params.modelId,
      ...(params.geminiApiKey?.trim() ? { geminiApiKey: params.geminiApiKey.trim() } : {}),
    },
    { timeoutMs: 25_000 },
  );
}
