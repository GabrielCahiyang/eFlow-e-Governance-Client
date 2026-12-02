import { supabase } from "../../../../lib/supabase";
import {
  DEFAULT_SESSION_IDLE_TIMEOUT_MINUTES,
  DEFAULT_SESSION_WARNING_LEAD_MINUTES,
  SESSION_IDLE_TIMEOUT_MAX_MINUTES,
  SESSION_IDLE_TIMEOUT_MIN_MINUTES,
  SESSION_WARNING_LEAD_MAX_MINUTES,
  SESSION_WARNING_LEAD_MIN_MINUTES,
  setRuntimeSystemSettings,
} from "../../../shared/systemRuntimeConfig";

export type PresentationSettings = {
  organization_name: string | null;
  app_version: string | null;
};

export type GeneralSystemSettings = {
  organization_name: string;
  organization_subtitle: string;
  support_email: string;
  activation_expiry_hours: "24" | "72" | "168";
  default_email_notifications_enabled: "true" | "false";
  maintenance_banner_enabled: "true" | "false";
  maintenance_banner_message: string;
  due_soon_days: "1" | "2" | "3" | "5" | "7";
  session_idle_timeout_minutes: string;
  session_warning_lead_minutes: string;
  login_portal_title: string;
  login_portal_subtitle: string;
};

export const SUPPORT_EMAIL_MAX_CHARS = 160;
export const MAINTENANCE_BANNER_MAX_CHARS = 280;

export const DEFAULT_PRESENTATION = {
  organization_name: "LEDIPO",
  app_version: "2.0.0",
};

export const DEFAULT_GENERAL_SETTINGS: GeneralSystemSettings = {
  organization_name: "LEDIPO",
  organization_subtitle: "",
  support_email: "",
  activation_expiry_hours: "24",
  default_email_notifications_enabled: "true",
  maintenance_banner_enabled: "false",
  maintenance_banner_message: "",
  due_soon_days: "3",
  session_idle_timeout_minutes: String(DEFAULT_SESSION_IDLE_TIMEOUT_MINUTES),
  session_warning_lead_minutes: String(DEFAULT_SESSION_WARNING_LEAD_MINUTES),
  login_portal_title: "LEDIPO",
  login_portal_subtitle: "Use your official LEDIPO account.",
};

export const GENERAL_SETTINGS_KEYS = [
  "organization_name",
  "organization_subtitle",
  "support_email",
  "activation_expiry_hours",
  "default_email_notifications_enabled",
  "maintenance_banner_enabled",
  "maintenance_banner_message",
  "due_soon_days",
  "session_idle_timeout_minutes",
  "session_warning_lead_minutes",
  "login_portal_title",
  "login_portal_subtitle",
] as const;

export function validateSupportEmailInput(raw: string): string | undefined {
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return "Support email contains unsupported control characters.";
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > SUPPORT_EMAIL_MAX_CHARS) {
    return `Support email must be ${SUPPORT_EMAIL_MAX_CHARS} characters or fewer.`;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return "Enter a valid support email address (or leave blank).";
  }
  return undefined;
}

export function validateMaintenanceBannerMessageInput(
  raw: string,
  enabled: "true" | "false",
): string | undefined {
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return "Maintenance notice message contains unsupported control characters.";
  }
  if (raw.length > MAINTENANCE_BANNER_MAX_CHARS) {
    return `Maintenance notice message must be ${MAINTENANCE_BANNER_MAX_CHARS} characters or fewer.`;
  }
  if (enabled === "true" && !raw.trim()) {
    return "Enter a maintenance notice message or disable the banner.";
  }
  return undefined;
}

