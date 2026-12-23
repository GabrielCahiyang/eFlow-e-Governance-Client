import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { AlertCircle, Upload, X } from "lucide-react";
import { BoundedTextarea, BoundedTextInput } from "../../../components/ui/BoundedInput";
import { DateInput } from "../../../components/ui/DateInput";
import { Modal, ModalButton } from "../../../components/ui/Modal";
import { MoneyInput } from "../../../components/ui/MoneyInput";
import { useToast } from "../../../components/ui/Toast";
import { useAuth } from "../../../contexts/AuthContext";
import { getPhilippineCalendarDate, historicalDateError } from "../../../shared/calendarDates";
import { attachmentError } from "../../../shared/fileValidation";
import {
  compressImageWithInfo,
  formatCompressionSummary,
  needsImageCompression,
} from "../../../shared/imageCompression";
import { readableUiError } from "../../../shared/userFacingError";
import { loadOfficeCash } from "../../office-petty-cash/services/officeCash";
import { DEFAULT_PER_RECEIPT_LIMIT, getCurrentFiscalYear } from "../constants";
import { toCents } from "../selectors/subtaskDistribution";
import { fetchBudgetSections } from "../services/budgetSectionService";
import {
  recordAssignmentReceipt,
  submitSubtaskCashClearance,
} from "../services/workCashAssignmentService";
import type { ReceiptItem, WorkCashAssignment } from "../types";
import { peso } from "./budgetUi";

const OVERRIDE_REASON_MIN_LENGTH = 10;
const OVERRIDE_REASON_MAX_LENGTH = 300;

export interface AssignmentReceiptDialogProps {
  assignment: WorkCashAssignment;
  workTitle: string;
  perReceiptLimit?: number;
  allowReceiptLimitOverride?: boolean;
  allowReceiptOverride?: boolean;
  onSaved: () => Promise<void>;
  onClose: () => void;
}

