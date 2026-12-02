import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  KeyRound,
  LogOut,
  MonitorSmartphone,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { FieldValidationTooltip } from "../../../app/components/ui/FieldValidationTooltip";
import {
  formatLogoutTimestamp,
  type LogoutNotice,
} from "../../../app/features/session-security/services/logoutNotice";
import {
  confirmUnrecognizedSignInWithToken,
  reportUnrecognizedSignIn,
} from "../../../app/features/session-security/services/sessionRegistry";

export interface LogoutReasonModalProps {
  notice: LogoutNotice | null;
  isAdminPortal?: boolean;
  onDismiss: () => void;
  onRequestPasswordReset?: () => void;
}

const REPORT_NOTE_MAX_CHARS = 300;

function getToneStyles(notice: LogoutNotice) {
  switch (notice.tone) {
    case "danger":
      return {
        barColor: "#c92a3a",
        iconChipClass: "border-[#f6c5c2] bg-[#fde9e8] text-[#c92a3a]",
        badgeClass: "border-[#f6c5c2] bg-[#fde9e8] text-[#c92a3a]",
        detailIconClass: "text-[#c92a3a]",
      };
    case "warning":
      return {
        barColor: "#9a6309",
        iconChipClass: "border-[#f3dca8] bg-[#fff2d8] text-[#795008]",
        badgeClass: "border-[#f3dca8] bg-[#fff2d8] text-[#795008]",
        detailIconClass: "text-[#00006b]",
      };
    default:
      return {
        barColor: "#00006b",
        iconChipClass: "border-[#c5d4ff] bg-[#e8edff] text-[#00006b]",
        badgeClass: "border-[#c5d4ff] bg-[#e8edff] text-[#00006b]",
        detailIconClass: "text-[#00006b]",
      };
  }
}

function renderReasonIcon(notice: LogoutNotice) {
  switch (notice.reason) {
    case "inactivity":
      return <Clock3 size={20} strokeWidth={2.1} />;
    case "signed_in_elsewhere":
      return <MonitorSmartphone size={20} strokeWidth={2.1} />;
    case "deactivated":
    case "session_expired":
    case "reported_unrecognized":
    case "admin_force_signout":
      return <ShieldAlert size={20} strokeWidth={2.1} />;
    default:
      return <LogOut size={20} strokeWidth={2.1} />;
  }
}