export function validateSessionIdleTimeoutInput(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return `Enter an inactivity timeout between ${SESSION_IDLE_TIMEOUT_MIN_MINUTES} and ${SESSION_IDLE_TIMEOUT_MAX_MINUTES} minutes.`;
  }
  if (!/^\d+$/.test(trimmed)) {
    return "Enter a whole number of minutes (digits only).";
  }
  const value = Number(trimmed);
  if (
    !Number.isInteger(value) ||
    value < SESSION_IDLE_TIMEOUT_MIN_MINUTES ||
    value > SESSION_IDLE_TIMEOUT_MAX_MINUTES
  ) {
    return `Inactivity timeout must be between ${SESSION_IDLE_TIMEOUT_MIN_MINUTES} and ${SESSION_IDLE_TIMEOUT_MAX_MINUTES} minutes (8 hours).`;
  }
  return undefined;
}

export function validateSessionWarningLeadInput(
  raw: string,
  timeoutRaw: string,
): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return `Enter a warning countdown between ${SESSION_WARNING_LEAD_MIN_MINUTES} and ${SESSION_WARNING_LEAD_MAX_MINUTES} minutes.`;
  }
  if (!/^\d+$/.test(trimmed)) {
    return "Enter a whole number of minutes (digits only).";
  }
  const value = Number(trimmed);
  if (
    !Number.isInteger(value) ||
    value < SESSION_WARNING_LEAD_MIN_MINUTES ||
    value > SESSION_WARNING_LEAD_MAX_MINUTES
  ) {
    return `Warning countdown must be between ${SESSION_WARNING_LEAD_MIN_MINUTES} and ${SESSION_WARNING_LEAD_MAX_MINUTES} minutes.`;
  }
  const timeoutTrimmed = timeoutRaw.trim();
  if (/^\d+$/.test(timeoutTrimmed)) {
    const timeoutVal = Number(timeoutTrimmed);
    if (Number.isInteger(timeoutVal) && timeoutVal >= SESSION_IDLE_TIMEOUT_MIN_MINUTES && value >= timeoutVal) {
      return `Warning countdown must be shorter than the ${timeoutVal}-minute inactivity timeout.`;
    }
  }
  return undefined;
}

export class SettingsWriteError extends Error {
  constructor(
    message: string,
    public uncertain: boolean,
  ) {
    super(message);
  }
}

export async function fetchPresentationSettings(): Promise<PresentationSettings> {
  const { data, error } = await supabase
    .from("system_config")
    .select("key,value")
    .in("key", ["organization_name", "app_version"]);
  if (error)
    throw new Error(
      "Application settings could not be loaded. Retry before editing.",
    );
  if (!Array.isArray(data))
    throw new Error("Application settings response could not be verified.");
  const result: PresentationSettings = {
    organization_name: null,
    app_version: null,
  };
  for (const row of data)
    if (["organization_name", "app_version"].includes(row.key)) {
      if (row.value !== null && typeof row.value !== "string")
        throw new Error("Application settings response could not be verified.");
      result[row.key as keyof PresentationSettings] = row.value;
    }
  return result;
}

export function validatePresentationSettings(values: PresentationSettings) {
  if (
    !values.organization_name ||
    values.organization_name.length > 120 ||
    /[\x00-\x1f\x7f]/.test(values.organization_name)
  )
    throw new Error(
      "Organization name must contain 1–120 printable characters.",
    );
  if (
    !values.app_version ||
    !/^[A-Za-z0-9][A-Za-z0-9._+ -]{0,39}$/.test(values.app_version)
  )
    throw new Error(
      "Version must contain 1–40 letters, numbers, spaces, dots, hyphens, underscores or plus signs.",
    );
}

export async function savePresentationSettings(
  request: string,
  expected: PresentationSettings,
  values: PresentationSettings,
): Promise<PresentationSettings> {
  validatePresentationSettings(values);
  const { data, error } = await supabase.rpc("r12_save_presentation_settings", {
    p_request: request,
    p_expected: expected,
    p_values: values,
  });
  if (error)
    throw new SettingsWriteError(
      error.code === "PGRST202"
        ? "Validated settings saving is not installed. Apply the reviewed R12 migration before acceptance."
        : error.message,
      !["22023", "42501", "40001", "PGRST202", "PGRST301"].includes(
        error.code || "",
      ),
    );
  if (
    !data ||
    data.organization_name !== values.organization_name ||
    data.app_version !== values.app_version
  )
    throw new Error(
      "Save result is uncertain. Retry the same request to verify it.",
    );
  window.dispatchEvent(new CustomEvent("eflow-presentation-settings-changed"));
  return data;
}

