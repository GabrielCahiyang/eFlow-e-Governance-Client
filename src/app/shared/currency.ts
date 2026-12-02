export const peso = new Intl.NumberFormat("en-PH", {
  style: "currency",
  currency: "PHP",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/**
 * Converts a PHP amount to exact integer centavos using half-away-from-zero
 * rounding so IEEE-754 decimal edge cases (e.g. `1.005`, `35.855`, `0.1 + 0.2`)
 * never drift by a centavo. Non-finite inputs return `0`, and `-0` is normalized to `0`.
 */
export function toCentavos(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const sign = value < 0 ? -1 : 1;
  const scaled = Math.abs(value) * 100;
  const rounded =
    scaled < 1e14 ? Math.round(Number(scaled.toPrecision(15))) : Math.round(scaled);
  return rounded === 0 ? 0 : sign * rounded;
}

/** Converts integer centavos back to a two-decimal PHP number (normalizing `-0` to `0`). */
export function fromCentavos(centavos: number): number {
  if (!Number.isFinite(centavos) || centavos === 0) return 0;
  const rounded = Math.round(centavos);
  return rounded === 0 ? 0 : rounded / 100;
}

/** Rounds a PHP amount to the nearest centavo using exact integer centavo math. */
export function roundPeso(value: number): number {
  return fromCentavos(toCentavos(value));
}

/** Formats a PHP amount canonically (`₱#,###.##`), normalizing non-finite values and `-0`. */
export function formatPeso(value: number): string {
  if (!Number.isFinite(value)) return peso.format(0);
  const normalized = Math.abs(value) < 1e14 ? roundPeso(value) : value;
  return peso.format(normalized === 0 ? 0 : normalized);
}

/** Formats an integer-centavo amount as Philippine pesos (`₱#,###.##`). */
export function formatCentavos(centavos: number): string {
  return formatPeso(fromCentavos(centavos));
}

/** Adds two PHP amounts using exact integer centavos (`a + b`). */
export function addCentavos(a: number, b: number): number {
  return fromCentavos(toCentavos(a) + toCentavos(b));
}

/** Sums PHP amounts using exact integer centavos. */
export function sumCentavos(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += toCentavos(value);
  return fromCentavos(total);
}

/** Sums PHP amounts extracted from `items` using exact integer centavos. */
export function sumByCentavos<T>(
  items: readonly T[],
  selector: (item: T) => number,
): number {
  let total = 0;
  for (const item of items) total += toCentavos(selector(item));
  return fromCentavos(total);
}

/** Subtracts two PHP amounts using exact integer centavos (`a - b`). */
export function diffCentavos(a: number, b: number): number {
  return fromCentavos(toCentavos(a) - toCentavos(b));
}

/** Returns the absolute difference `|a - b|` in PHP using exact integer centavos. */
export function absDiffCentavos(a: number, b: number): number {
  return fromCentavos(Math.abs(toCentavos(a) - toCentavos(b)));
}

/** Returns true when `a` and `b` are equal in exact integer centavos. */
export function eqCentavos(a: number, b: number): boolean {
  return toCentavos(a) === toCentavos(b);
}

/** Returns true when `a` is strictly greater than `b` in exact integer centavos. */
export function gtCentavos(a: number, b: number): boolean {
  return toCentavos(a) > toCentavos(b);
}

/** Returns true when `a` is strictly less than `b` in exact integer centavos. */
export function ltCentavos(a: number, b: number): boolean {
  return toCentavos(a) < toCentavos(b);
}

/** Returns true when `a` is greater than or equal to `b` in exact integer centavos. */
export function gteCentavos(a: number, b: number): boolean {
  return toCentavos(a) >= toCentavos(b);
}

/** Returns true when `a` is less than or equal to `b` in exact integer centavos. */
export function lteCentavos(a: number, b: number): boolean {
  return toCentavos(a) <= toCentavos(b);
}

/** Returns true when `amount` strictly exceeds `ceiling` in exact centavos. */
export function exceedsCentavos(amount: number, ceiling: number): boolean {
  return gtCentavos(amount, ceiling);
}

/** Returns true when `value` is finite and has at most two decimal places. */
export function hasAtMostTwoDecimals(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  const centavos = toCentavos(value);
  return value === fromCentavos(centavos) || Math.abs(value * 100 - centavos) < 1e-6;
}
