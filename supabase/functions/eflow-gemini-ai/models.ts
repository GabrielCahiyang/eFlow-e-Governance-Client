export type AiProviderId = "local" | "gemini";

export interface GeminiModelSpec {
  id: string;
  displayName: string;
  category: "recommended" | "high_volume" | "high_reasoning";
  rpm: number;
  tpm: number;
  rpd: number;
  inputTokenLimit: number;
  outputTokenLimit: number;
  safeChunkTokens: number;
  supportsSystemInstruction: boolean;
  supportsResponseJsonSchema: boolean;
  isThinkingModel?: boolean;
  lowQuotaWarning: boolean;
  cascadeNext?: string;
  summary: string;
}

export const GEMINI_MODEL_CATALOG: readonly GeminiModelSpec[] = [
  {
    id: "gemini-3.5-flash-lite",
    displayName: "Gemini 3.5 Flash Lite",
    category: "recommended",
    rpm: 15,
    tpm: 250_000,
    rpd: 500,
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 65_536,
    safeChunkTokens: 32_768,
    supportsSystemInstruction: true,
    supportsResponseJsonSchema: true,
    lowQuotaWarning: false,
    cascadeNext: "gemini-3.1-flash-lite",
    summary: "Recommended primary · 500 req/day · 250K TPM · Best for PDFs, decomposition & staffing",
  },
  {
    id: "gemini-3.1-flash-lite",
    displayName: "Gemini 3.1 Flash Lite",
    category: "recommended",
    rpm: 15,
    tpm: 250_000,
    rpd: 500,
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 65_536,
    safeChunkTokens: 32_768,
    supportsSystemInstruction: true,
    supportsResponseJsonSchema: true,
    lowQuotaWarning: false,
    cascadeNext: "gemini-3.5-flash-lite",
    summary: "Recommended Help / Secondary · 500 req/day · Fast (~1–2s) · Separate Free-Tier bucket",
  },
  {
    id: "gemma-4-31b-it",
    displayName: "Gemma 4 31B IT",
    category: "high_volume",
    rpm: 30,
    tpm: 16_000,
    rpd: 14_400,
    inputTokenLimit: 262_144,
    outputTokenLimit: 32_768,
    safeChunkTokens: 10_000,
    supportsSystemInstruction: false,
    supportsResponseJsonSchema: false,
    lowQuotaWarning: false,
    cascadeNext: "gemma-4-26b-a4b-it",
    summary: "High-volume lightweight · 14,400 req/day · 16K TPM · Can experience Free-Tier 503/slowness",
  },
  {
    id: "gemma-4-26b-a4b-it",
    displayName: "Gemma 4 26B A4B IT",
    category: "high_volume",
    rpm: 30,
    tpm: 16_000,
    rpd: 14_400,
    inputTokenLimit: 262_144,
    outputTokenLimit: 32_768,
    safeChunkTokens: 10_000,
    supportsSystemInstruction: false,
    supportsResponseJsonSchema: false,
    lowQuotaWarning: false,
    cascadeNext: "gemini-3.5-flash-lite",
    summary: "High-volume lightweight · 14,400 req/day · 16K TPM · Can experience Free-Tier 503/slowness",
  },
  {
    id: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash",
    category: "high_reasoning",
    rpm: 5,
    tpm: 250_000,
    rpd: 20,
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 65_536,
    safeChunkTokens: 32_768,
    supportsSystemInstruction: true,
    supportsResponseJsonSchema: true,
    isThinkingModel: true,
    lowQuotaWarning: true,
    cascadeNext: "gemini-3.5-flash-lite",
    summary: "High reasoning · Low 20 req/day Free-Tier cap (use sparingly)",
  },
  {
    id: "gemini-3.6-flash",
    displayName: "Gemini 3.6 Flash",
    category: "high_reasoning",
    rpm: 5,
    tpm: 250_000,
    rpd: 20,
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 65_536,
    safeChunkTokens: 32_768,
    supportsSystemInstruction: true,
    supportsResponseJsonSchema: true,
    isThinkingModel: true,
    lowQuotaWarning: true,
    cascadeNext: "gemini-3.5-flash-lite",
    summary: "High reasoning · Low 20 req/day Free-Tier cap (use sparingly)",
  },
  {
    id: "gemini-2.5-flash",
    displayName: "Gemini 2.5 Flash",
    category: "high_reasoning",
    rpm: 5,
    tpm: 250_000,
    rpd: 20,
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 65_536,
    safeChunkTokens: 32_768,
    supportsSystemInstruction: true,
    supportsResponseJsonSchema: true,
    isThinkingModel: true,
    lowQuotaWarning: true,
    cascadeNext: "gemini-3.5-flash-lite",
    summary: "Legacy Flash · Low 20 req/day Free-Tier cap",
  },
  {
    id: "gemini-2.5-flash-lite",
    displayName: "Gemini 2.5 Flash-Lite",
    category: "high_reasoning",
    rpm: 10,
    tpm: 250_000,
    rpd: 20,
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 65_536,
    safeChunkTokens: 32_768,
    supportsSystemInstruction: true,
    supportsResponseJsonSchema: true,
    lowQuotaWarning: true,
    cascadeNext: "gemini-3.5-flash-lite",
    summary: "Legacy Flash-Lite · Low 20 req/day Free-Tier cap",
  },
] as const;

