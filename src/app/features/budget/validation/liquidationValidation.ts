import { historicalDateError } from "../../../shared/calendarDates";
import { formatCentavos, formatPeso, fromCentavos } from "../../../shared/currency";
import { attachmentError } from "../../../shared/fileValidation";
import { moneyCents } from "../selectors/budgetSections";
import type { CashFundingLine, ReceiptDraft, ReceiptItem } from "../types";
import { financialAmountError, receiptQuantityError } from "./financialValidation";

export interface SourceUsageSummary {
  allocationLineId: string;
  label: string;
  approvedAmount: number;
  approvedCents: number;
  usedAmount: number;
  usedCents: number;
  remainingAmount: number;
  overByAmount: number;
  exceeded: boolean;
}

export interface ReceiptItemValidation {
  quantity: string;
  unit: string;
  particular: string;
  amount: string;
  allocationLineId: string;
  purpose: string;
  sourceExceeded: string;
  hasError: boolean;
}

export const LIQUIDATION_OVERRIDE_MIN_LENGTH = 10;
export const LIQUIDATION_OVERRIDE_MAX_LENGTH = 300;

export interface ReceiptValidation {
  id: string;
  vendor: string;
  receiptDate: string;
  amount: string;
  exceedsPerReceiptLimit: boolean;
  perReceiptLimitError: string;
  overrideReason: string;
  description: string;
  file: string;
  itemsSummary: string;
  items: ReceiptItemValidation[];
  hasError: boolean;
}

export interface LiquidationValidationResult {
  approvedCents: number;
  spentCents: number;
  receiptTotalCents: number;
  unusedCents: number;
  overReleasedCents: number;
  exceedsReleased: boolean;
  releasedError: string;
  receiptMismatchError: string;
  perReceiptLimit: number;
  allowReceiptLimitOverride: boolean;
  perReceiptLimitBlocked: boolean;
  sourceUsage: SourceUsageSummary[];
  exceededSources: SourceUsageSummary[];
  receipts: ReceiptValidation[];
  requiresCashReturn: boolean;
  refundReceiptNumberError: string;
  refundDateError: string;
  noteError: string;
  blockingErrors: string[];
  overLimitBlocked: boolean;
  isValid: boolean;
}

function safeCents(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return moneyCents(value);
}

export function validateReceiptItem(
  item: ReceiptItem,
  sources: CashFundingLine[],
  sourceUsageById: Map<string, SourceUsageSummary>,
): ReceiptItemValidation {
  const quantity = receiptQuantityError(item.quantity);
  const unit = !item.unit.trim() ? "Enter a unit (for example: pcs., box, kg)." : "";
  const particular = !item.particular.trim() ? "Enter the item particulars." : "";
  const amount = financialAmountError(item.amount, "Actual cost");
  const validSource = sources.some((s) => s.allocationLineId === item.allocationLineId);
  const allocationLineId = !item.allocationLineId || !validSource ? "Choose an approved expense source." : "";
  const purpose = !item.purpose.trim() ? "Enter the purpose of this expense." : "";

  const usage = item.allocationLineId ? sourceUsageById.get(item.allocationLineId) : undefined;
  const sourceExceeded = usage?.exceeded
    ? `${usage.label} total (${formatPeso(usage.usedAmount)}) exceeds its approved funding of ${formatPeso(usage.approvedAmount)} by ${formatPeso(usage.overByAmount)}.`
    : "";

  return {
    quantity,
    unit,
    particular,
    amount,
    allocationLineId,
    purpose,
    sourceExceeded,
    hasError: Boolean(quantity || unit || particular || amount || allocationLineId || purpose || sourceExceeded),
  };
}

