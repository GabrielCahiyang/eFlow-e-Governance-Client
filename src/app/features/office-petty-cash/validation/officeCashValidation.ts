import { getPhilippineCalendarDate, isCalendarDate } from '../../../shared/calendarDates';
import { formatManilaDate } from '../../../shared/calendarDisplay';
import {
  formatCentavos,
  formatPeso,
  fromCentavos,
  hasAtMostTwoDecimals,
  toCentavos,
} from '../../../shared/currency';
import type { OfficeCashRequest, OfficeReceipt } from '../types';

export const OFFICE_PETTY_CASH_CEILING = 30000;
export const OFFICE_PETTY_RECEIPT_LIMIT = 5000;
export const OFFICE_PETTY_LIQUIDATION_DUE_DAYS = 15;
export const OFFICE_PETTY_MAX_RECEIPTS = 30;
export const OFFICE_PETTY_OVERRIDE_MIN_LEN = 10;
export const OFFICE_PETTY_OVERRIDE_MAX_LEN = 300;

export const toCents = toCentavos;

export function computeReturnedAmount(
  request: Pick<OfficeCashRequest, 'amount' | 'spent' | 'returned_amount'>,
): number {
  if (typeof request.returned_amount === 'number' && Number.isFinite(request.returned_amount)) {
    return fromCentavos(Math.max(0, toCentavos(request.returned_amount)));
  }
  const releasedCents = Math.max(0, toCentavos(request.amount));
  const spentCents = Math.max(0, toCentavos(request.spent ?? 0));
  return fromCentavos(Math.max(0, releasedCents - spentCents));
}

export interface LiquidationDueStatus {
  dueDate: string;
  formattedDate: string;
  daysRemaining: number;
  isOverdue: boolean;
  label: string;
}

export function getLiquidationDueStatus(
  dueAt?: string | null,
  todayManila = getPhilippineCalendarDate(),
): LiquidationDueStatus | null {
  if (!dueAt) return null;
  const parsed = new Date(dueAt);
  if (Number.isNaN(parsed.getTime())) return null;
  const dueDate = getPhilippineCalendarDate(parsed);
  const dueMs = Date.parse(`${dueDate}T00:00:00Z`);
  const todayMs = Date.parse(`${todayManila}T00:00:00Z`);
  const daysRemaining = Math.round((dueMs - todayMs) / 86_400_000);
  const isOverdue = daysRemaining < 0;
  const formattedDate = formatManilaDate(parsed, dueDate);
  const label = isOverdue
    ? `Overdue by ${Math.abs(daysRemaining)} ${Math.abs(daysRemaining) === 1 ? 'day' : 'days'} (due ${formattedDate})`
    : daysRemaining === 0
      ? `Due today (${formattedDate})`
      : `Due ${formattedDate} (${daysRemaining} ${daysRemaining === 1 ? 'day' : 'days'} left)`;
  return { dueDate, formattedDate, daysRemaining, isOverdue, label };
}

export interface OfficeReceiptItemError {
  vendor: string;
  number: string;
  date: string;
  amount: string;
  exceedsReceiptLimit: boolean;
  overrideReason: string;
  description: string;
  path: string;
  duplicate: string;
  hasError: boolean;
}

export interface OfficeReceiptsValidationResult {
  releasedCents: number;
  receiptTotalCents: number;
  unusedCents: number;
  overReleasedCents: number;
  releasedAmount: number;
  receiptTotal: number;
  unusedCash: number;
  ceiling: number;
  receiptLimit: number;
  allowReceiptOverride: boolean;
  liquidationDueDays: number;
  overReceiptLimitBlocked: boolean;
  exceedsReleased: boolean;
  requiresCashReturn: boolean;
  transactionDateError: string;
  referenceError: string;
  countError: string;
  totalError: string;
  refundReceiptNumberError: string;
  refundDateError: string;
  receipts: OfficeReceiptItemError[];
  blockingErrors: string[];
  isValid: boolean;
}