export const PUBLIC_BRANDING_STORAGE_KEY = "eflow.public_branding.v1";

export type LoginBrandingSettings = {
  login_portal_title: string;
  login_portal_subtitle: string;
};

export const DEFAULT_LOGIN_BRANDING: LoginBrandingSettings = {
  login_portal_title: DEFAULT_PRESENTATION.organization_name,
  login_portal_subtitle: "Use your official LEDIPO account.",
};

function cacheLoginBranding(values: LoginBrandingSettings) {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(
        PUBLIC_BRANDING_STORAGE_KEY,
        JSON.stringify({
          login_portal_title:
            values.login_portal_title.trim() || DEFAULT_LOGIN_BRANDING.login_portal_title,
          login_portal_subtitle:
            values.login_portal_subtitle.trim() || DEFAULT_LOGIN_BRANDING.login_portal_subtitle,
          organization_name:
            values.login_portal_title.trim() || DEFAULT_LOGIN_BRANDING.login_portal_title,
          organization_subtitle:
            values.login_portal_subtitle.trim() || DEFAULT_LOGIN_BRANDING.login_portal_subtitle,
        }),
      );
    }
  } catch {
    // Ignore storage write errors in restricted contexts
  }
}

export async function fetchLoginBrandingSettings(): Promise<LoginBrandingSettings> {
  try {
    const { data, error } = await supabase
      .from("system_config")
      .select("key,value")
      .in("key", ["login_portal_title", "login_portal_subtitle"]);
    if (error || !Array.isArray(data) || data.length === 0) {
      return { ...DEFAULT_LOGIN_BRANDING };
    }
    const values = new Map<string, string>();
    for (const row of data) {
      if (row && typeof row.key === "string" && typeof row.value === "string") {
        values.set(row.key, row.value.trim());
      }
    }
    const resolved: LoginBrandingSettings = {
      login_portal_title:
        values.get("login_portal_title") ||
        DEFAULT_LOGIN_BRANDING.login_portal_title,
      login_portal_subtitle:
        values.get("login_portal_subtitle") ||
        DEFAULT_LOGIN_BRANDING.login_portal_subtitle,
    };
    cacheLoginBranding(resolved);
    return resolved;
  } catch {
    return { ...DEFAULT_LOGIN_BRANDING };
  }
}

export function validateLoginBrandingSettings(values: LoginBrandingSettings) {
  if (
    !values.login_portal_title.trim() ||
    values.login_portal_title.length > 120 ||
    /[\x00-\x1f\x7f]/.test(values.login_portal_title)
  ) {
    throw new Error("Sign-in organization label must contain 1–120 printable characters.");
  }
  if (
    !values.login_portal_subtitle.trim() ||
    values.login_portal_subtitle.length > 160 ||
    /[\x00-\x1f\x7f]/.test(values.login_portal_subtitle)
  ) {
    throw new Error("Sign-in prompt text must contain 1–160 printable characters.");
  }
}

export async function saveLoginBrandingSettings(
  values: LoginBrandingSettings,
): Promise<LoginBrandingSettings> {
  validateLoginBrandingSettings(values);
  const normalized: LoginBrandingSettings = {
    login_portal_title: values.login_portal_title.trim(),
    login_portal_subtitle: values.login_portal_subtitle.trim(),
  };
  const { data, error } = await supabase.rpc("save_login_branding_settings", {
    p_title: normalized.login_portal_title,
    p_subtitle: normalized.login_portal_subtitle,
  });
  if (error) {
    throw new SettingsWriteError(
      error.code === "PGRST202"
        ? "Audited login branding RPC is not installed yet."
        : error.message || "Sign-in branding settings could not be saved.",
      !["22023", "42501", "40001", "PGRST202", "PGRST301"].includes(
        error.code || "",
      ),
    );
  }
  const saved = data as Partial<LoginBrandingSettings> | null;
  if (
    !saved ||
    saved.login_portal_title !== normalized.login_portal_title ||
    saved.login_portal_subtitle !== normalized.login_portal_subtitle
  ) {
    throw new Error(
      "Save result is uncertain. Retry the same request to verify it.",
    );
  }
  const resolved: LoginBrandingSettings = {
    login_portal_title: saved.login_portal_title,
    login_portal_subtitle: saved.login_portal_subtitle,
  };
  cacheLoginBranding(resolved);
  window.dispatchEvent(new CustomEvent("eflow-presentation-settings-changed"));
  return resolved;
}

