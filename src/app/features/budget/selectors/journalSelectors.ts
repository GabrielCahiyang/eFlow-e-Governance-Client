import { fromCentavos, toCentavos } from "../../../shared/currency";
import type { GeneralJournalEntry, JournalAdjustmentLineInput } from "../types";

export function getJournalTotals(entries: GeneralJournalEntry[]) {
  let debitCents = 0;
  let creditCents = 0;
  for (const entry of entries) {
    for (const line of entry.lines) {
      debitCents += toCentavos(line.debit);
      creditCents += toCentavos(line.credit);
    }
  }
  const deltaCents = debitCents - creditCents;
  return {
    debit: fromCentavos(debitCents),
    credit: fromCentavos(creditCents),
    delta: fromCentavos(deltaCents),
  };
}

export function isBalancedJournalLines(lines: JournalAdjustmentLineInput[], _tolerance = 0) {
  // Retain the optional argument for compatibility, but enforce exact 0-centavo
  // balance and never authorize sub-cent fractions that numeric(16,2) would round.
  let debitCents = 0;
  let creditCents = 0;
  const exactCentavos = (value: number) => {
    if (!Number.isFinite(value) || value < 0) return NaN;
    const rounded = toCentavos(value);
    return Number.isSafeInteger(rounded) && value === fromCentavos(rounded) ? rounded : NaN;
  };
  for (const line of lines) {
    const d = exactCentavos(line.debit);
    const c = exactCentavos(line.credit);
    if (!line.accountCode.trim() || !Number.isFinite(d) || !Number.isFinite(c) || (d > 0) === (c > 0)) {
      return false;
    }
    debitCents += d;
    creditCents += c;
    if (!Number.isSafeInteger(debitCents) || !Number.isSafeInteger(creditCents)) return false;
  }
  return lines.length >= 2 && debitCents > 0 && debitCents === creditCents;
}
