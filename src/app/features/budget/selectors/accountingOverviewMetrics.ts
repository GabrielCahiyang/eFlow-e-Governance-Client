import { getPhilippineCalendarDate } from "../../../shared/calendarDates";
import {
  diffCentavos,
  fromCentavos,
  sumCentavos,
  toCentavos,
} from "../../../shared/currency";
import type { DepartmentBudgetBundle } from "../types";
import { sectionLeaves } from "./budgetSections";

/** Returns whole elapsed Philippine (`Asia/Manila`) calendar days between `timestamp` and `now`. */
export function getManilaCalendarDayAge(timestamp: number, now = Date.now()): number {
  if (!Number.isFinite(timestamp) || !Number.isFinite(now)) return 0;
  const nowDayMs = Date.parse(`${getPhilippineCalendarDate(new Date(now))}T00:00:00Z`);
  const itemDayMs = Date.parse(`${getPhilippineCalendarDate(new Date(timestamp))}T00:00:00Z`);
  return Math.max(0, Math.round((nowDayMs - itemDayMs) / 86_400_000));
}

/** Read-only summaries: active leaf accounts and actual released cash only. */
export function accountingOverviewMetrics(
  budget: DepartmentBudgetBundle,
  now = Date.now(),
) {
  const accounts = sectionLeaves(budget.sections || []);
  const scheduled = accounts.flatMap((account) =>
    (account.releaseSchedule || [])
      .filter((release) => release.status === "pending")
      .map((release) => ({ account: account.name, ...release })),
  );
  const released = sumCentavos(
    budget.releases
      .filter((r) => r.status === "released")
      .map((r) => r.amount),
  );
  const settled = budget.requests.filter((r) => r.status === "settled");
  const spent = sumCentavos(settled.map((r) => r.actualSpent || 0));
  const returned = sumCentavos(settled.map((r) => r.returnedAmount || 0));
  const open = budget.requests.filter(
    (r) => (r.releasedAmount || 0) > 0 && r.status !== "settled",
  );
  const ages = [
    { id: "week", label: "Up to 7 days", min: 0, max: 7 },
    { id: "month", label: "8–30 days", min: 8, max: 30 },
    { id: "older", label: "Over 30 days", min: 31, max: Infinity },
  ].map((bucket) => ({
    id: bucket.id,
    label: bucket.label,
    value: sumCentavos(
      open
        .filter((request) => {
          const first =
            budget.releases
              .filter(
                (r) => r.requestId === request.id && r.status === "released",
              )
              .map((r) => r.releasedAt || r.createdAt)
              .sort((a, b) => a - b)[0] || request.createdAt;
          const days = getManilaCalendarDayAge(first, now);
          return days >= bucket.min && days <= bucket.max;
        })
        .map((r) => r.releasedAmount || 0),
    ),
  }));
  const available = accounts.map((account) => {
    const protectedCentavos =
      account.protectedAmount != null
        ? toCentavos(account.protectedAmount)
        : Math.max(
            toCentavos(account.committedAmount || 0),
            toCentavos(account.spentAmount || 0),
          );
    const availableCentavos = Math.max(
      0,
      toCentavos(account.amount) - toCentavos(account.heldAmount) - protectedCentavos,
    );
    return {
      id: account.id,
      label: account.name,
      authorized: fromCentavos(toCentavos(account.amount)),
      value: fromCentavos(availableCentavos),
    };
  });
  return {
    released,
    spent,
    returned,
    outstanding: Math.max(0, diffCentavos(released, sumCentavos([spent, returned]))),
    open,
    ages,
    available,
    scheduled,
  };
}