function syncRuntimeFromGeneral(values: GeneralSystemSettings) {
  const timeoutMinutes = Number(values.session_idle_timeout_minutes);
  const warningMinutes = Number(values.session_warning_lead_minutes);
  setRuntimeSystemSettings({
    organizationName: values.organization_name || DEFAULT_GENERAL_SETTINGS.organization_name,
    organizationSubtitle: values.organization_subtitle,
    supportEmail: values.support_email,
    dueSoonDays: Number(values.due_soon_days) || 3,
    maintenanceBannerEnabled: values.maintenance_banner_enabled === "true",
    maintenanceBannerMessage: values.maintenance_banner_message,
    sessionIdleTimeoutMinutes: Number.isInteger(timeoutMinutes)
      ? timeoutMinutes
      : DEFAULT_SESSION_IDLE_TIMEOUT_MINUTES,
    sessionWarningLeadMinutes: Number.isInteger(warningMinutes)
      ? warningMinutes
      : DEFAULT_SESSION_WARNING_LEAD_MINUTES,
  });
}

let inFlightGeneralSettings: Promise<GeneralSystemSettings> | null = null;

export function fetchGeneralSystemSettings(): Promise<GeneralSystemSettings> {
  if (inFlightGeneralSettings) return inFlightGeneralSettings;
  const current = (async (): Promise<GeneralSystemSettings> => {
    const { data, error } = await supabase
      .from("system_config")
      .select("key,value")
      .in("key", [...GENERAL_SETTINGS_KEYS]);
    if (error)
      throw new Error(
        "System settings could not be loaded. Retry before editing.",
      );
    if (!Array.isArray(data))
      throw new Error("System settings response could not be verified.");

    const result: GeneralSystemSettings = { ...DEFAULT_GENERAL_SETTINGS };
    for (const row of data) {
      const key = typeof row.key === "string" ? (row.key as keyof GeneralSystemSettings) : null;
      if (!key || !GENERAL_SETTINGS_KEYS.includes(key)) continue;
      if (row.value !== null && typeof row.value !== "string")
        throw new Error("System settings response could not be verified.");
      const val = row.value ?? "";
      if (key === "activation_expiry_hours") {
        if (val === "24" || val === "72" || val === "168") result.activation_expiry_hours = val;
      } else if (key === "default_email_notifications_enabled" || key === "maintenance_banner_enabled") {
        if (val === "true" || val === "false") result[key] = val;
      } else if (key === "due_soon_days") {
        if (val === "1" || val === "2" || val === "3" || val === "5" || val === "7") result.due_soon_days = val;
      } else if (key === "session_idle_timeout_minutes") {
        if (!validateSessionIdleTimeoutInput(val)) result.session_idle_timeout_minutes = String(Number(val.trim()));
      } else if (key === "session_warning_lead_minutes") {
        if (/^\d+$/.test(val.trim())) {
          const parsed = Number(val.trim());
          if (parsed >= SESSION_WARNING_LEAD_MIN_MINUTES && parsed <= SESSION_WARNING_LEAD_MAX_MINUTES) {
            result.session_warning_lead_minutes = String(parsed);
          }
        }
      } else if (key === "organization_name") {
        result.organization_name = val || DEFAULT_GENERAL_SETTINGS.organization_name;
      } else if (key === "login_portal_title") {
        result.login_portal_title = val.trim() || DEFAULT_GENERAL_SETTINGS.login_portal_title;
      } else if (key === "login_portal_subtitle") {
        result.login_portal_subtitle = val.trim() || DEFAULT_GENERAL_SETTINGS.login_portal_subtitle;
      } else if (key === "organization_subtitle" || key === "support_email" || key === "maintenance_banner_message") {
        result[key] = val;
      }
    }
    syncRuntimeFromGeneral(result);
    cacheLoginBranding({
      login_portal_title: result.login_portal_title,
      login_portal_subtitle: result.login_portal_subtitle,
    });
    return result;
  })().finally(() => {
    if (inFlightGeneralSettings === current) inFlightGeneralSettings = null;
  });
  inFlightGeneralSettings = current;
  return current;
}