export function LogoutReasonModal({
  notice,
  isAdminPortal = false,
  onDismiss,
  onRequestPasswordReset,
}: LogoutReasonModalProps) {
  const shouldReduceMotion = useReducedMotion();
  const [reportOpen, setReportOpen] = useState(false);
  const [reportNote, setReportNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reported, setReported] = useState(false);
  const [noteTooltip, setNoteTooltip] = useState<string | null>(null);
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const tooltipTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    setReportOpen(false);
    setReportNote("");
    setSubmitting(false);
    setReportError(null);
    setReported(false);
    setNoteTooltip(null);
  }, [notice?.occurredAt, notice?.reason, notice?.incidentId]);

  useEffect(() => {
    return () => {
      window.clearTimeout(tooltipTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) {
        event.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [notice, onDismiss, submitting]);

  const flashNoteTooltip = (message: string) => {
    setNoteTooltip(message);
    window.clearTimeout(tooltipTimerRef.current);
    tooltipTimerRef.current = window.setTimeout(() => setNoteTooltip(null), 3200);
  };

  const handleConfirmItWasMe = () => {
    if (notice?.incidentId && notice?.reportToken) {
      void confirmUnrecognizedSignInWithToken({
        incidentId: notice.incidentId,
        token: notice.reportToken,
      });
    }
    onDismiss();
  };

  const handleSubmitReport = async () => {
    if (!notice?.incidentId || !notice?.reportToken || submitting) return;
    setSubmitting(true);
    setReportError(null);
    try {
      await reportUnrecognizedSignIn({
        incidentId: notice.incidentId,
        token: notice.reportToken,
        note: reportNote.trim(),
      });
      setReported(true);
      setReportOpen(false);
    } catch (reason) {
      setReportError(
        reason instanceof Error && reason.message
          ? reason.message
          : "Could not send your report right now. Contact your System Admin.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoToResetPassword = () => {
    onDismiss();
    onRequestPasswordReset?.();
  };

  const tone = notice ? getToneStyles(notice) : null;
  const formattedTime = notice ? formatLogoutTimestamp(notice.occurredAt) : "";
  const portalLabel = isAdminPortal ? "eFlow Admin" : "eFlow";
  const isDisplaced = notice?.reason === "signed_in_elsewhere";
  const canSubmitTokenReport = Boolean(isDisplaced && notice?.incidentId && notice?.reportToken);
  const noteCount = reportNote.length;
  const noteRatio = noteCount / REPORT_NOTE_MAX_CHARS;
  const noteCounterToneClass =
    noteCount >= REPORT_NOTE_MAX_CHARS
      ? "text-[#c92a3a] font-semibold"
      : noteRatio >= 0.85
        ? "text-[#9a6309] font-medium"
        : "text-[#5e6b85]";

  return (
    <AnimatePresence>
      {notice && tone && (
        <motion.div
          key="logout-reason-backdrop"
          initial={shouldReduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="fixed inset-0 z-[10050] grid place-items-center bg-[#0a1028]/55 p-4 backdrop-blur-[4px]"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget && !submitting) onDismiss();
          }}
        >
          <motion.section
            key="logout-reason-card"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="logout-reason-title"
            aria-describedby="logout-reason-description"
            initial={shouldReduceMotion ? false : { opacity: 0, y: 12, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.98 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="w-full max-w-[488px] overflow-hidden rounded-[14px] border border-[#d6deed] bg-white text-[#161b35] shadow-[0_24px_64px_rgba(10,16,40,0.28)]"
          >
            {/* Top semantic accent bar */}
            <div
              className="h-[3px] w-full"
              style={{ backgroundColor: reported ? "#197a4b" : tone.barColor }}
              aria-hidden="true"
            />

            {reported ? (
              <>
                <div className="px-6 pt-6 pb-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div
                        className="grid h-11 w-11 shrink-0 place-items-center rounded-[10px] border border-[#b7e4cc] bg-[#e9f9f0] text-[#197a4b]"
                        aria-hidden="true"
                      >
                        <CheckCircle2 size={20} strokeWidth={2.1} />
                      </div>
                      <div className="flex flex-col gap-1">
                        <span className="inline-flex w-fit items-center rounded-[6px] border border-[#b7e4cc] bg-[#e9f9f0] px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.07em] text-[#197a4b]">
                          Reported to Admin
                        </span>
                        <span className="text-[11px] font-medium text-[#5e6b85]">
                          {portalLabel}
                          {formattedTime ? ` · ${formattedTime}` : ""}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={onDismiss}
                      aria-label="Close sign-out notice"
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] border border-transparent text-[#5e6b85] transition-colors hover:border-[#d6deed] hover:bg-[#f5f7fc] hover:text-[#161b35] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00006b]"
                    >
                      <X size={16} aria-hidden="true" />
                    </button>
                  </div>

                  <h2
                    id="logout-reason-title"
                    className="mt-4 text-[18px] font-bold leading-snug tracking-[-0.02em] text-[#161b35]"
                  >
                    Admin alerted &amp; all sessions signed out
                  </h2>
                  <p
                    id="logout-reason-description"
                    className="mt-1.5 text-[13px] leading-[1.55] text-[#505c77]"
                  >
                    We alerted your System Admin, logged this incident in Account Audit, and ended
                    every active session on your account.
                  </p>

                  <div className="mt-4 flex items-start gap-3 rounded-[10px] border border-[#f6c5c2] bg-[#fff5f5] px-3.5 py-3">
                    <KeyRound size={17} className="mt-0.5 shrink-0 text-[#c92a3a]" aria-hidden="true" />
                    <p className="text-[12px] leading-[1.5] text-[#505c77]">
                      <strong>Recommended next step:</strong> Reset your password now so the other
                      device cannot sign back in.
                      {notice.supportEmail ? ` You can also reach support at ${notice.supportEmail}.` : ""}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[#e6ecf6] bg-[#f8faff] px-6 py-4">
                  <button
                    type="button"
                    onClick={onDismiss}
                    className="inline-flex h-10 items-center justify-center rounded-[8px] border border-[#d6deed] bg-white px-4 text-[13px] font-semibold text-[#161b35] transition-colors hover:bg-[#f2f5fb]"
                  >
                    Back to sign in
                  </button>
                  {onRequestPasswordReset && (
                    <button
                      type="button"
                      autoFocus
                      onClick={handleGoToResetPassword}
                      className="inline-flex h-10 items-center justify-center gap-1.5 rounded-[8px] bg-[#00006b] px-5 text-[13px] font-semibold text-white shadow-[0_6px_16px_rgba(0,0,107,0.22)] transition-colors hover:bg-[#00004f]"
                    >
                      <KeyRound size={14} aria-hidden="true" />
                      Reset password
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                {/* Main content */}
                <div className="px-6 pt-6 pb-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div
                        className={`grid h-11 w-11 shrink-0 place-items-center rounded-[10px] border ${tone.iconChipClass}`}
                        aria-hidden="true"
                      >
                        {renderReasonIcon(notice)}
                      </div>
                      <div className="flex flex-col gap-1">
                        <span
                          className={`inline-flex w-fit items-center rounded-[6px] border px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.07em] ${tone.badgeClass}`}
                        >
                          {notice.badge}
                        </span>
                        <span className="text-[11px] font-medium tabular-nums text-[#5e6b85]">
                          {portalLabel}
                          {formattedTime ? ` · ${formattedTime}` : ""}
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={submitting}
                      onClick={onDismiss}
                      aria-label="Close sign-out notice"
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] border border-transparent text-[#5e6b85] transition-colors hover:border-[#d6deed] hover:bg-[#f5f7fc] hover:text-[#161b35] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00006b] disabled:opacity-50"
                    >
                      <X size={16} aria-hidden="true" />
                    </button>
                  </div>

                  <h2
                    id="logout-reason-title"
                    className="mt-4 text-[18px] font-bold leading-snug tracking-[-0.02em] text-[#161b35]"
                  >
                    {notice.title}
                  </h2>
                  <p
                    id="logout-reason-description"
                    className="mt-1.5 text-[13px] leading-[1.55] text-[#505c77]"
                  >
                    {notice.message}
                  </p>

                  {isDisplaced && (notice.newDevice || formattedTime) && (
                    <div className="mt-3.5 rounded-[10px] border border-[#e2e8f4] bg-[#f8faff] px-3.5 py-2.5 text-[12px] text-[#33415c]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-[#5e6b85]">New sign-in</span>
                        <strong className="font-semibold text-[#161b35]">
                          {notice.newDevice || "Another browser or device"}
                        </strong>
                      </div>
                      {formattedTime && (
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <span className="font-medium text-[#5e6b85]">Time (PHT)</span>
                          <span className="tabular-nums font-medium text-[#161b35]">
                            {formattedTime}
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {notice.detail && (
                    <div className="mt-3.5 flex items-start gap-3 rounded-[10px] border border-[#d6deed] bg-[#f5f7fc] px-3.5 py-3">
                      {notice.tone === "danger" ? (
                        <ShieldAlert
                          size={17}
                          className={`mt-0.5 shrink-0 ${tone.detailIconClass}`}
                          aria-hidden="true"
                        />
                      ) : (
                        <ShieldCheck
                          size={17}
                          className={`mt-0.5 shrink-0 ${tone.detailIconClass}`}
                          aria-hidden="true"
                        />
                      )}
                      <p className="text-[12px] leading-[1.5] text-[#505c77]">
                        {notice.detail}
                        {isDisplaced && !canSubmitTokenReport && notice.supportEmail
                          ? ` Contact your System Admin at ${notice.supportEmail}.`
                          : ""}
                      </p>
                    </div>
                  )}

                  {/* Inline "This wasn't me — Report to Admin" note composer */}
                  {canSubmitTokenReport && reportOpen && (
                    <div className="mt-4 space-y-2 rounded-[10px] border border-[#f6c5c2] bg-[#fff8f8] p-3.5">
                      <label
                        htmlFor="unrecognized-signin-note"
                        className="block text-[12px] font-semibold text-[#8c1d28]"
                      >
                        Optional details for your Admin
                      </label>
                      <div className="relative">
                        <textarea
                          ref={noteInputRef}
                          id="unrecognized-signin-note"
                          rows={3}
                          maxLength={REPORT_NOTE_MAX_CHARS}
                          disabled={submitting}
                          aria-invalid={Boolean(noteTooltip || reportError) || undefined}
                          placeholder="e.g., I was only using my office desktop and do not have the mobile app open."
                          value={reportNote}
                          onKeyDown={(event) => {
                            if (
                              reportNote.length >= REPORT_NOTE_MAX_CHARS &&
                              event.key.length === 1 &&
                              !event.ctrlKey &&
                              !event.metaKey &&
                              !event.altKey
                            ) {
                              flashNoteTooltip(`Maximum ${REPORT_NOTE_MAX_CHARS} characters reached`);
                            }
                          }}
                          onPaste={(event) => {
                            const pasted = event.clipboardData.getData("text");
                            if (!pasted) return;
                            const target = event.currentTarget;
                            const selected = (target.selectionEnd ?? 0) - (target.selectionStart ?? 0);
                            if (reportNote.length - selected + pasted.length > REPORT_NOTE_MAX_CHARS) {
                              flashNoteTooltip(
                                `Pasted text exceeded the ${REPORT_NOTE_MAX_CHARS}-character limit and was trimmed`,
                              );
                            }
                          }}
                          onChange={(event) => {
                            const next = event.target.value.slice(0, REPORT_NOTE_MAX_CHARS);
                            setReportNote(next);
                            if (reportError) setReportError(null);
                          }}
                          className={`w-full resize-none rounded-[8px] border bg-white px-3 pt-2 pb-6 text-[12.5px] leading-[1.45] text-[#161b35] placeholder:text-[#8692aa] focus:outline-none focus:ring-2 ${
                            noteTooltip || reportError
                              ? "border-[#c92a3a] focus:ring-[#c92a3a]/20"
                              : "border-[#d6deed] focus:border-[#00006b] focus:ring-[#00006b]/15"
                          }`}
                        />
                        <span
                          className={`pointer-events-none absolute right-2.5 bottom-2 text-[11px] tabular-nums ${noteCounterToneClass}`}
                        >
                          {noteCount.toLocaleString("en-PH")} / {REPORT_NOTE_MAX_CHARS.toLocaleString("en-PH")}
                        </span>
                        <FieldValidationTooltip
                          anchorRef={noteInputRef}
                          message={noteTooltip ?? undefined}
                          open={Boolean(noteTooltip)}
                          tone="error"
                        />
                      </div>

                      {reportError && (
                        <div
                          role="alert"
                          className="flex items-start gap-2 rounded-[8px] border border-[#f6c5c2] bg-[#fde9e8] px-2.5 py-2 text-[12px] text-[#9b1c2a]"
                        >
                          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                          <span>{reportError}</span>
                        </div>
                      )}

                      <p className="text-[11.5px] leading-[1.45] text-[#6d3840]">
                        Submitting will alert all active System Admins and sign your account out of
                        every device immediately.
                      </p>
                    </div>
                  )}
                </div>

                {/* Action footer */}
                <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[#e6ecf6] bg-[#f8faff] px-6 py-4">
                  {isDisplaced ? (
                    canSubmitTokenReport ? (
                      reportOpen ? (
                        <>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => {
                              setReportOpen(false);
                              setReportError(null);
                            }}
                            className="inline-flex h-10 items-center justify-center rounded-[8px] border border-[#d6deed] bg-white px-4 text-[13px] font-semibold text-[#161b35] transition-colors hover:bg-[#f2f5fb] disabled:opacity-50"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => void handleSubmitReport()}
                            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-[8px] bg-[#c92a3a] px-4 text-[13px] font-semibold text-white shadow-[0_6px_16px_rgba(201,42,58,0.24)] transition-colors hover:bg-[#a61e2c] disabled:opacity-60"
                          >
                            <ShieldAlert size={14} aria-hidden="true" />
                            {submitting ? "Sending report…" : "Send report & sign out all"}
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setReportOpen(true);
                              window.requestAnimationFrame(() => noteInputRef.current?.focus());
                            }}
                            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-[8px] border border-[#f2b5b1] bg-[#fff3f2] px-4 text-[13px] font-semibold text-[#b42333] transition-colors hover:bg-[#fde4e2]"
                          >
                            <ShieldAlert size={14} aria-hidden="true" />
                            This wasn’t me — Report to Admin
                          </button>
                          <button
                            type="button"
                            autoFocus
                            onClick={handleConfirmItWasMe}
                            className="inline-flex h-10 items-center justify-center rounded-[8px] bg-[#00006b] px-5 text-[13px] font-semibold text-white shadow-[0_6px_16px_rgba(0,0,107,0.22)] transition-colors hover:bg-[#00004f]"
                          >
                            That was me
                          </button>
                        </>
                      )
                    ) : (
                      <>
                        {onRequestPasswordReset && (
                          <button
                            type="button"
                            onClick={handleGoToResetPassword}
                            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-[8px] border border-[#f2b5b1] bg-[#fff3f2] px-4 text-[13px] font-semibold text-[#b42333] transition-colors hover:bg-[#fde4e2]"
                          >
                            <KeyRound size={14} aria-hidden="true" />
                            Reset password
                          </button>
                        )}
                        <button
                          type="button"
                          autoFocus
                          onClick={onDismiss}
                          className="inline-flex h-10 items-center justify-center rounded-[8px] bg-[#00006b] px-5 text-[13px] font-semibold text-white shadow-[0_6px_16px_rgba(0,0,107,0.22)] transition-colors hover:bg-[#00004f]"
                        >
                          Continue to sign in
                        </button>
                      </>
                    )
                  ) : notice.reason === "reported_unrecognized" && onRequestPasswordReset ? (
                    <>
                      <button
                        type="button"
                        onClick={onDismiss}
                        className="inline-flex h-10 items-center justify-center rounded-[8px] border border-[#d6deed] bg-white px-4 text-[13px] font-semibold text-[#161b35] transition-colors hover:bg-[#f2f5fb]"
                      >
                        Back to sign in
                      </button>
                      <button
                        type="button"
                        autoFocus
                        onClick={handleGoToResetPassword}
                        className="inline-flex h-10 items-center justify-center gap-1.5 rounded-[8px] bg-[#00006b] px-5 text-[13px] font-semibold text-white shadow-[0_6px_16px_rgba(0,0,107,0.22)] transition-colors hover:bg-[#00004f]"
                      >
                        <KeyRound size={14} aria-hidden="true" />
                        Reset password
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      autoFocus
                      onClick={onDismiss}
                      className="inline-flex h-10 items-center justify-center rounded-[8px] bg-[#00006b] px-5 text-[13px] font-semibold text-white shadow-[0_6px_16px_rgba(0,0,107,0.22)] transition-colors hover:bg-[#00004f] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00006b]"
                    >
                      {notice.reason === "deactivated" || notice.reason === "admin_force_signout"
                        ? "Understood"
                        : "Continue to sign in"}
                    </button>
                  )}
                </div>
              </>
            )}
          </motion.section>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