export function AssignmentReceiptDialog({
  assignment,
  workTitle,
  perReceiptLimit,
  allowReceiptLimitOverride,
  allowReceiptOverride,
  onSaved,
  onClose,
}: AssignmentReceiptDialogProps) {
  const { user, userProfile } = useAuth();
  const { toast } = useToast();
  const actor = user?.id ?? "";
  const isOfficeCash = assignment.sourceKind === "office_petty_cash";
  const today = getPhilippineCalendarDate();
  const policyOrgId = assignment.sourceOrgId || userProfile?.org_id || "";
  const overrideReasonId = useId();

  const [loadedPolicy, setLoadedPolicy] = useState<{
    perReceiptLimit?: number;
    allowReceiptLimitOverride?: boolean;
  } | null>(null);

  const hasExplicitLimit =
    typeof perReceiptLimit === "number" &&
    Number.isFinite(perReceiptLimit) &&
    perReceiptLimit > 0;
  const hasExplicitOverride =
    allowReceiptLimitOverride !== undefined || allowReceiptOverride !== undefined;

  useEffect(() => {
    if ((hasExplicitLimit && hasExplicitOverride) || !policyOrgId) return;
    let active = true;
    const loadPolicy = async () => {
      try {
        if (isOfficeCash) {
          const snap = await loadOfficeCash(policyOrgId).catch(() => null);
          if (active && snap) {
            setLoadedPolicy({
              perReceiptLimit: snap.receiptLimit,
              allowReceiptLimitOverride: snap.allowReceiptOverride,
            });
            return;
          }
        }
        const sections = await fetchBudgetSections(
          policyOrgId,
          getCurrentFiscalYear(),
        ).catch(() => null);
        if (
          active &&
          sections &&
          (sections.perReceiptLimit !== undefined ||
            sections.allowReceiptLimitOverride !== undefined)
        ) {
          setLoadedPolicy({
            perReceiptLimit: sections.perReceiptLimit,
            allowReceiptLimitOverride: sections.allowReceiptLimitOverride,
          });
          return;
        }
        if (!isOfficeCash) {
          const snap = await loadOfficeCash(policyOrgId).catch(() => null);
          if (active && snap) {
            setLoadedPolicy({
              perReceiptLimit: snap.receiptLimit,
              allowReceiptLimitOverride: snap.allowReceiptOverride,
            });
          }
        }
      } catch {
        // Keep safe defaults if Office Budget policy cannot be loaded.
      }
    };
    void loadPolicy();
    return () => {
      active = false;
    };
  }, [hasExplicitLimit, hasExplicitOverride, isOfficeCash, policyOrgId]);

  const effectivePerReceiptLimit = hasExplicitLimit
    ? perReceiptLimit!
    : loadedPolicy?.perReceiptLimit !== undefined &&
        Number.isFinite(loadedPolicy.perReceiptLimit) &&
        loadedPolicy.perReceiptLimit > 0
      ? loadedPolicy.perReceiptLimit
      : DEFAULT_PER_RECEIPT_LIMIT;

  const effectiveAllowReceiptOverride = hasExplicitOverride
    ? Boolean(allowReceiptLimitOverride ?? allowReceiptOverride)
    : Boolean(loadedPolicy?.allowReceiptLimitOverride ?? false);

  const maxAllowed =
    !effectiveAllowReceiptOverride && effectivePerReceiptLimit > 0
      ? Math.min(assignment.unspentAmount, effectivePerReceiptLimit)
      : assignment.unspentAmount;

  const [vendor, setVendor] = useState("");
  const [receiptNumber, setReceiptNumber] = useState("");
  const [receiptDate, setReceiptDate] = useState(today);
  const [receiptDateInvalid, setReceiptDateInvalid] = useState(false);
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [overrideReason, setOverrideReason] = useState("");
  const [overrideTouched, setOverrideTouched] = useState(false);
  const [allocationLineId, setAllocationLineId] = useState(
    assignment.fundingLines[0]?.allocationLineId || "",
  );
  const [quantity, setQuantity] = useState("1");
  const [unit, setUnit] = useState("lot");
  const [file, setFile] = useState<File | undefined>();
  const [compressingFile, setCompressingFile] = useState(false);
  const [compressionNote, setCompressionNote] = useState("");
  const canSubmitDirectlyToAccounting = Boolean(
    assignment.subtaskId || assignment.sourceKind === "office_petty_cash",
  );
  const [submitToAccountingNow, setSubmitToAccountingNow] = useState(
    canSubmitDirectlyToAccounting,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receiptRecorded, setReceiptRecorded] = useState(false);
  const inFlight = useRef(false);
  const recordedReceiptId = useRef<string | null>(null);

  useEffect(() => {
    recordedReceiptId.current = null;
    setReceiptRecorded(false);
  }, [assignment.id]);

  const handleClose = () => {
    recordedReceiptId.current = null;
    setReceiptRecorded(false);
    onClose();
  };

  const hasFundingLines = !isOfficeCash && assignment.fundingLines.length > 0;
  const enteredNum = /^\d+(?:\.\d{1,2})?$/.test(amount.trim()) ? Number(amount.trim()) : 0;
  const exceedsPerReceiptLimit =
    effectivePerReceiptLimit > 0 &&
    Number.isFinite(enteredNum) &&
    enteredNum > 0 &&
    toCents(enteredNum) > toCents(effectivePerReceiptLimit);
  const showOverrideField = exceedsPerReceiptLimit && effectiveAllowReceiptOverride;

  const overrideReasonError = useMemo(() => {
    if (!showOverrideField) return "";
    const trimmedOverride = overrideReason.trim();
    if (!trimmedOverride) {
      return `Enter a written override reason explaining why this receipt exceeds the ${peso.format(effectivePerReceiptLimit)} Office Budget limit.`;
    }
    if (trimmedOverride.length < OVERRIDE_REASON_MIN_LENGTH) {
      return `Override reason must be at least ${OVERRIDE_REASON_MIN_LENGTH} characters.`;
    }
    if (trimmedOverride.length > OVERRIDE_REASON_MAX_LENGTH) {
      return `Override reason must be ${OVERRIDE_REASON_MAX_LENGTH} characters or less.`;
    }
    return "";
  }, [showOverrideField, overrideReason, effectivePerReceiptLimit]);

  const validationError = useMemo(() => {
    if (!vendor.trim()) return "Enter the vendor or payee name.";
    if (isOfficeCash && !receiptNumber.trim()) {
      return "Enter the OR / receipt number for office petty cash.";
    }
    if (receiptDateInvalid) {
      return "Enter a valid receipt date in MM/DD/YYYY format.";
    }
    const dateErr = historicalDateError(receiptDate, "Receipt date");
    if (dateErr) return dateErr;
    const trimmed = amount.trim();
    if (!trimmed || !/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
      return "Enter a valid receipt amount up to two decimal places.";
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) {
      return "Enter a receipt amount greater than ₱0.00.";
    }
    if (
      effectivePerReceiptLimit > 0 &&
      toCents(num) > toCents(effectivePerReceiptLimit) &&
      !effectiveAllowReceiptOverride
    ) {
      return isOfficeCash
        ? `Office petty cash receipts cannot exceed the ${peso.format(effectivePerReceiptLimit)} single-receipt limit set in Office Budget.`
        : `Receipt exceeds the ${peso.format(effectivePerReceiptLimit)} single-receipt limit set in Office Budget.`;
    }
    if (toCents(num) > toCents(assignment.unspentAmount)) {
      return `Receipt exceeds the ${peso.format(assignment.unspentAmount)} remaining on this assignment.`;
    }
    if (overrideReasonError) return overrideReasonError;
    if (!description.trim()) return "Describe what was purchased.";
    if (hasFundingLines && !allocationLineId) {
      return "Choose the approved funding account for this expense.";
    }
    if (!file) return "Attach a receipt photo (JPG, PNG, WebP) or PDF.";
    const fileErr = attachmentError([file], {
      extensions: ["jpg", "jpeg", "png", "webp", "pdf"],
    });
    if (fileErr) return fileErr;
    return "";
  }, [
    vendor,
    isOfficeCash,
    receiptNumber,
    receiptDateInvalid,
    receiptDate,
    amount,
    effectivePerReceiptLimit,
    effectiveAllowReceiptOverride,
    assignment.unspentAmount,
    overrideReasonError,
    description,
    hasFundingLines,
    allocationLineId,
    file,
  ]);

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (inFlight.current || busy || !actor) return;
    if (!recordedReceiptId.current) {
      if (showOverrideField) setOverrideTouched(true);
      if (validationError) {
        setError(validationError);
        return;
      }
      if (!file) return;
    }

    const numericAmount = Math.round(Number(amount) * 100) / 100;
    const parsedQty = Number(quantity);
    const safeQty = Number.isFinite(parsedQty) && parsedQty > 0 ? Math.round(parsedQty * 1000) / 1000 : 1;
    const trimmedDesc = description.trim();
    const trimmedOverride = overrideReason.trim();
    const finalDescription =
      showOverrideField && trimmedOverride
        ? (() => {
            const suffix = ` [Override: ${trimmedOverride}]`;
            if (suffix.length >= 300) return suffix.trim().slice(0, 300);
            return `${trimmedDesc.slice(0, Math.max(0, 300 - suffix.length)).trimEnd()}${suffix}`;
          })()
        : trimmedDesc;

    const items: ReceiptItem[] | undefined = hasFundingLines && allocationLineId
      ? [
          {
            id: crypto.randomUUID(),
            allocationLineId,
            quantity: safeQty,
            unit: unit.trim() || "lot",
            particular: trimmedDesc,
            purpose: `${workTitle} — ${finalDescription}`.slice(0, 200),
            amount: numericAmount,
          },
        ]
      : undefined;

    const submitToAccounting = canSubmitDirectlyToAccounting && submitToAccountingNow;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      if (!recordedReceiptId.current) {
        const receiptId = await recordAssignmentReceipt({
          assignment,
          actor,
          vendor: vendor.trim(),
          receiptNumber: receiptNumber.trim() || undefined,
          receiptDate,
          description: finalDescription,
          amount: numericAmount,
          items,
          file: file!,
        });
        recordedReceiptId.current = receiptId || "recorded";
        setReceiptRecorded(true);
      }
      if (submitToAccounting) {
        await submitSubtaskCashClearance({
          taskId: assignment.taskId,
          subtaskId: assignment.subtaskId ?? null,
          note: finalDescription,
        });
      }
      await onSaved();
      toast(
        submitToAccounting ? "Receipts submitted to Accounting." : "Receipt saved.",
        "success",
      );
      handleClose();
    } catch (caught) {
      const msg =
        recordedReceiptId.current && submitToAccounting
          ? readableUiError(
              caught,
              "Receipt saved, but submitting to Accounting failed. Retry to finish submitting.",
              "write",
            )
          : readableUiError(caught, "Could not save this receipt.", "write");
      setError(msg);
      toast(msg, "error");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const leftoverAfterThisReceipt = Math.max(
    0,
    Math.round((assignment.unspentAmount - (Number.isFinite(enteredNum) ? enteredNum : 0)) * 100) / 100,
  );
  const fieldsLocked = busy || compressingFile || receiptRecorded;
  const amountLimitInlineError =
    exceedsPerReceiptLimit && !effectiveAllowReceiptOverride
      ? isOfficeCash
        ? `Exceeds the ${peso.format(effectivePerReceiptLimit)} Office Budget single-receipt limit.`
        : `Exceeds the ${peso.format(effectivePerReceiptLimit)} single-receipt limit set in Office Budget.`
      : undefined;
  const visibleOverrideError =
    overrideTouched || overrideReason.length > 0 ? overrideReasonError || undefined : undefined;

  return (
    <Modal
      isOpen
      title="Submit receipt"
      description={`${workTitle} · ${assignment.sourceLabel}`}
      width="max-w-xl"
      preventClose={busy}
      onClose={handleClose}
      footer={
        <div className="flex items-center justify-end gap-2">
          <ModalButton disabled={busy} onClick={handleClose}>
            Cancel
          </ModalButton>
          <ModalButton
            variant="primary"
            onClick={() => void handleSubmit()}
            disabled={busy || compressingFile || (!receiptRecorded && Boolean(validationError))}
          >
            {compressingFile
              ? "Optimizing image…"
              : busy
                ? "Submitting…"
              : receiptRecorded && canSubmitDirectlyToAccounting && submitToAccountingNow
                ? "Retry submit to Accounting"
                : canSubmitDirectlyToAccounting && submitToAccountingNow
                  ? "Submit to Accounting"
                  : "Save receipt"}
          </ModalButton>
        </div>
      }
    >
      <form id="assignment-receipt-form" onSubmit={handleSubmit} className="space-y-3.5">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 rounded-xl border border-border bg-muted/25 p-3 text-[12px]">
          <div>
            <span className="block text-[11px] text-muted-foreground">Assigned</span>
            <strong className="tabular-nums text-foreground">{peso.format(assignment.amount)}</strong>
          </div>
          <div>
            <span className="block text-[11px] text-muted-foreground">Logged receipts</span>
            <strong className="tabular-nums text-foreground">{peso.format(assignment.recordedSpent)}</strong>
          </div>
          <div>
            <span className="block text-[11px] text-muted-foreground">Remaining</span>
            <strong className="tabular-nums text-primary">{peso.format(assignment.unspentAmount)}</strong>
          </div>
        </div>

        <p className="rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-2 text-[11.5px] text-blue-950">
          This receipt automatically rolls up into{" "}
          <strong>{assignment.sourceLabel}</strong>’s liquidation package so Accounting settles everything in one pass.
          {effectivePerReceiptLimit > 0
            ? effectiveAllowReceiptOverride
              ? ` Office Budget single-receipt limit is ${peso.format(effectivePerReceiptLimit)} (receipts above this amount require a written override reason).`
              : ` Receipts are capped at ${peso.format(effectivePerReceiptLimit)} each per Office Budget policy.`
            : ""}
        </p>

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
          >
            <AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-[12px] font-medium text-foreground">
            <span>Vendor / payee *</span>
            <BoundedTextInput
              type="text"
              required
              maxLength={200}
              disabled={fieldsLocked}
              value={vendor}
              onChange={(e) => setVendor(e.target.value)}
              placeholder="e.g. National Book Store"
              className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[12.5px]"
            />
          </label>

          <label className="grid gap-1 text-[12px] font-medium text-foreground">
            <span>OR / Receipt number {isOfficeCash ? "*" : "(optional)"}</span>
            <BoundedTextInput
              type="text"
              required={isOfficeCash}
              maxLength={100}
              disabled={fieldsLocked}
              value={receiptNumber}
              onChange={(e) => setReceiptNumber(e.target.value)}
              placeholder="e.g. OR-00142"
              className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[12.5px]"
            />
          </label>

          <label className="grid gap-1 text-[12px] font-medium text-foreground">
            <span>Receipt date *</span>
            <DateInput
              aria-label="Receipt date"
              required
              max={today}
              disabled={fieldsLocked}
              value={receiptDate}
              hasError={receiptDateInvalid}
              errorMessage={receiptDateInvalid ? "Enter a valid receipt date in MM/DD/YYYY format." : undefined}
              onInvalidTextChange={setReceiptDateInvalid}
              onChange={(e) => setReceiptDate(e.target.value)}
              className="h-9 rounded-lg text-[12.5px]"
            />
          </label>

          <label className="grid gap-1 text-[12px] font-medium text-foreground">
            <span>Amount (PHP) · max {peso.format(maxAllowed)} *</span>
            <MoneyInput
              required
              value={amount}
              min={0.01}
              max={Math.max(maxAllowed, assignment.unspentAmount)}
              availableMax={maxAllowed}
              showCeilingHint
              externalError={amountLimitInlineError}
              disabled={fieldsLocked}
              onValueChange={(raw) => {
                setAmount(raw);
                setError("");
              }}
              className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[12.5px] tabular-nums"
            />
          </label>
        </div>

        {showOverrideField && (
          <div className="rounded-lg border border-amber-300/80 bg-amber-50/60 p-3">
            <label
              htmlFor={overrideReasonId}
              className="block text-[12px] font-medium text-amber-950"
            >
              Override reason (required above {peso.format(effectivePerReceiptLimit)}) *
            </label>
            <BoundedTextarea
              id={overrideReasonId}
              disabled={fieldsLocked}
              aria-required="true"
              maxLength={OVERRIDE_REASON_MAX_LENGTH}
              value={overrideReason}
              error={visibleOverrideError}
              hint={`Explain why this receipt exceeds the ${peso.format(effectivePerReceiptLimit)} Office Budget single-receipt limit (10–300 characters).`}
              onBlur={() => setOverrideTouched(true)}
              onChange={(e) => {
                setOverrideTouched(true);
                setOverrideReason(e.target.value);
                setError("");
              }}
              rows={2}
              placeholder="e.g. Bulk supply purchase approved by Office Head under a single official receipt."
              className="mt-1 min-h-[64px] w-full rounded-lg border border-amber-300 bg-background px-3 py-2 text-[12.5px]"
            />
          </div>
        )}

        <label className="grid gap-1 text-[12px] font-medium text-foreground">
          <span>What was purchased *</span>
          <BoundedTextInput
            type="text"
            required
            maxLength={300}
            disabled={fieldsLocked}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="e.g. Bond paper, ink cartridge, transport fare"
            className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[12.5px]"
          />
        </label>

        {hasFundingLines && (
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="grid gap-1 text-[12px] font-medium text-foreground sm:col-span-1">
              <span>Expense account *</span>
              {assignment.allocationLineId && assignment.fundingLines.length === 1 ? (
                <div className="flex h-9 items-center truncate rounded-lg border border-border bg-muted/40 px-2.5 text-[12px] font-medium text-foreground">
                  <span className="truncate">
                    {assignment.fundingLines[0].sourceName || "Approved account"}
                  </span>
                </div>
              ) : (
                <select
                  value={allocationLineId}
                  disabled={fieldsLocked}
                  onChange={(e) => setAllocationLineId(e.target.value)}
                  className="h-9 rounded-lg border border-border bg-background px-2.5 text-[12px]"
                >
                  {assignment.fundingLines.map((line) => (
                    <option key={line.allocationLineId} value={line.allocationLineId}>
                      {line.sourceName || "Approved account"} ({peso.format(line.amount)})
                    </option>
                  ))}
                </select>
              )}
            </label>
            <label className="grid gap-1 text-[12px] font-medium text-foreground">
              <span>Quantity</span>
              <input
                type="number"
                min="0.001"
                step="any"
                disabled={fieldsLocked}
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                className="h-9 rounded-lg border border-border bg-background px-3 text-[12.5px]"
              />
            </label>
            <label className="grid gap-1 text-[12px] font-medium text-foreground">
              <span>Unit</span>
              <input
                type="text"
                maxLength={40}
                disabled={fieldsLocked}
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                placeholder="pcs, lot, box"
                className="h-9 rounded-lg border border-border bg-background px-3 text-[12.5px]"
              />
            </label>
          </div>
        )}

        <div>
          <span className="text-[12px] font-medium text-foreground">Receipt photo or PDF *</span>
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-muted/20 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-2 text-[12px]">
              <Upload size={14} className="shrink-0 text-primary" aria-hidden="true" />
              {file ? (
                <span className="truncate font-medium text-foreground">{file.name}</span>
              ) : (
                <span className="text-muted-foreground">JPG, PNG, WebP, or PDF up to 10 MB</span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <input
                aria-label="Receipt photo or PDF"
                type="file"
                disabled={fieldsLocked}
                accept="image/jpeg,image/png,image/webp,application/pdf"
                onChange={(e) => {
                  const chosen = e.target.files?.[0];
                  setError("");
                  setCompressionNote("");
                  if (!chosen || !needsImageCompression(chosen, "receipt")) {
                    setFile(chosen);
                    return;
                  }
                  setCompressingFile(true);
                  void compressImageWithInfo(chosen, "receipt")
                    .then((result) => {
                      setFile(result.file);
                      setCompressionNote(formatCompressionSummary(result));
                    })
                    .finally(() => setCompressingFile(false));
                }}
                className="w-[180px] text-[11.5px]"
              />
              {file && !fieldsLocked && (
                <button
                  type="button"
                  aria-label="Remove selected file"
                  onClick={() => {
                    setFile(undefined);
                    setCompressionNote("");
                  }}
                  className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
          {compressionNote && (
            <p role="status" className="mt-1 text-[11px] text-emerald-700">
              {compressionNote}
            </p>
          )}
        </div>

        {canSubmitDirectlyToAccounting && (
          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-[12px]">
            <input
              type="checkbox"
              checked={submitToAccountingNow}
              disabled={busy}
              onChange={(e) => setSubmitToAccountingNow(e.target.checked)}
              className="mt-0.5 size-4 rounded border-border accent-[var(--eflow-primary)]"
            />
            <span className="leading-relaxed text-foreground">
              <strong>Final receipt — submit to Accounting for approval now</strong>
              <span className="mt-0.5 block text-[11.5px] text-muted-foreground">
                {leftoverAfterThisReceipt > 0
                  ? `Sends receipts to Accounting and automatically returns the remaining ${peso.format(leftoverAfterThisReceipt)} back to the task cash pool (with audit trail). Uncheck if you have more receipts to add first.`
                  : "Sends your receipts directly to the Accounting Officer for verification. Uncheck only if you need to attach additional receipts."}
              </span>
            </span>
          </label>
        )}
      </form>
    </Modal>
  );
}