export function validateGeneralSystemSettings(values: GeneralSystemSettings) {
  if (
    !values.organization_name.trim() ||
    values.organization_name.length > 120 ||
    /[\x00-\x1f\x7f]/.test(values.organization_name)
  ) {
    throw new Error("Organization name must contain 1–120 printable characters.");
  }
  if (
    values.organization_subtitle.length > 160 ||
    /[\x00-\x1f\x7f]/.test(values.organization_subtitle)
  ) {
    throw new Error("Header subtitle must be at most 160 printable characters.");
  }
  const supportError = validateSupportEmailInput(values.support_email);
  if (supportError) {
    throw new Error(supportError);
  }
  if (!["24", "72", "168"].includes(values.activation_expiry_hours)) {
    throw new Error("Select a valid activation link expiry window.");
  }
  if (!["true", "false"].includes(values.default_email_notifications_enabled)) {
    throw new Error("Invalid default email notifications value.");
  }
  if (!["true", "false"].includes(values.maintenance_banner_enabled)) {
    throw new Error("Invalid maintenance banner toggle value.");
  }
  const bannerError = validateMaintenanceBannerMessageInput(
    values.maintenance_banner_message,
    values.maintenance_banner_enabled,
  );
  if (bannerError) {
    throw new Error(bannerError);
  }
  if (!["1", "2", "3", "5", "7"].includes(values.due_soon_days)) {
    throw new Error("Select a valid due-soon warning window.");
  }
  const timeoutError = validateSessionIdleTimeoutInput(values.session_idle_timeout_minutes);
  if (timeoutError) {
    throw new Error(timeoutError);
  }
  const warningError = validateSessionWarningLeadInput(
    values.session_warning_lead_minutes,
    values.session_idle_timeout_minutes,
  );
  if (warningError) {
    throw new Error(warningError);
  }
  validateLoginBrandingSettings({
    login_portal_title: values.login_portal_title,
    login_portal_subtitle: values.login_portal_subtitle,
  });
}

export async function saveGeneralSystemSettings(
  request: string,
  expected: GeneralSystemSettings,
  values: GeneralSystemSettings,
): Promise<GeneralSystemSettings> {
  validateGeneralSystemSettings(values);
  const { data, error } = await supabase.rpc("save_general_system_settings", {
    p_request: request,
    p_expected: expected,
    p_values: values,
  });
  if (error) {
    throw new SettingsWriteError(
      error.code === "PGRST202"
        ? "General system settings RPC is not installed yet."
        : error.message,
      !["22023", "42501", "40001", "PGRST202", "PGRST301"].includes(
        error.code || "",
      ),
    );
  }
  if (
    !data ||
    GENERAL_SETTINGS_KEYS.some(
      (key) => (data as Record<string, unknown>)[key] !== values[key],
    )
  ) {
    throw new Error(
      "Save result is uncertain. Retry the same request to verify it.",
    );
  }
  const saved = data as GeneralSystemSettings;
  syncRuntimeFromGeneral(saved);
  cacheLoginBranding({
    login_portal_title: saved.login_portal_title,
    login_portal_subtitle: saved.login_portal_subtitle,
  });
  window.dispatchEvent(new CustomEvent("eflow-presentation-settings-changed"));
  return saved;
}