export function validateCashLiquidation(input: {
  approved: number;
  itemized: boolean;
  sources: CashFundingLine[];
  spent: number;
  receipts: ReceiptDraft[];
  refundReceiptNumber: string;
  refundDate: string;
  note: string;
  perReceiptLimit?: number;
  allowReceiptLimitOverride?: boolean;
  allowReceiptOverride?: boolean;
}): LiquidationValidationResult {
  const approved = Number.isFinite(input.approved) ? Math.max(0, input.approved) : 0;
  const approvedCents = safeCents(approved);
  const effectivePerReceiptLimit =
    input.perReceiptLimit !== undefined &&
    Number.isFinite(input.perReceiptLimit) &&
    input.perReceiptLimit > 0
      ? input.perReceiptLimit
      : 0;
  const perReceiptLimitCents = safeCents(effectivePerReceiptLimit);
  const allowReceiptLimitOverride = Boolean(
    input.allowReceiptLimitOverride ?? input.allowReceiptOverride ?? false,
  );
  const receiptTotalCents = input.receipts.reduce((sum, receipt) => sum + safeCents(Number(receipt.amount)), 0);
  const spent = input.itemized ? fromCentavos(receiptTotalCents) : input.spent;
  const spentCents = Number.isFinite(spent) ? safeCents(spent) : -1;
  const overReleasedCents = spentCents > approvedCents ? spentCents - approvedCents : 0;
  const exceedsReleased = overReleasedCents > 0;
  const unusedCents = spentCents >= 0 && approvedCents > spentCents ? approvedCents - spentCents : 0;

  const releasedError = !Number.isFinite(spent)
    ? "Enter a valid actual spending amount."
    : spent < 0
      ? "Actual spending cannot be negative."
      : exceedsReleased
        ? `Total spending (${formatCentavos(spentCents)}) exceeds the released cash (${formatPeso(approved)}) by ${formatCentavos(overReleasedCents)}. Reduce receipt amounts to ${formatPeso(approved)} or less.`
        : "";

  const receiptMismatchError =
    !input.itemized && spentCents >= 0 && Math.abs(receiptTotalCents - spentCents) > 0
      ? receiptTotalCents > spentCents
        ? `Receipt total (${formatCentavos(receiptTotalCents)}) is ${formatCentavos(receiptTotalCents - spentCents)} higher than actual spending (${formatCentavos(spentCents)}).`
        : `Receipt total (${formatCentavos(receiptTotalCents)}) is ${formatCentavos(spentCents - receiptTotalCents)} short of actual spending (${formatCentavos(spentCents)}).`
      : "";

  // Compute itemized usage per approved funding source across all receipts.
  const sourceUsedCents = new Map<string, number>();
  if (input.itemized) {
    for (const receipt of input.receipts) {
      for (const item of receipt.items ?? []) {
        if (!item.allocationLineId || !Number.isFinite(item.amount) || item.amount < 0) continue;
        sourceUsedCents.set(
          item.allocationLineId,
          (sourceUsedCents.get(item.allocationLineId) ?? 0) + safeCents(item.amount),
        );
      }
    }
  }

  const sourceUsage: SourceUsageSummary[] = input.sources.map((source, idx) => {
    const approvedSourceCents = safeCents(source.amount);
    const usedCents = sourceUsedCents.get(source.allocationLineId) ?? 0;
    const exceeded = usedCents > approvedSourceCents;
    return {
      allocationLineId: source.allocationLineId,
      label: source.sourceName || `Funding line ${idx + 1}`,
      approvedAmount: fromCentavos(approvedSourceCents),
      approvedCents: approvedSourceCents,
      usedAmount: fromCentavos(usedCents),
      usedCents,
      remainingAmount: fromCentavos(Math.max(0, approvedSourceCents - usedCents)),
      overByAmount: fromCentavos(Math.max(0, usedCents - approvedSourceCents)),
      exceeded,
    };
  });
  const sourceUsageById = new Map(sourceUsage.map((entry) => [entry.allocationLineId, entry]));
  const exceededSources = sourceUsage.filter((entry) => entry.exceeded);

  const blockingErrors: string[] = [];
  if (releasedError) blockingErrors.push(releasedError);
  for (const source of exceededSources) {
    blockingErrors.push(
      `Total for ${source.label} (${formatPeso(source.usedAmount)}) exceeds its approved funding of ${formatPeso(source.approvedAmount)} by ${formatPeso(source.overByAmount)}.`,
    );
  }
  if (receiptMismatchError) blockingErrors.push(receiptMismatchError);

  const receiptValidations: ReceiptValidation[] = input.receipts.map((receipt, index) => {
    const label = `Receipt ${index + 1}`;
    const vendor = !receipt.vendor.trim() ? "Enter the vendor or payee name." : "";
    const receiptDate = historicalDateError(receipt.receiptDate, "Receipt date");
    const rawAmountErr = financialAmountError(receipt.amount, "Receipt amount", true);
    const receiptCents = safeCents(receipt.amount);
    const receiptOverReleased =
      !input.itemized && !rawAmountErr && receiptCents > approvedCents
        ? `Receipt amount (${formatPeso(receipt.amount)}) exceeds the released cash (${formatPeso(approved)}).`
        : "";
    const exceedsPerReceiptLimit =
      perReceiptLimitCents > 0 && !rawAmountErr && receiptCents > perReceiptLimitCents;
    const perReceiptLimitError =
      exceedsPerReceiptLimit && !allowReceiptLimitOverride
        ? `Receipt exceeds the ${formatPeso(effectivePerReceiptLimit)} single-receipt limit set in Office Budget.`
        : "";
    const trimmedOverrideReason = (receipt.overrideReason ?? "").trim();
    const overrideReason =
      exceedsPerReceiptLimit && allowReceiptLimitOverride
        ? !trimmedOverrideReason
          ? `Enter a written override reason explaining why this receipt exceeds the ${formatPeso(effectivePerReceiptLimit)} Office Budget single-receipt limit.`
          : trimmedOverrideReason.length < LIQUIDATION_OVERRIDE_MIN_LENGTH
            ? `Override reason must be at least ${LIQUIDATION_OVERRIDE_MIN_LENGTH} characters.`
            : trimmedOverrideReason.length > LIQUIDATION_OVERRIDE_MAX_LENGTH
              ? `Override reason must be ${LIQUIDATION_OVERRIDE_MAX_LENGTH} characters or less.`
              : ""
        : "";
    const amount = rawAmountErr || receiptOverReleased || perReceiptLimitError;

    const items = (receipt.items ?? []).map((item) => validateReceiptItem(item, input.sources, sourceUsageById));
    const description =
      !input.itemized && !receipt.description.trim()
        ? "Describe what was purchased."
        : input.itemized && !receipt.description.trim() && (receipt.items?.length ?? 0) === 0
          ? "Add at least one purchased item below, or describe this zero-spend receipt."
          : "";

    const itemsSummary =
      input.itemized && (receipt.items?.length ?? 0) > 100
        ? "Use up to 100 purchased items per receipt."
        : "";

    const file = receipt.existingFile?.filePath && !receipt.file
      ? ""
      : !receipt.file
        ? "Attach a receipt image (JPG, PNG, WEBP) or PDF."
        : attachmentError([receipt.file], { extensions: ["jpg", "jpeg", "png", "webp", "pdf"] });

    if (vendor) blockingErrors.push(`${label}: ${vendor}`);
    if (receiptDate) blockingErrors.push(`${label}: ${receiptDate}`);
    if (amount) blockingErrors.push(`${label}: ${amount}`);
    if (overrideReason) blockingErrors.push(`${label}: ${overrideReason}`);
    if (description) blockingErrors.push(`${label}: ${description}`);
    if (itemsSummary) blockingErrors.push(`${label}: ${itemsSummary}`);
    if (file) blockingErrors.push(`${label}: ${file}`);
    items.forEach((itemErr, itemIndex) => {
      const firstItemError =
        itemErr.quantity ||
        itemErr.unit ||
        itemErr.particular ||
        itemErr.amount ||
        itemErr.allocationLineId ||
        itemErr.purpose;
      if (firstItemError) blockingErrors.push(`${label}, Item ${itemIndex + 1}: ${firstItemError}`);
    });

    return {
      id: receipt.id,
      vendor,
      receiptDate,
      amount,
      exceedsPerReceiptLimit,
      perReceiptLimitError,
      overrideReason,
      description,
      file,
      itemsSummary,
      items,
      hasError: Boolean(
        vendor ||
          receiptDate ||
          amount ||
          overrideReason ||
          description ||
          itemsSummary ||
          file ||
          items.some((i) => i.hasError),
      ),
    };
  });

  const requiresCashReturn = unusedCents > 0;
  const refundReceiptNumberError =
    requiresCashReturn && !input.refundReceiptNumber.trim()
      ? `Enter the official refund receipt number for the ${formatCentavos(unusedCents)} being returned.`
      : "";
  const refundDateError = requiresCashReturn
    ? !input.refundDate
      ? "Enter the cash return date."
      : historicalDateError(input.refundDate, "Cash return date")
    : "";
  const noteError = !input.note.trim()
    ? "Add a short liquidation note summarizing what was purchased and any cash returned."
    : "";

  if (refundReceiptNumberError) blockingErrors.push(refundReceiptNumberError);
  if (refundDateError) blockingErrors.push(refundDateError);
  if (noteError) blockingErrors.push(noteError);

  const overLimitBlocked = exceedsReleased || exceededSources.length > 0;
  const perReceiptLimitBlocked = receiptValidations.some((r) => Boolean(r.perReceiptLimitError));

  return {
    approvedCents,
    spentCents,
    receiptTotalCents,
    unusedCents,
    overReleasedCents,
    exceedsReleased,
    releasedError,
    receiptMismatchError,
    perReceiptLimit: effectivePerReceiptLimit,
    allowReceiptLimitOverride,
    perReceiptLimitBlocked,
    sourceUsage,
    exceededSources,
    receipts: receiptValidations,
    requiresCashReturn,
    refundReceiptNumberError,
    refundDateError,
    noteError,
    blockingErrors,
    overLimitBlocked,
    isValid: blockingErrors.length === 0,
  };
}