export function validateOfficeReceiptsSubmission(input: {
  releasedAmount: number;
  assignedAmount?: number;
  transactionDate: string;
  reference: string;
  receipts: OfficeReceipt[];
  refundReceiptNumber: string;
  refundDate: string;
  todayManila?: string;
  ceiling?: number;
  receiptLimit?: number;
  allowReceiptOverride?: boolean;
  liquidationDueDays?: number;
}): OfficeReceiptsValidationResult {
  const today = input.todayManila ?? getPhilippineCalendarDate();
  const ceiling =
    input.ceiling !== undefined && Number.isFinite(input.ceiling) && input.ceiling > 0
      ? input.ceiling
      : OFFICE_PETTY_CASH_CEILING;
  const receiptLimit =
    input.receiptLimit !== undefined &&
    Number.isFinite(input.receiptLimit) &&
    input.receiptLimit > 0
      ? input.receiptLimit
      : OFFICE_PETTY_RECEIPT_LIMIT;
  const allowReceiptOverride = Boolean(input.allowReceiptOverride);
  const liquidationDueDays =
    input.liquidationDueDays !== undefined &&
    Number.isFinite(input.liquidationDueDays) &&
    input.liquidationDueDays > 0
      ? Math.round(input.liquidationDueDays)
      : OFFICE_PETTY_LIQUIDATION_DUE_DAYS;
  const receiptLimitCents = toCentavos(receiptLimit);

  const releasedCents = Math.max(0, toCentavos(input.releasedAmount));
  const assignedCents =
    input.assignedAmount !== undefined
      ? Math.max(0, toCentavos(input.assignedAmount))
      : releasedCents;
  const receiptTotalCents = input.receipts.reduce(
    (sum, receipt) => sum + (Number.isFinite(receipt.amount) && receipt.amount > 0 ? toCentavos(receipt.amount) : 0),
    0,
  );
  const overReleasedCents = receiptTotalCents > releasedCents ? receiptTotalCents - releasedCents : 0;
  const overAssignedCents = receiptTotalCents > assignedCents ? receiptTotalCents - assignedCents : 0;
  const exceedsReleased = overReleasedCents > 0 || overAssignedCents > 0;
  const unusedCents = releasedCents > receiptTotalCents ? releasedCents - receiptTotalCents : 0;
  const requiresCashReturn = unusedCents > 0;

  const blockingErrors: string[] = [];

  const transactionDateError = !input.transactionDate
    ? 'Enter the transaction date.'
    : !isCalendarDate(input.transactionDate)
      ? 'Transaction date must be a valid date.'
      : input.transactionDate > today
        ? 'Transaction date cannot be in the future.'
        : '';
  if (transactionDateError) blockingErrors.push(transactionDateError);

  const trimmedRef = input.reference.trim();
  const referenceError = !trimmedRef
    ? 'Enter a liquidation note or transaction reference.'
    : trimmedRef.length > 1000
      ? 'Liquidation note must be 1,000 characters or less.'
      : '';
  if (referenceError) blockingErrors.push(referenceError);

  const countError =
    input.receipts.length > OFFICE_PETTY_MAX_RECEIPTS
      ? `Add at most ${OFFICE_PETTY_MAX_RECEIPTS} receipts.`
      : input.receipts.length > 0 && assignedCents <= 0
        ? 'This office petty cash was not assigned to any task or subtask. Return the unused cash instead.'
        : '';
  if (countError) blockingErrors.push(countError);

  const totalError =
    overReleasedCents > 0
      ? `Receipt total (${formatCentavos(receiptTotalCents)}) exceeds the released cash (${formatCentavos(releasedCents)}) by ${formatCentavos(overReleasedCents)}.`
      : overAssignedCents > 0
        ? `Receipt total (${formatCentavos(receiptTotalCents)}) exceeds the ${formatCentavos(assignedCents)} assigned to tasks/subtasks. Return the unassigned balance as unused cash.`
        : '';
  if (totalError) blockingErrors.push(totalError);

  const seenFingerprints = new Set<string>();
  const seenPaths = new Set<string>();
  let overReceiptLimitBlocked = false;

  const receipts: OfficeReceiptItemError[] = input.receipts.map((receipt, index) => {
    const label = `Receipt ${index + 1}`;
    const vendorTrimmed = receipt.vendor.trim();
    const numberTrimmed = receipt.number.trim();
    const descTrimmed = (receipt.description ?? '').trim();
    const overrideTrimmed = (receipt.overrideReason ?? '').trim();

    const vendor = !vendorTrimmed
      ? 'Enter the vendor or payee name.'
      : vendorTrimmed.length > 200
        ? 'Vendor name must be 200 characters or less.'
        : '';

    const number = !numberTrimmed
      ? 'Enter the receipt number.'
      : numberTrimmed.length > 100
        ? 'Receipt number must be 100 characters or less.'
        : '';

    const date = !receipt.date
      ? 'Enter the receipt date.'
      : !isCalendarDate(receipt.date)
        ? 'Receipt date must be a valid date.'
        : receipt.date > today
          ? 'Receipt date cannot be in the future.'
          : !transactionDateError && receipt.date > input.transactionDate
            ? 'Receipt date cannot be after the transaction date.'
            : '';

    const amountValid = Number.isFinite(receipt.amount) && receipt.amount > 0 && hasAtMostTwoDecimals(receipt.amount);
    const exceedsReceiptLimit = amountValid && toCentavos(receipt.amount) > receiptLimitCents;

    if (exceedsReceiptLimit && !allowReceiptOverride) {
      overReceiptLimitBlocked = true;
    }

    const amount = !Number.isFinite(receipt.amount) || receipt.amount <= 0
      ? 'Enter a receipt amount greater than zero.'
      : !hasAtMostTwoDecimals(receipt.amount)
        ? 'Receipt amount can have at most two decimal places.'
        : exceedsReceiptLimit && !allowReceiptOverride
          ? `Each receipt must be at most ${formatPeso(receiptLimit)} (Office Budget single-receipt limit).`
          : '';

    const overrideReason =
      exceedsReceiptLimit && allowReceiptOverride
        ? !overrideTrimmed
          ? `Enter a written override reason explaining why this receipt exceeds the ${formatPeso(receiptLimit)} Office Budget limit.`
          : overrideTrimmed.length < OFFICE_PETTY_OVERRIDE_MIN_LEN
            ? `Override reason must be at least ${OFFICE_PETTY_OVERRIDE_MIN_LEN} characters.`
            : overrideTrimmed.length > OFFICE_PETTY_OVERRIDE_MAX_LEN
              ? `Override reason must be ${OFFICE_PETTY_OVERRIDE_MAX_LEN} characters or less.`
              : ''
        : '';

    const description = descTrimmed.length > 300 ? 'Description must be 300 characters or less.' : '';
    const path = !receipt.path ? 'Attach a receipt PDF or image (JPG, PNG, WebP).' : '';

    let duplicate = '';
    if (vendorTrimmed && numberTrimmed && receipt.date) {
      const fingerprint = `${vendorTrimmed.toLowerCase()}|${numberTrimmed.toLowerCase()}|${receipt.date}`;
      if (seenFingerprints.has(fingerprint)) {
        duplicate = 'Duplicate receipt (same vendor, receipt number, and date).';
      } else {
        seenFingerprints.add(fingerprint);
      }
    }
    if (!duplicate && receipt.path) {
      if (seenPaths.has(receipt.path)) {
        duplicate = 'This receipt file is already attached to another receipt.';
      } else {
        seenPaths.add(receipt.path);
      }
    }

    for (const msg of [vendor, number, date, amount, overrideReason, description, path, duplicate]) {
      if (msg) blockingErrors.push(`${label}: ${msg}`);
    }

    return {
      vendor,
      number,
      date,
      amount,
      exceedsReceiptLimit,
      overrideReason,
      description,
      path,
      duplicate,
      hasError: Boolean(
        vendor || number || date || amount || overrideReason || description || path || duplicate,
      ),
    };
  });

  const refundNoTrimmed = input.refundReceiptNumber.trim();
  const refundReceiptNumberError = requiresCashReturn
    ? refundNoTrimmed.length > 100
      ? 'Official refund receipt number must be 100 characters or less.'
      : ''
    : '';

  const refundDateError = requiresCashReturn
    ? !input.refundDate
      ? 'Enter the cash return date.'
      : !isCalendarDate(input.refundDate)
        ? 'Cash return date must be a valid date.'
        : input.refundDate > today
          ? 'Cash return date cannot be in the future.'
          : !transactionDateError && input.refundDate > input.transactionDate
            ? 'Cash return date cannot be after the transaction date.'
            : ''
    : '';

  if (refundReceiptNumberError) blockingErrors.push(refundReceiptNumberError);
  if (refundDateError) blockingErrors.push(refundDateError);

  return {
    releasedCents,
    receiptTotalCents,
    unusedCents,
    overReleasedCents,
    releasedAmount: fromCentavos(releasedCents),
    receiptTotal: fromCentavos(receiptTotalCents),
    unusedCash: fromCentavos(unusedCents),
    ceiling,
    receiptLimit,
    allowReceiptOverride,
    liquidationDueDays,
    overReceiptLimitBlocked,
    exceedsReleased,
    requiresCashReturn,
    transactionDateError,
    referenceError,
    countError,
    totalError,
    refundReceiptNumberError,
    refundDateError,
    receipts,
    blockingErrors,
    isValid: blockingErrors.length === 0,
  };
}
