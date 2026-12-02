import { useEffect, useRef, useState } from "react";
import { Building2, Clock3, Globe, Info, MailCheck, Megaphone, RotateCcw } from "lucide-react";
import { useAuth } from "../../../contexts/AuthContext";
import { Button } from "../../../components/ui/button";
import { FeedbackState } from "../../../components/ui/FeedbackState";
import { FieldValidationTooltip } from "../../../components/ui/FieldValidationTooltip";
import { useToast } from "../../../components/ui/Toast";
import { WorkspaceHeader } from "../../../components/ui/workspace";
import {
  formatMinutesDuration,
  SESSION_IDLE_TIMEOUT_MAX_MINUTES,
  SESSION_IDLE_TIMEOUT_MIN_MINUTES,
  SESSION_WARNING_LEAD_MAX_MINUTES,
  SESSION_WARNING_LEAD_MIN_MINUTES,
} from "../../../shared/systemRuntimeConfig";
import {
  MAINTENANCE_BANNER_MAX_CHARS,
  SUPPORT_EMAIL_MAX_CHARS,
  validateMaintenanceBannerMessageInput,
  validateSessionIdleTimeoutInput,
  validateSessionWarningLeadInput,
  validateSupportEmailInput,
} from "./settingsService";
import { useApplicationSettingsForm } from "./useApplicationSettingsForm";
import { requestNavigation } from "../../../shared/navigationGuard";
import {
  fetchSingleSessionEnforcement,
  saveSingleSessionEnforcement,
} from "../../session-security/services/sessionRegistry";

function ApplicationSettingsFormSkeleton() {
  return (
    <div
      className="eflow-admin-bento"
      role="status"
      aria-label="Loading application settings"
    >
      <span className="sr-only">Loading application settings</span>
      {[0, 1, 2, 3].map((slot) => (
        <div key={slot} aria-hidden="true" className="eflow-admin-bento-card eflow-admin-span-6">
          <div className="h-4 w-36 animate-pulse rounded bg-[var(--eflow-subtle)]" />
          <div className="h-9 w-full animate-pulse rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]" />
          <div className="h-9 w-full animate-pulse rounded-lg border border-[var(--eflow-border)] bg-[var(--eflow-subtle)]" />
        </div>
      ))}
    </div>
  );
}

type ValidatedFieldKey =
  | "organization_name"
  | "organization_subtitle"
  | "login_portal_title"
  | "login_portal_subtitle"
  | "support_email"
  | "maintenance_banner_message"
  | "session_idle_timeout_minutes"
  | "session_warning_lead_minutes";

type BoundedTextFieldKey =
  | "organization_name"
  | "organization_subtitle"
  | "login_portal_title"
  | "login_portal_subtitle"
  | "support_email"
  | "maintenance_banner_message";

function counterLevel(length: number, max: number): "max" | "warn" | undefined {
  if (length >= max) return "max";
  if (length >= Math.floor(max * 0.85)) return "warn";
  return undefined;
}

export function ApplicationSettings({ embedded = false }: { embedded?: boolean }) {
  const { user, can } = useAuth();
  return (
    <SettingsForm
      key={user?.id || "unassigned"}
      canManage={can("settings.manage")}
      embedded={embedded}
    />
  );
}

