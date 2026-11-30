import { useEffect, useId, useRef, useState } from "react";
import { Clock, RotateCcw, Save } from "lucide-react";
import { Button } from "../../../components/ui/button";
import { FieldValidationTooltip } from "../../../components/ui/FieldValidationTooltip";
import type { RetentionPolicy } from "./types";

const AUTO_ARCHIVE_PRESETS = [
  { label: "7d", title: "7 days", days: 7 },
  { label: "14d", title: "14 days", days: 14 },
  { label: "30d", title: "30 days (Default)", days: 30 },
  { label: "90d", title: "90 days", days: 90 },
];

const RETENTION_PRESETS = [
  { label: "30d", title: "30 days (Testing)", days: 30 },
  { label: "1y", title: "1 year (365 days)", days: 365 },
  { label: "3y", title: "3 years (1,095 days)", days: 1095 },
  { label: "5y", title: "5 years (Standard LGU)", days: 1825 },
  { label: "10y", title: "10 years (COA financial)", days: 3650 },
];

const NOTICE_PRESETS = [
  { label: "7d", title: "7 days", days: 7 },
  { label: "14d", title: "14 days", days: 14 },
  { label: "30d", title: "30 days", days: 30 },
  { label: "60d", title: "60 days", days: 60 },
];

type DayFieldKey = "auto" | "retention" | "notice";

function formatDayReadout(days: number): string {
  if (days >= 365) {
    const yrs = (days / 365).toFixed(1).replace(/\.0$/, "");
    return `~${yrs} ${yrs === "1" ? "yr" : "yrs"}`;
  }
  if (days >= 60) {
    const mos = (days / 30).toFixed(1).replace(/\.0$/, "");
    return `~${mos} mos`;
  }
  return `${days} ${days === 1 ? "day" : "days"}`;
}

function validateDayString(raw: string, min: number, max: number): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return `Enter ${min.toLocaleString("en-US")}–${max.toLocaleString("en-US")} days.`;
  if (!/^\d+$/.test(trimmed)) return "Whole numbers only.";
  const value = Number(trimmed);
  if (value < min) return `Minimum is ${min.toLocaleString("en-US")} day.`;
  if (value > max) return `Maximum is ${max.toLocaleString("en-US")} days.`;
  return undefined;
}

