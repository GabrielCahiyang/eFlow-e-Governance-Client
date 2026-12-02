import { useEffect, useState } from "react";
import { useAuth } from "../../../contexts/AuthContext";
import { loadOfficeCash } from "../services/officeCash";
import type { OfficeCashSnapshot } from "../types";
import { OfficePettyCashLauncher } from "./OfficePettyCash";
import { readableUiError } from "../../../shared/userFacingError";
const money = (amount: number) =>
  new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(
    amount,
  );
export function OfficeCashOverview() {
  const { userProfile } = useAuth();
  return (
    <OfficeCashSummary
      key={`${userProfile?.id}:${userProfile?.org_id}`}
      office={userProfile?.org_id || ""}
    />
  );
}
function OfficeCashSummary({ office }: { office: string }) {
  const [state, setState] = useState<OfficeCashSnapshot>(),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    const load = () => {
      if (office)
        void loadOfficeCash(office)
          .then((next) => {
            if (
              !next ||
              ![next.available, next.outstanding, next.replenishable].every(
                Number.isFinite,
              )
            )
              throw new Error(
                "Petty cash totals could not be loaded. Open the fund to check its balance.",
              );
            if (active) {
              setState(next);
              setError("");
            }
          })
          .catch((e) => {
            if (active) {
              setState(undefined);
              setError(readableUiError(e, "We couldn’t load the petty cash balance.", 'read'));
            }
          });
    };
    load();
    const pollIfVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    const timer = setInterval(pollIfVisible, 45_000);
    window.addEventListener("focus", pollIfVisible);
    document.addEventListener("visibilitychange", pollIfVisible);
    window.addEventListener("eflow:office-petty", load);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", pollIfVisible);
      document.removeEventListener("visibilitychange", pollIfVisible);
      window.removeEventListener("eflow:office-petty", load);
    };
  }, [office]);
  return (
    <section className="ea-panel">
      <h2>Office petty cash</h2>
      <p className="ea-help">
        {state
          ? `${money(state.ceiling)} revolving petty cash fund cap (replenished manually by Accounting, not a daily limit) · ${money(state.receiptLimit)} per receipt${state.allowReceiptOverride ? " (written override allowed)" : ""} · ${state.liquidationDueDays ?? 15}-day liquidation window. Separate from project budgets and task allocations.`
          : "Shared revolving petty cash fund (replenished manually by Accounting, not a daily limit). Separate from project budgets and task allocations."}
      </p>
      {error ? (
        <p role="alert" className="ea-warning ea-error">
          {error}
        </p>
      ) : (
        <div className="ea-metrics">
          {[
            { label: "Available", value: state?.available },
            { label: "Outstanding", value: state?.outstanding },
            { label: "Can be replenished", value: state?.replenishable },
          ].map((item) => (
            <div key={item.label}>
              <span>{item.label}</span>
              <strong>
                {item.value === undefined ? "—" : money(item.value)}
              </strong>
            </div>
          ))}
        </div>
      )}
      <OfficePettyCashLauncher allowRequest={false} />
    </section>
  );
}