function SettingsForm({ canManage, embedded }: { canManage: boolean; embedded: boolean }) {
  const { toast } = useToast();
  const {
    saved,
    form,
    setForm,
    loading,
    pending,
    error,
    receipt,
    uncertain,
    dirty,
    load,
    save,
    resetDraft,
  } = useApplicationSettingsForm(canManage);

  const wasPendingRef = useRef(false);
  useEffect(() => {
    if (pending) {
      wasPendingRef.current = true;
      return;
    }
    if (!wasPendingRef.current) return;
    wasPendingRef.current = false;
    if (receipt) {
      toast("General settings saved.", "success");
    } else if (error) {
      toast(error, "error");
    }
  }, [pending, receipt, error, toast]);

  const [focusedField, setFocusedField] = useState<ValidatedFieldKey | null>(null);
  const [singleSessionEnabled, setSingleSessionEnabled] = useState<boolean>(true);
  const [singleSessionLoading, setSingleSessionLoading] = useState<boolean>(true);
  const [singleSessionSaving, setSingleSessionSaving] = useState<boolean>(false);

  useEffect(() => {
    let live = true;
    setSingleSessionLoading(true);
    void fetchSingleSessionEnforcement()
      .then((enabled) => {
        if (live) setSingleSessionEnabled(enabled);
      })
      .finally(() => {
        if (live) setSingleSessionLoading(false);
      });
    return () => {
      live = false;
    };
  }, []);

  const handleToggleSingleSession = async (next: boolean) => {
    if (!canManage || singleSessionSaving || singleSessionLoading) return;
    const previous = singleSessionEnabled;
    setSingleSessionEnabled(next);
    setSingleSessionSaving(true);
    try {
      const saved = await saveSingleSessionEnforcement(next);
      setSingleSessionEnabled(saved);
      toast(
        saved
          ? "One active session per account turned ON."
          : "One active session per account turned OFF.",
        "success",
      );
    } catch (reason) {
      setSingleSessionEnabled(previous);
      toast(
        reason instanceof Error && reason.message
          ? reason.message
          : "Could not update single-session enforcement.",
        "error",
      );
    } finally {
      setSingleSessionSaving(false);
    }
  };
  const [touched, setTouched] = useState<Partial<Record<ValidatedFieldKey, boolean>>>({});
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [transientTip, setTransientTip] = useState<{
    field: ValidatedFieldKey;
    message: string;
  } | null>(null);
  const tipTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (tipTimerRef.current) window.clearTimeout(tipTimerRef.current);
    },
    [],
  );

  const flashFieldTip = (field: ValidatedFieldKey, message: string) => {
    setTransientTip({ field, message });
    if (tipTimerRef.current) window.clearTimeout(tipTimerRef.current);
    tipTimerRef.current = window.setTimeout(() => setTransientTip(null), 2400);
  };

  const orgNameRef = useRef<HTMLInputElement | null>(null);
  const orgSubRef = useRef<HTMLInputElement | null>(null);
  const portalTitleRef = useRef<HTMLInputElement | null>(null);
  const portalSubRef = useRef<HTMLInputElement | null>(null);
  const supportEmailRef = useRef<HTMLInputElement | null>(null);
  const maintenanceMessageRef = useRef<HTMLTextAreaElement | null>(null);
  const sessionTimeoutRef = useRef<HTMLInputElement | null>(null);
  const sessionWarningRef = useRef<HTMLInputElement | null>(null);

  const locked = !canManage || pending || uncertain;

  const markTouched = (field: ValidatedFieldKey) => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };

  const handleBoundedTextChange = (
    field: BoundedTextFieldKey,
    raw: string,
    max: number,
    singleLine = false,
  ) => {
    markTouched(field);
    let next = raw;
    if (singleLine && /[\r\n]/.test(next)) {
      next = next.replace(/[\r\n]+/g, " ");
      flashFieldTip(field, "Single-line notice only — line breaks were replaced with spaces.");
    }
    if (next.length > max) {
      next = next.slice(0, max);
      flashFieldTip(field, `Maximum ${max} characters reached.`);
    }
    setForm((prev) => ({ ...prev, [field]: next }));
  };

  const handleBoundedPaste = (
    field: BoundedTextFieldKey,
    event: React.ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>,
    max: number,
    singleLine = false,
  ) => {
    const pasted = event.clipboardData?.getData("text") ?? "";
    if (!pasted) return;
    const target = event.currentTarget;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    const sanitized = singleLine ? pasted.replace(/[\r\n]+/g, " ") : pasted;
    const combined = target.value.slice(0, start) + sanitized + target.value.slice(end);
    const hadLineBreaks = singleLine && /[\r\n]/.test(pasted);
    if (combined.length > max || hadLineBreaks) {
      event.preventDefault();
      markTouched(field);
      const trimmed = combined.slice(0, max);
      setForm((prev) => ({ ...prev, [field]: trimmed }));
      flashFieldTip(
        field,
        combined.length > max
          ? `Pasted text exceeded the ${max}-character limit and was trimmed.`
          : "Single-line notice only — line breaks were replaced with spaces.",
      );
    }
  };

  const handleBoundedKeyDown = (
    field: BoundedTextFieldKey,
    event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
    max: number,
    singleLine = false,
  ) => {
    if (singleLine && event.key === "Enter") {
      event.preventDefault();
      flashFieldTip(field, "Maintenance banner is single-line only.");
      return;
    }
    if (
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      const target = event.currentTarget;
      const selectionLength =
        (target.selectionEnd ?? target.value.length) -
        (target.selectionStart ?? target.value.length);
      if (target.value.length >= max && selectionLength === 0) {
        flashFieldTip(field, `Maximum ${max} characters reached.`);
      }
    }
  };

  const orgNameError = !form.organization_name.trim()
    ? "Organization name is required."
    : form.organization_name.length > 120
      ? "Organization name must be 120 characters or fewer."
      : /[\x00-\x1f\x7f]/.test(form.organization_name)
        ? "Organization name contains unsupported control characters."
        : undefined;

  const orgSubError =
    form.organization_subtitle.length > 160
      ? "Header subtitle must be 160 characters or fewer."
      : /[\x00-\x1f\x7f]/.test(form.organization_subtitle)
        ? "Header subtitle contains unsupported control characters."
        : undefined;

  const portalTitleError = !form.login_portal_title.trim()
    ? "Sign-in organization label is required."
    : form.login_portal_title.length > 120
      ? "Sign-in organization label must be 120 characters or fewer."
      : /[\x00-\x1f\x7f]/.test(form.login_portal_title)
        ? "Sign-in organization label contains unsupported control characters."
        : undefined;

  const portalSubError = !form.login_portal_subtitle.trim()
    ? "Sign-in prompt text is required."
    : form.login_portal_subtitle.length > 160
      ? "Sign-in prompt text must be 160 characters or fewer."
      : /[\x00-\x1f\x7f]/.test(form.login_portal_subtitle)
        ? "Sign-in prompt text contains unsupported control characters."
        : undefined;

  const supportEmailError = validateSupportEmailInput(form.support_email);
  const maintenanceMessageError = validateMaintenanceBannerMessageInput(
    form.maintenance_banner_message,
    form.maintenance_banner_enabled,
  );

  const sessionTimeoutError = validateSessionIdleTimeoutInput(form.session_idle_timeout_minutes);
  const sessionWarningError = validateSessionWarningLeadInput(
    form.session_warning_lead_minutes,
    form.session_idle_timeout_minutes,
  );

  const fieldErrors: Record<ValidatedFieldKey, string | undefined> = {
    organization_name: orgNameError,
    organization_subtitle: orgSubError,
    login_portal_title: portalTitleError,
    login_portal_subtitle: portalSubError,
    support_email: supportEmailError,
    maintenance_banner_message: maintenanceMessageError,
    session_idle_timeout_minutes: sessionTimeoutError,
    session_warning_lead_minutes: sessionWarningError,
  };

  const hasValidationErrors = Object.values(fieldErrors).some(Boolean);
  const shouldShowError = (field: ValidatedFieldKey) =>
    Boolean(fieldErrors[field] && (submitAttempted || touched[field] || focusedField === field));

  const tooltipFor = (field: ValidatedFieldKey): { open: boolean; message?: string } => {
    if (transientTip?.field === field) {
      return { open: true, message: transientTip.message };
    }
    const err = fieldErrors[field];
    return { open: focusedField === field && Boolean(err), message: err };
  };

  const parsedTimeoutMinutes =
    !sessionTimeoutError && /^\d+$/.test(form.session_idle_timeout_minutes.trim())
      ? Number(form.session_idle_timeout_minutes.trim())
      : null;
  const parsedWarningMinutes =
    !sessionWarningError && /^\d+$/.test(form.session_warning_lead_minutes.trim())
      ? Number(form.session_warning_lead_minutes.trim())
      : null;

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitAttempted(true);
    if (hasValidationErrors) {
      const order: [
        ValidatedFieldKey,
        React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>,
      ][] = [
        ["organization_name", orgNameRef],
        ["organization_subtitle", orgSubRef],
        ["login_portal_title", portalTitleRef],
        ["login_portal_subtitle", portalSubRef],
        ["support_email", supportEmailRef],
        ["session_idle_timeout_minutes", sessionTimeoutRef],
        ["session_warning_lead_minutes", sessionWarningRef],
        ["maintenance_banner_message", maintenanceMessageRef],
      ];
      for (const [key, ref] of order) {
        if (fieldErrors[key]) {
          markTouched(key);
          setFocusedField(key);
          ref.current?.focus();
          break;
        }
      }
      return;
    }
    void save();
  };

  const timeoutBadge =
    parsedTimeoutMinutes !== null && parsedWarningMinutes !== null
      ? `${formatMinutesDuration(parsedTimeoutMinutes)} · ${parsedWarningMinutes}m warn`
      : "Invalid";

  return (
    <div className="eflow-admin-configuration">
      {!embedded && (
        <WorkspaceHeader
          title="General settings"
          description="Organization branding, sign-in label, support contact, maintenance notice, deadlines, and session timeout."
        />
      )}
      {loading ? (
        <ApplicationSettingsFormSkeleton />
      ) : (
        <>
          {error && (
            <FeedbackState tone="error" title="Could not update settings">
              {error}
            </FeedbackState>
          )}
          {receipt && (
            <FeedbackState tone="success" title="Settings updated">
              {receipt}
            </FeedbackState>
          )}
          {!saved ? (
            <div className="eflow-admin-bento-card space-y-3">
              <p className="text-sm text-[var(--eflow-text-muted)]">
                Organization settings could not be loaded.
              </p>
              <div>
                <Button variant="outline" onClick={() => void load()}>
                  Retry settings
                </Button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} noValidate className="eflow-admin-bento">
              {/* Row 1, Card 1 (6 cols): System Branding */}
              <section className="eflow-admin-bento-card eflow-admin-span-6">
                <div className="eflow-admin-bento-card__head">
                  <h2 className="eflow-admin-bento-card__title">
                    <Building2 size={15} aria-hidden="true" />
                    System Branding
                  </h2>
                  <span className="eflow-admin-bento-pill">Nav &amp; PDF Exports</span>
                </div>

                <div className="eflow-admin-bento-fields">
                  <label className="eflow-admin-bento-field">
                    Organization Name
                    <input
                      ref={orgNameRef}
                      maxLength={120}
                      required
                      disabled={locked}
                      aria-invalid={shouldShowError("organization_name") || undefined}
                      className={
                        shouldShowError("organization_name") ? "eflow-field-invalid" : undefined
                      }
                      value={form.organization_name}
                      onFocus={() => setFocusedField("organization_name")}
                      onBlur={() => {
                        markTouched("organization_name");
                        setFocusedField((cur) => (cur === "organization_name" ? null : cur));
                      }}
                      onPaste={(e) => handleBoundedPaste("organization_name", e, 120)}
                      onKeyDown={(e) => handleBoundedKeyDown("organization_name", e, 120)}
                      onChange={(e) =>
                        handleBoundedTextChange("organization_name", e.target.value, 120)
                      }
                    />
                    <FieldValidationTooltip
                      anchorRef={orgNameRef}
                      message={tooltipFor("organization_name").message}
                      open={tooltipFor("organization_name").open}
                    />
                    <div className="eflow-bounded-meta">
                      <span
                        className="eflow-bounded-meta__hint"
                        data-tone={shouldShowError("organization_name") ? "error" : undefined}
                      >
                        {shouldShowError("organization_name")
                          ? fieldErrors.organization_name
                          : "Top bar, PDF report headers & emails"}
                      </span>
                      <span
                        className="eflow-bounded-counter"
                        data-level={counterLevel(form.organization_name.length, 120)}
                      >
                        {form.organization_name.length} / 120
                      </span>
                    </div>
                  </label>

                  <label className="eflow-admin-bento-field">
                    Header Subtitle
                    <input
                      ref={orgSubRef}
                      maxLength={160}
                      disabled={locked}
                      aria-invalid={shouldShowError("organization_subtitle") || undefined}
                      className={
                        shouldShowError("organization_subtitle") ? "eflow-field-invalid" : undefined
                      }
                      placeholder="e.g., Investment Promotion & Economic Development Office"
                      value={form.organization_subtitle}
                      onFocus={() => setFocusedField("organization_subtitle")}
                      onBlur={() => {
                        markTouched("organization_subtitle");
                        setFocusedField((cur) => (cur === "organization_subtitle" ? null : cur));
                      }}
                      onPaste={(e) => handleBoundedPaste("organization_subtitle", e, 160)}
                      onKeyDown={(e) => handleBoundedKeyDown("organization_subtitle", e, 160)}
                      onChange={(e) =>
                        handleBoundedTextChange("organization_subtitle", e.target.value, 160)
                      }
                    />
                    <FieldValidationTooltip
                      anchorRef={orgSubRef}
                      message={tooltipFor("organization_subtitle").message}
                      open={tooltipFor("organization_subtitle").open}
                    />
                    <div className="eflow-bounded-meta">
                      <span
                        className="eflow-bounded-meta__hint"
                        data-tone={shouldShowError("organization_subtitle") ? "error" : undefined}
                      >
                        {shouldShowError("organization_subtitle")
                          ? fieldErrors.organization_subtitle
                          : "Optional PDF report & email subtitle"}
                      </span>
                      <span
                        className="eflow-bounded-counter"
                        data-level={counterLevel(form.organization_subtitle.length, 160)}
                      >
                        {form.organization_subtitle.length} / 160
                      </span>
                    </div>
                  </label>
                </div>
              </section>

              {/* Row 1, Card 2 (6 cols): Sign-In Screen */}
              <section className="eflow-admin-bento-card eflow-admin-span-6">
                <div className="eflow-admin-bento-card__head">
                  <h2 className="eflow-admin-bento-card__title">
                    <Globe size={15} aria-hidden="true" />
                    Sign-In Screen
                  </h2>
                  <span className="eflow-admin-bento-pill">Public Portal</span>
                </div>

                <div className="eflow-admin-bento-fields">
                  <label className="eflow-admin-bento-field">
                    Sign-in Organization Label
                    <input
                      ref={portalTitleRef}
                      maxLength={120}
                      required
                      disabled={locked}
                      aria-invalid={shouldShowError("login_portal_title") || undefined}
                      className={
                        shouldShowError("login_portal_title") ? "eflow-field-invalid" : undefined
                      }
                      placeholder="LEDIPO"
                      value={form.login_portal_title}
                      onFocus={() => setFocusedField("login_portal_title")}
                      onBlur={() => {
                        markTouched("login_portal_title");
                        setFocusedField((cur) => (cur === "login_portal_title" ? null : cur));
                      }}
                      onPaste={(e) => handleBoundedPaste("login_portal_title", e, 120)}
                      onKeyDown={(e) => handleBoundedKeyDown("login_portal_title", e, 120)}
                      onChange={(e) =>
                        handleBoundedTextChange("login_portal_title", e.target.value, 120)
                      }
                    />
                    <FieldValidationTooltip
                      anchorRef={portalTitleRef}
                      message={tooltipFor("login_portal_title").message}
                      open={tooltipFor("login_portal_title").open}
                    />
                    <div className="eflow-bounded-meta">
                      <span
                        className="eflow-bounded-meta__hint"
                        data-tone={shouldShowError("login_portal_title") ? "error" : undefined}
                      >
                        {shouldShowError("login_portal_title")
                          ? fieldErrors.login_portal_title
                          : "Shown next to the eFlow logo"}
                      </span>
                      <span
                        className="eflow-bounded-counter"
                        data-level={counterLevel(form.login_portal_title.length, 120)}
                      >
                        {form.login_portal_title.length} / 120
                      </span>
                    </div>
                  </label>

                  <label className="eflow-admin-bento-field">
                    Sign-in Prompt Text
                    <input
                      ref={portalSubRef}
                      maxLength={160}
                      required
                      disabled={locked}
                      aria-invalid={shouldShowError("login_portal_subtitle") || undefined}
                      className={
                        shouldShowError("login_portal_subtitle") ? "eflow-field-invalid" : undefined
                      }
                      placeholder="Use your official LEDIPO account."
                      value={form.login_portal_subtitle}
                      onFocus={() => setFocusedField("login_portal_subtitle")}
                      onBlur={() => {
                        markTouched("login_portal_subtitle");
                        setFocusedField((cur) => (cur === "login_portal_subtitle" ? null : cur));
                      }}
                      onPaste={(e) => handleBoundedPaste("login_portal_subtitle", e, 160)}
                      onKeyDown={(e) => handleBoundedKeyDown("login_portal_subtitle", e, 160)}
                      onChange={(e) =>
                        handleBoundedTextChange("login_portal_subtitle", e.target.value, 160)
                      }
                    />
                    <FieldValidationTooltip
                      anchorRef={portalSubRef}
                      message={tooltipFor("login_portal_subtitle").message}
                      open={tooltipFor("login_portal_subtitle").open}
                    />
                    <div className="eflow-bounded-meta">
                      <span
                        className="eflow-bounded-meta__hint"
                        data-tone={shouldShowError("login_portal_subtitle") ? "error" : undefined}
                      >
                        {shouldShowError("login_portal_subtitle")
                          ? fieldErrors.login_portal_subtitle
                          : "Shown below Sign in heading"}
                      </span>
                      <span
                        className="eflow-bounded-counter"
                        data-level={counterLevel(form.login_portal_subtitle.length, 160)}
                      >
                        {form.login_portal_subtitle.length} / 160
                      </span>
                    </div>
                  </label>
                </div>
              </section>

              {/* Row 2, Card 3 (6 cols): Accounts & Deadlines */}
              <section className="eflow-admin-bento-card eflow-admin-span-6">
                <div className="eflow-admin-bento-card__head">
                  <h2 className="eflow-admin-bento-card__title">
                    <MailCheck size={15} aria-hidden="true" />
                    Accounts &amp; Deadlines
                  </h2>
                </div>

                <div className="eflow-admin-bento-2col">
                  <label className="eflow-admin-bento-field">
                    Activation Link Expiry
                    <select
                      disabled={locked}
                      value={form.activation_expiry_hours}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          activation_expiry_hours: e.target.value as "24" | "72" | "168",
                        })
                      }
                    >
                      <option value="24">24 hours</option>
                      <option value="72">3 days (72 hours)</option>
                      <option value="168">7 days (168 hours)</option>
                    </select>
                  </label>

                  <label className="eflow-admin-bento-field">
                    “Due soon” Warning Window
                    <select
                      disabled={locked}
                      value={form.due_soon_days}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          due_soon_days: e.target.value as "1" | "2" | "3" | "5" | "7",
                        })
                      }
                    >
                      <option value="1">1 day before due date</option>
                      <option value="2">2 days before due date</option>
                      <option value="3">3 days before due date</option>
                      <option value="5">5 days before due date</option>
                      <option value="7">7 days before due date</option>
                    </select>
                  </label>
                </div>

                <label className="eflow-admin-bento-field">
                  Support Email
                  <input
                    ref={supportEmailRef}
                    type="email"
                    autoComplete="email"
                    maxLength={SUPPORT_EMAIL_MAX_CHARS}
                    disabled={locked}
                    aria-invalid={shouldShowError("support_email") || undefined}
                    className={
                      shouldShowError("support_email") ? "eflow-field-invalid" : undefined
                    }
                    placeholder="e.g., support@ledipo.gov.ph"
                    value={form.support_email}
                    onFocus={() => setFocusedField("support_email")}
                    onBlur={() => {
                      markTouched("support_email");
                      setFocusedField((cur) => (cur === "support_email" ? null : cur));
                    }}
                    onPaste={(e) => handleBoundedPaste("support_email", e, SUPPORT_EMAIL_MAX_CHARS)}
                    onKeyDown={(e) =>
                      handleBoundedKeyDown("support_email", e, SUPPORT_EMAIL_MAX_CHARS)
                    }
                    onChange={(e) =>
                      handleBoundedTextChange(
                        "support_email",
                        e.target.value,
                        SUPPORT_EMAIL_MAX_CHARS,
                      )
                    }
                  />
                  <FieldValidationTooltip
                    anchorRef={supportEmailRef}
                    message={tooltipFor("support_email").message}
                    open={tooltipFor("support_email").open}
                  />
                  <div className="eflow-bounded-meta">
                    <span
                      className="eflow-bounded-meta__hint"
                      data-tone={shouldShowError("support_email") ? "error" : undefined}
                    >
                      {shouldShowError("support_email")
                        ? fieldErrors.support_email
                        : "Optional contact email for user assistance"}
                    </span>
                    <span
                      className="eflow-bounded-counter"
                      data-level={counterLevel(form.support_email.length, SUPPORT_EMAIL_MAX_CHARS)}
                    >
                      {form.support_email.length} / {SUPPORT_EMAIL_MAX_CHARS}
                    </span>
                  </div>
                </label>

                <label className="eflow-admin-bento-toggle">
                  <input
                    type="checkbox"
                    disabled={locked}
                    checked={form.default_email_notifications_enabled === "true"}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        default_email_notifications_enabled: e.target.checked ? "true" : "false",
                      })
                    }
                  />
                  <span>Enable email notifications for newly activated accounts</span>
                </label>
              </section>

              {/* Row 2, Card 4 (6 cols): Session Timeout */}
              <section className="eflow-admin-bento-card eflow-admin-span-6">
                <div className="eflow-admin-bento-card__head">
                  <h2 className="eflow-admin-bento-card__title">
                    <Clock3 size={15} aria-hidden="true" />
                    Session Timeout
                  </h2>
                  <span
                    className={`eflow-admin-bento-pill ${
                      parsedTimeoutMinutes === null || parsedWarningMinutes === null
                        ? "eflow-admin-bento-pill--warning"
                        : "eflow-admin-bento-pill--info"
                    }`}
                  >
                    {timeoutBadge}
                  </span>
                </div>

                <div className="eflow-admin-bento-2col">
                  <label className="eflow-admin-bento-field">
                    Auto Sign-out After (minutes)
                    <input
                      ref={sessionTimeoutRef}
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={3}
                      required
                      disabled={locked}
                      placeholder="60"
                      aria-invalid={shouldShowError("session_idle_timeout_minutes") || undefined}
                      className={`eflow-tabular ${
                        shouldShowError("session_idle_timeout_minutes")
                          ? "eflow-field-invalid"
                          : ""
                      }`.trim()}
                      value={form.session_idle_timeout_minutes}
                      onFocus={() => setFocusedField("session_idle_timeout_minutes")}
                      onBlur={() => {
                        markTouched("session_idle_timeout_minutes");
                        setFocusedField((cur) =>
                          cur === "session_idle_timeout_minutes" ? null : cur,
                        );
                      }}
                      onChange={(e) => {
                        markTouched("session_idle_timeout_minutes");
                        if (/[^\d]/.test(e.target.value)) {
                          flashFieldTip("session_idle_timeout_minutes", "Numbers only");
                        }
                        const digitsOnly = e.target.value.replace(/[^\d]/g, "").slice(0, 3);
                        setForm({ ...form, session_idle_timeout_minutes: digitsOnly });
                      }}
                    />
                    <FieldValidationTooltip
                      anchorRef={sessionTimeoutRef}
                      message={tooltipFor("session_idle_timeout_minutes").message}
                      open={tooltipFor("session_idle_timeout_minutes").open}
                    />
                    <div className="eflow-bounded-meta">
                      <span
                        className="eflow-bounded-meta__hint"
                        data-tone={
                          shouldShowError("session_idle_timeout_minutes") ? "error" : undefined
                        }
                      >
                        {shouldShowError("session_idle_timeout_minutes")
                          ? fieldErrors.session_idle_timeout_minutes
                          : `${SESSION_IDLE_TIMEOUT_MIN_MINUTES}–${SESSION_IDLE_TIMEOUT_MAX_MINUTES} min`}
                      </span>
                    </div>
                  </label>

                  <label className="eflow-admin-bento-field">
                    Warning Countdown (minutes)
                    <input
                      ref={sessionWarningRef}
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={2}
                      required
                      disabled={locked}
                      placeholder="5"
                      aria-invalid={shouldShowError("session_warning_lead_minutes") || undefined}
                      className={`eflow-tabular ${
                        shouldShowError("session_warning_lead_minutes")
                          ? "eflow-field-invalid"
                          : ""
                      }`.trim()}
                      value={form.session_warning_lead_minutes}
                      onFocus={() => setFocusedField("session_warning_lead_minutes")}
                      onBlur={() => {
                        markTouched("session_warning_lead_minutes");
                        setFocusedField((cur) =>
                          cur === "session_warning_lead_minutes" ? null : cur,
                        );
                      }}
                      onChange={(e) => {
                        markTouched("session_warning_lead_minutes");
                        if (/[^\d]/.test(e.target.value)) {
                          flashFieldTip("session_warning_lead_minutes", "Numbers only");
                        }
                        const digitsOnly = e.target.value.replace(/[^\d]/g, "").slice(0, 2);
                        setForm({ ...form, session_warning_lead_minutes: digitsOnly });
                      }}
                    />
                    <FieldValidationTooltip
                      anchorRef={sessionWarningRef}
                      message={tooltipFor("session_warning_lead_minutes").message}
                      open={tooltipFor("session_warning_lead_minutes").open}
                    />
                    <div className="eflow-bounded-meta">
                      <span
                        className="eflow-bounded-meta__hint"
                        data-tone={
                          shouldShowError("session_warning_lead_minutes") ? "error" : undefined
                        }
                      >
                        {shouldShowError("session_warning_lead_minutes")
                          ? fieldErrors.session_warning_lead_minutes
                          : `${SESSION_WARNING_LEAD_MIN_MINUTES}–${SESSION_WARNING_LEAD_MAX_MINUTES} min`}
                      </span>
                    </div>
                  </label>
                </div>

                <div className="mt-4 border-t border-[var(--eflow-border)] pt-3.5 space-y-1.5">
                  <label className="eflow-admin-bento-toggle">
                    <input
                      type="checkbox"
                      disabled={!canManage || singleSessionLoading || singleSessionSaving}
                      checked={singleSessionEnabled}
                      onChange={(e) => void handleToggleSingleSession(e.target.checked)}
                    />
                    <span>
                      One active session per account{" "}
                      {singleSessionSaving ? "(Saving…)" : ""}
                    </span>
                  </label>
                  <p className="text-[11.5px] leading-[1.45] text-[var(--eflow-text-muted)]">
                    Applies to all staff accounts (including Admin). Signing in on another browser or
                    device automatically signs out the previous session, explains why, and lets the
                    user report unrecognized sign-ins to Admin.
                  </p>
                </div>
              </section>

              {/* Row 3, Card 5 (12 cols): Maintenance Notice Banner */}
              <section className="eflow-admin-bento-card eflow-admin-span-12">
                <div className="eflow-admin-bento-card__head">
                  <h2 className="eflow-admin-bento-card__title">
                    <Megaphone size={15} aria-hidden="true" />
                    Maintenance Notice Banner
                  </h2>
                  <span
                    className={`eflow-admin-bento-pill ${
                      form.maintenance_banner_enabled === "true"
                        ? "eflow-admin-bento-pill--warning"
                        : ""
                    }`.trim()}
                  >
                    {form.maintenance_banner_enabled === "true" ? "Active" : "Off"}
                  </span>
                </div>

                <div className="eflow-admin-bento-fields">
                  <label className="eflow-admin-bento-toggle">
                    <input
                      type="checkbox"
                      disabled={locked}
                      checked={form.maintenance_banner_enabled === "true"}
                      onChange={(e) => {
                        const enabled = e.target.checked ? "true" : "false";
                        setForm((prev) => ({
                          ...prev,
                          maintenance_banner_enabled: enabled,
                        }));
                        if (enabled === "true" && !form.maintenance_banner_message.trim()) {
                          markTouched("maintenance_banner_message");
                          setFocusedField("maintenance_banner_message");
                          maintenanceMessageRef.current?.focus();
                        }
                      }}
                    />
                    <span>Show maintenance notice banner across active workspaces</span>
                  </label>

                  <label className="eflow-admin-bento-field">
                    Maintenance Notice Message
                    <textarea
                      ref={maintenanceMessageRef}
                      rows={2}
                      maxLength={MAINTENANCE_BANNER_MAX_CHARS}
                      required={form.maintenance_banner_enabled === "true"}
                      disabled={locked}
                      aria-invalid={shouldShowError("maintenance_banner_message") || undefined}
                      className={
                        shouldShowError("maintenance_banner_message")
                          ? "eflow-field-invalid"
                          : undefined
                      }
                      placeholder="e.g., Scheduled system maintenance tonight from 10:00 PM to 11:00 PM PHT."
                      value={form.maintenance_banner_message}
                      onFocus={() => setFocusedField("maintenance_banner_message")}
                      onBlur={() => {
                        markTouched("maintenance_banner_message");
                        setFocusedField((cur) =>
                          cur === "maintenance_banner_message" ? null : cur,
                        );
                      }}
                      onPaste={(e) =>
                        handleBoundedPaste(
                          "maintenance_banner_message",
                          e,
                          MAINTENANCE_BANNER_MAX_CHARS,
                          true,
                        )
                      }
                      onKeyDown={(e) =>
                        handleBoundedKeyDown(
                          "maintenance_banner_message",
                          e,
                          MAINTENANCE_BANNER_MAX_CHARS,
                          true,
                        )
                      }
                      onChange={(e) =>
                        handleBoundedTextChange(
                          "maintenance_banner_message",
                          e.target.value,
                          MAINTENANCE_BANNER_MAX_CHARS,
                          true,
                        )
                      }
                    />
                    <FieldValidationTooltip
                      anchorRef={maintenanceMessageRef}
                      message={tooltipFor("maintenance_banner_message").message}
                      open={tooltipFor("maintenance_banner_message").open}
                    />
                    <div className="eflow-bounded-meta">
                      <span
                        className="eflow-bounded-meta__hint"
                        data-tone={
                          shouldShowError("maintenance_banner_message") ? "error" : undefined
                        }
                      >
                        {shouldShowError("maintenance_banner_message")
                          ? fieldErrors.maintenance_banner_message
                          : "Displayed at the top of signed-in workspaces when enabled (single-line)"}
                      </span>
                      <span
                        className="eflow-bounded-counter"
                        data-level={counterLevel(
                          form.maintenance_banner_message.length,
                          MAINTENANCE_BANNER_MAX_CHARS,
                        )}
                      >
                        {form.maintenance_banner_message.length} / {MAINTENANCE_BANNER_MAX_CHARS}
                      </span>
                    </div>
                  </label>
                </div>
              </section>

              {/* Row 4 (12 cols): Compact Action Bar */}
              <div className="eflow-admin-bento-footer eflow-admin-span-12">
                <div className="eflow-admin-actions">
                  <Button
                    type="submit"
                    disabled={
                      !canManage ||
                      pending ||
                      hasValidationErrors ||
                      (!dirty && !uncertain)
                    }
                  >
                    {pending
                      ? "Saving…"
                      : uncertain
                        ? "Verify settings save"
                        : "Save Settings"}
                  </Button>
                  {!pending && (dirty || uncertain) && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={uncertain}
                      onClick={() => {
                        setSubmitAttempted(false);
                        setTouched({});
                        resetDraft();
                      }}
                    >
                      <RotateCcw size={14} aria-hidden="true" />
                      Reset draft
                    </Button>
                  )}
                  {!pending && !uncertain && (
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => void requestNavigation(() => void load())}
                    >
                      Reload settings
                    </Button>
                  )}
                </div>

                {!canManage ? (
                  <span className="eflow-admin-note">
                    <Info size={14} aria-hidden="true" />
                    <span>Read-only view</span>
                  </span>
                ) : dirty ? (
                  <span className="eflow-admin-bento-pill eflow-admin-bento-pill--warning">
                    Unsaved changes
                  </span>
                ) : (
                  <span className="eflow-admin-bento-pill eflow-admin-bento-pill--positive">
                    All changes saved
                  </span>
                )}
              </div>

              {uncertain && (
                <div className="eflow-admin-span-12">
                  <FeedbackState tone="warning" title="Confirming save">
                    Connection was interrupted while saving. Use Verify settings save to confirm
                    whether the change succeeded.
                  </FeedbackState>
                </div>
              )}
            </form>
          )}
        </>
      )}
    </div>
  );
}