export function RetentionPolicyCard({
  draft,
  dirty,
  saving,
  syncToken,
  onChange,
  onSave,
  onReset,
}: {
  draft: RetentionPolicy;
  dirty: boolean;
  saving: boolean;
  syncToken: number;
  onChange: (next: RetentionPolicy) => void;
  onSave: () => void;
  onReset: () => void;
}) {
  const autoId = useId();
  const retentionId = useId();
  const noticeId = useId();

  const autoRef = useRef<HTMLInputElement | null>(null);
  const retentionRef = useRef<HTMLInputElement | null>(null);
  const noticeRef = useRef<HTMLInputElement | null>(null);

  // Local string drafts allow freely clearing, backspacing, and typing custom day counts
  const [rawAuto, setRawAuto] = useState(String(draft.project_auto_archive_days));
  const [rawRetention, setRawRetention] = useState(String(draft.archive_retention_days));
  const [rawNotice, setRawNotice] = useState(String(draft.archive_retention_notice_days));

  const [focused, setFocused] = useState<DayFieldKey | null>(null);
  const [transientTip, setTransientTip] = useState<{ field: DayFieldKey; message: string } | null>(
    null,
  );
  const tipTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setRawAuto(String(draft.project_auto_archive_days));
    setRawRetention(String(draft.archive_retention_days));
    setRawNotice(String(draft.archive_retention_notice_days));
    setTransientTip(null);
    // Sync only on external load/reset token changes so typing custom values never snaps back
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncToken]);

  useEffect(
    () => () => {
      if (tipTimerRef.current) window.clearTimeout(tipTimerRef.current);
    },
    [],
  );

  const flashTip = (field: DayFieldKey, message: string) => {
    setTransientTip({ field, message });
    if (tipTimerRef.current) window.clearTimeout(tipTimerRef.current);
    tipTimerRef.current = window.setTimeout(() => setTransientTip(null), 2200);
  };

  const autoError = validateDayString(rawAuto, 1, 3650);
  const retentionError = validateDayString(rawRetention, 1, 7300);
  const noticeError = validateDayString(rawNotice, 1, 365);
  const hasInvalid = Boolean(autoError || retentionError || noticeError);

  const parsedAuto = !autoError ? Number(rawAuto.trim()) : null;
  const parsedRetention = !retentionError ? Number(rawRetention.trim()) : null;
  const parsedNotice = !noticeError ? Number(rawNotice.trim()) : null;

  const noticeExceedsRetention =
    parsedNotice !== null && parsedRetention !== null && parsedNotice >= parsedRetention;

  const isCustomAuto =
    parsedAuto !== null && !AUTO_ARCHIVE_PRESETS.some((p) => p.days === parsedAuto);
  const isCustomRetention =
    parsedRetention !== null && !RETENTION_PRESETS.some((p) => p.days === parsedRetention);
  const isCustomNotice =
    parsedNotice !== null && !NOTICE_PRESETS.some((p) => p.days === parsedNotice);

  const handleDayInput = (
    field: DayFieldKey,
    raw: string,
    maxLen: number,
    min: number,
    max: number,
    setRaw: (val: string) => void,
    policyKey:
      | "project_auto_archive_days"
      | "archive_retention_days"
      | "archive_retention_notice_days",
  ) => {
    if (raw === "") {
      setRaw("");
      return;
    }
    if (/[^\d]/.test(raw)) {
      flashTip(field, "Whole numbers only.");
      const cleaned = raw.replace(/[^\d]/g, "").slice(0, maxLen);
      setRaw(cleaned);
      if (cleaned && !validateDayString(cleaned, min, max)) {
        onChange({ ...draft, [policyKey]: Number(cleaned) });
      }
      return;
    }
    const sliced = raw.slice(0, maxLen);
    setRaw(sliced);
    const err = validateDayString(sliced, min, max);
    if (!err) {
      setTransientTip(null);
      onChange({ ...draft, [policyKey]: Number(sliced) });
    }
  };

  const applyPreset = (
    days: number,
    setRaw: (val: string) => void,
    policyKey:
      | "project_auto_archive_days"
      | "archive_retention_days"
      | "archive_retention_notice_days",
  ) => {
    setRaw(String(days));
    setTransientTip(null);
    onChange({ ...draft, [policyKey]: days });
  };

  const tooltipState = (field: DayFieldKey, err?: string) => {
    if (transientTip?.field === field) return { open: true, message: transientTip.message };
    return { open: focused === field && Boolean(err), message: err };
  };

  return (
    <form
      className="eflow-ret-card eflow-ret-span-12"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (hasInvalid) return;
        onSave();
      }}
    >
      <div className="eflow-ret-card__head">
        <h3 className="eflow-ret-card__title">
          <Clock size={15} aria-hidden="true" />
          Retention Timelines
        </h3>
        <span className="eflow-ret-pill">Custom days supported</span>
      </div>

      <div className="eflow-ret-timelines">
        {/* Column 1: Auto-Archive After Completion */}
        <div className="eflow-ret-field">
          <div className="eflow-ret-field__head">
            <label htmlFor={autoId}>Auto-Archive After Completion</label>
            {isCustomAuto && <span className="eflow-ret-pill eflow-ret-pill--info">Custom</span>}
          </div>
          <div className="eflow-ret-input-wrap">
            <input
              ref={autoRef}
              id={autoId}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              disabled={saving}
              aria-invalid={Boolean(autoError) || undefined}
              value={rawAuto}
              onFocus={() => setFocused("auto")}
              onBlur={() => setFocused((cur) => (cur === "auto" ? null : cur))}
              onChange={(e) =>
                handleDayInput(
                  "auto",
                  e.target.value,
                  4,
                  1,
                  3650,
                  setRawAuto,
                  "project_auto_archive_days",
                )
              }
            />
            <span className="eflow-ret-input-unit">days</span>
            <FieldValidationTooltip
              anchorRef={autoRef}
              message={tooltipState("auto", autoError).message}
              open={tooltipState("auto", autoError).open}
            />
          </div>
          <div className="eflow-ret-presets" role="group" aria-label="Auto-archive presets">
            {AUTO_ARCHIVE_PRESETS.map((preset) => (
              <button
                key={preset.days}
                type="button"
                title={preset.title}
                disabled={saving}
                className={`eflow-ret-preset ${parsedAuto === preset.days ? "is-active" : ""}`}
                onClick={() => applyPreset(preset.days, setRawAuto, "project_auto_archive_days")}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <span className="eflow-ret-field__meta" data-tone={autoError ? "error" : undefined}>
            {autoError
              ? autoError
              : parsedAuto !== null
                ? `1–3,650 d · ${formatDayReadout(parsedAuto)}`
                : "1–3,650 days"}
          </span>
        </div>

        {/* Column 2: Sealed Archive Retention Period */}
        <div className="eflow-ret-field">
          <div className="eflow-ret-field__head">
            <label htmlFor={retentionId}>Sealed Archive Retention</label>
            {isCustomRetention && (
              <span className="eflow-ret-pill eflow-ret-pill--info">Custom</span>
            )}
          </div>
          <div className="eflow-ret-input-wrap">
            <input
              ref={retentionRef}
              id={retentionId}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              disabled={saving}
              aria-invalid={Boolean(retentionError) || undefined}
              value={rawRetention}
              onFocus={() => setFocused("retention")}
              onBlur={() => setFocused((cur) => (cur === "retention" ? null : cur))}
              onChange={(e) =>
                handleDayInput(
                  "retention",
                  e.target.value,
                  4,
                  1,
                  7300,
                  setRawRetention,
                  "archive_retention_days",
                )
              }
            />
            <span className="eflow-ret-input-unit">days</span>
            <FieldValidationTooltip
              anchorRef={retentionRef}
              message={tooltipState("retention", retentionError).message}
              open={tooltipState("retention", retentionError).open}
            />
          </div>
          <div className="eflow-ret-presets" role="group" aria-label="Retention duration presets">
            {RETENTION_PRESETS.map((preset) => (
              <button
                key={preset.days}
                type="button"
                title={preset.title}
                aria-label={preset.title}
                disabled={saving}
                className={`eflow-ret-preset ${parsedRetention === preset.days ? "is-active" : ""}`}
                onClick={() => applyPreset(preset.days, setRawRetention, "archive_retention_days")}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <span className="eflow-ret-field__meta" data-tone={retentionError ? "error" : undefined}>
            {retentionError
              ? retentionError
              : parsedRetention !== null
                ? `1–7,300 d · ${formatDayReadout(parsedRetention)}`
                : "1–7,300 days"}
          </span>
        </div>

        {/* Column 3: Pre-Purge Warning Notice */}
        <div className="eflow-ret-field">
          <div className="eflow-ret-field__head">
            <label htmlFor={noticeId}>Pre-Purge Warning Notice</label>
            {isCustomNotice && <span className="eflow-ret-pill eflow-ret-pill--info">Custom</span>}
          </div>
          <div className="eflow-ret-input-wrap">
            <input
              ref={noticeRef}
              id={noticeId}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              maxLength={3}
              disabled={saving}
              aria-invalid={Boolean(noticeError) || undefined}
              value={rawNotice}
              onFocus={() => setFocused("notice")}
              onBlur={() => setFocused((cur) => (cur === "notice" ? null : cur))}
              onChange={(e) =>
                handleDayInput(
                  "notice",
                  e.target.value,
                  3,
                  1,
                  365,
                  setRawNotice,
                  "archive_retention_notice_days",
                )
              }
            />
            <span className="eflow-ret-input-unit">days</span>
            <FieldValidationTooltip
              anchorRef={noticeRef}
              message={tooltipState("notice", noticeError).message}
              open={tooltipState("notice", noticeError).open}
            />
          </div>
          <div className="eflow-ret-presets" role="group" aria-label="Warning notice presets">
            {NOTICE_PRESETS.map((preset) => (
              <button
                key={preset.days}
                type="button"
                title={preset.title}
                disabled={saving}
                className={`eflow-ret-preset ${parsedNotice === preset.days ? "is-active" : ""}`}
                onClick={() =>
                  applyPreset(preset.days, setRawNotice, "archive_retention_notice_days")
                }
              >
                {preset.label}
              </button>
            ))}
          </div>
          <span
            className="eflow-ret-field__meta"
            data-tone={noticeError ? "error" : noticeExceedsRetention ? "warning" : undefined}
          >
            {noticeError
              ? noticeError
              : noticeExceedsRetention
                ? "Exceeds retention period — alert triggers immediately"
                : "1–365 d before expiry"}
          </span>
        </div>
      </div>

      <div className="eflow-ret-actions">
        <div className="eflow-ret-actions__btns">
          <Button type="submit" size="sm" disabled={saving || !dirty || hasInvalid}>
            <Save size={13} aria-hidden="true" />
            {saving ? "Saving…" : "Save Retention Policy"}
          </Button>
          {dirty && !saving && (
            <Button type="button" variant="outline" size="sm" onClick={onReset}>
              <RotateCcw size={13} aria-hidden="true" />
              Reset
            </Button>
          )}
        </div>
        {dirty ? (
          <span className="eflow-ret-pill eflow-ret-pill--warning">Unsaved changes</span>
        ) : (
          <span className="eflow-ret-pill eflow-ret-pill--positive">Policy active</span>
        )}
      </div>
    </form>
  );
}