export const DEFAULT_GEMINI_PRIMARY_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_GEMINI_HELP_MODEL = "gemini-3.1-flash-lite";
export const GEMINI_AUDIO_MODEL = "gemini-3.5-flash-lite";

const MODEL_MAP = new Map<string, GeminiModelSpec>(
  GEMINI_MODEL_CATALOG.map((spec) => [spec.id, spec]),
);

export function getGeminiModelSpec(modelId: string | null | undefined): GeminiModelSpec | null {
  if (!modelId) return null;
  return MODEL_MAP.get(modelId.trim()) ?? null;
}

export function resolveValidModelId(
  modelId: string | null | undefined,
  fallback = DEFAULT_GEMINI_PRIMARY_MODEL,
): string {
  const spec = getGeminiModelSpec(modelId);
  return spec ? spec.id : fallback;
}

export function maskApiKey(key: string | null | undefined): string {
  const trimmed = (key || "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function validateGeminiApiKeyFormat(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "Enter a Gemini API key.";
  if (trimmed.length > 120) return "Gemini API key must be 120 characters or fewer.";
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return "Gemini API key cannot contain spaces or control characters.";
  }
  if (!/^AIza[A-Za-z0-9_-]{20,116}$/.test(trimmed)) {
    return "Gemini API keys start with 'AIza' followed by letters, numbers, hyphens, or underscores.";
  }
  return null;
}

const ptDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const ptPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const manilaDateTimeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Manila",
  month: "2-digit",
  day: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
});

/** Returns current Google Gemini quota day (YYYY-MM-DD in America/Los_Angeles). */
export function getPacificQuotaDay(now = new Date()): string {
  return ptDateFormatter.format(now);
}

/**
 * Computes the exact UTC instant of the next midnight in America/Los_Angeles
 * (handles PST UTC-8 and PDT UTC-7 transitions accurately).
 */
export function getNextPacificMidnightUtc(now = new Date()): Date {
  const todayPt = getPacificQuotaDay(now);
  const [y, m, d] = todayPt.split("-").map(Number);
  // Start with a UTC guess near next PT midnight (08:00 UTC is midnight PST, 07:00 UTC is midnight PDT)
  const tomorrowMidnightGuess = Date.UTC(y, m - 1, d + 1, 8, 0, 0);
  // Refine by checking what America/Los_Angeles clock reads at the guess
  for (const offsetHours of [7, 8]) {
    const candidate = new Date(Date.UTC(y, m - 1, d + 1, offsetHours, 0, 0));
    const parts = Object.fromEntries(
      ptPartsFormatter
        .formatToParts(candidate)
        .filter((p) => p.type !== "literal")
        .map((p) => [p.type, p.value]),
    );
    const hour = Number(parts.hour) % 24;
    const minute = Number(parts.minute);
    const candidateDay = `${parts.year}-${parts.month}-${parts.day}`;
    if (candidateDay > todayPt && hour === 0 && minute === 0) {
      return candidate;
    }
  }
  return new Date(tomorrowMidnightGuess);
}

/** Formats an instant into standardized Philippine Time `MM/DD/YYYY, hh:mm AM/PM`. */
export function formatManilaTimestamp(value: Date | string): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (!Number.isFinite(date.valueOf())) return "next daily reset";
  const parts = Object.fromEntries(
    manilaDateTimeFormatter
      .formatToParts(date)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, p.value]),
  );
  const period = String(parts.dayPeriod || "").toUpperCase();
  return `${parts.month}/${parts.day}/${parts.year}, ${parts.hour}:${parts.minute} ${period}`;
}

export function buildCascadeChain(
  primaryModelId: string,
  quotaCascade: boolean,
  estimatedInputTokens = 0,
): string[] {
  const primary = resolveValidModelId(primaryModelId);
  const spec = getGeminiModelSpec(primary)!;
  const chain: string[] = [];

  // Pre-flight TPM protection: Gemma 4 models have a 16K TPM cap.
  // If the input is too large for Gemma 4, upgrade to Flash-Lite (250K TPM) first.
  if (spec.tpm <= 20_000 && estimatedInputTokens > 12_000) {
    chain.push(DEFAULT_GEMINI_PRIMARY_MODEL);
    if (quotaCascade) {
      chain.push("gemini-3.1-flash-lite");
    }
    return [...new Set(chain)];
  }

  chain.push(primary);
  if (quotaCascade) {
    let cursor: GeminiModelSpec | null = spec;
    for (let i = 0; i < 4 && cursor?.cascadeNext; i++) {
      const next = cursor.cascadeNext;
      if (!chain.includes(next)) {
        const nextSpec = getGeminiModelSpec(next);
        if (nextSpec && !(nextSpec.tpm <= 20_000 && estimatedInputTokens > 12_000)) {
          chain.push(next);
        }
      }
      cursor = getGeminiModelSpec(next);
    }
    // Always allow high-volume Gemma users to cascade to Flash-Lite if both Gemma buckets exhaust
    if (spec.category === "high_volume") {
      if (!chain.includes(DEFAULT_GEMINI_PRIMARY_MODEL)) chain.push(DEFAULT_GEMINI_PRIMARY_MODEL);
      if (!chain.includes(DEFAULT_GEMINI_HELP_MODEL)) chain.push(DEFAULT_GEMINI_HELP_MODEL);
    }
  }
  return chain;
}
