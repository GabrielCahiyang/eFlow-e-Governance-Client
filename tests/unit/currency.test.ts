import { describe, expect, it } from "vitest";
import {
  absDiffCentavos,
  addCentavos,
  diffCentavos,
  eqCentavos,
  exceedsCentavos,
  formatCentavos,
  formatPeso,
  fromCentavos,
  gtCentavos,
  gteCentavos,
  hasAtMostTwoDecimals,
  ltCentavos,
  lteCentavos,
  roundPeso,
  sumByCentavos,
  sumCentavos,
  toCentavos,
} from "../../src/app/shared/currency";
import { moneyCents } from "../../src/app/features/budget/selectors/budgetSections";
import {
  formatCents,
  fromCents,
  toCents as subtaskToCents,
} from "../../src/app/features/budget/selectors/subtaskDistribution";
import { toCents as officeToCents } from "../../src/app/features/office-petty-cash/validation/officeCashValidation";

describe("canonical centavo-safe currency utilities", () => {
  it("converts tricky IEEE-754 floats and half-centavos accurately without drift", () => {
    expect(toCentavos(0)).toBe(0);
    expect(Object.is(toCentavos(-0), 0)).toBe(true);
    expect(Object.is(toCentavos(-0.004), 0)).toBe(true);
    expect(toCentavos(0.1 + 0.2)).toBe(30);
    expect(toCentavos(19.99)).toBe(1999);
    expect(toCentavos(-19.99)).toBe(-1999);
    expect(toCentavos(1.005)).toBe(101);
    expect(toCentavos(-1.005)).toBe(-101);
    expect(toCentavos(35.855)).toBe(3586);
    expect(toCentavos(-35.855)).toBe(-3586);
    expect(toCentavos(100.005)).toBe(10001);
    expect(toCentavos(-100.005)).toBe(-10001);
    expect(toCentavos(Number.NaN)).toBe(0);
    expect(toCentavos(Number.POSITIVE_INFINITY)).toBe(0);
    expect(toCentavos(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it("converts centavos back to pesos and normalizes non-finite and -0 inputs", () => {
    expect(fromCentavos(0)).toBe(0);
    expect(Object.is(fromCentavos(-0), 0)).toBe(true);
    expect(fromCentavos(30)).toBe(0.3);
    expect(fromCentavos(-1999)).toBe(-19.99);
    expect(fromCentavos(Number.NaN)).toBe(0);
    expect(fromCentavos(Number.POSITIVE_INFINITY)).toBe(0);
    expect(roundPeso(0.1 + 0.2)).toBe(0.3);
    expect(roundPeso(35.855)).toBe(35.86);
    expect(roundPeso(-1.005)).toBe(-1.01);
  });

  it("performs exact centavo addition, subtraction, summation, and comparisons", () => {
    expect(addCentavos(0.1, 0.2)).toBe(0.3);
    expect(sumCentavos([0.1, 0.2, 0.3])).toBe(0.6);
    expect(sumByCentavos([{ v: 0.1 }, { v: 0.2 }, { v: 19.99 }], (x) => x.v)).toBe(20.29);
    expect(diffCentavos(0.3, 0.1)).toBe(0.2);
    expect(diffCentavos(100.01, 100)).toBe(0.01);
    expect(absDiffCentavos(100, 100.01)).toBe(0.01);

    expect(eqCentavos(0.1 + 0.2, 0.3)).toBe(true);
    expect(eqCentavos(100.01, 100.0)).toBe(false);
    expect(gtCentavos(100.01, 100.0)).toBe(true);
    expect(gtCentavos(0.1 + 0.2, 0.3)).toBe(false);
    expect(ltCentavos(100.0, 100.01)).toBe(true);
    expect(gteCentavos(0.1 + 0.2, 0.3)).toBe(true);
    expect(lteCentavos(0.1 + 0.2, 0.3)).toBe(true);
    expect(exceedsCentavos(0.1 + 0.2, 0.3)).toBe(false);
    expect(exceedsCentavos(0.31, 0.3)).toBe(true);
  });

  it("formats pesos uniformly and never displays -₱0.00", () => {
    expect(formatPeso(0)).toBe("₱0.00");
    expect(formatPeso(-0)).toBe("₱0.00");
    expect(formatPeso(-0.001)).toBe("₱0.00");
    expect(formatPeso(Number.NaN)).toBe("₱0.00");
    expect(formatPeso(0.1 + 0.2)).toBe("₱0.30");
    expect(formatPeso(1000000)).toBe("₱1,000,000.00");
    expect(formatCentavos(1999)).toBe("₱19.99");
  });

  it("validates two-decimal currency precision across normal and large amounts", () => {
    expect(hasAtMostTwoDecimals(0)).toBe(true);
    expect(hasAtMostTwoDecimals(19.99)).toBe(true);
    expect(hasAtMostTwoDecimals(0.1 + 0.2)).toBe(true);
    expect(hasAtMostTwoDecimals(9_999_999_999.99)).toBe(true);
    expect(hasAtMostTwoDecimals(90_000_000_000)).toBe(true);
    expect(hasAtMostTwoDecimals(1.001)).toBe(false);
    expect(hasAtMostTwoDecimals(100.005)).toBe(false);
    expect(hasAtMostTwoDecimals(Number.NaN)).toBe(false);
  });

  it("delegates legacy feature centavo helpers to the canonical currency module", () => {
    expect(subtaskToCents(35.855)).toBe(toCentavos(35.855));
    expect(fromCents(3586)).toBe(fromCentavos(3586));
    expect(formatCents(3586)).toBe(formatCentavos(3586));
    expect(officeToCents(35.855)).toBe(toCentavos(35.855));
    expect(moneyCents(35.855)).toBe(toCentavos(35.855));
    expect(() => moneyCents(90_000_000_001)).toThrow(/Enter a valid amount/);
  });
});
