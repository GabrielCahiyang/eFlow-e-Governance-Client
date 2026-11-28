import { readableUiError } from '../../../shared/userFacingError';
import { useToast } from "../../../components/ui/Toast";
import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { AccountingAccount, DepartmentBudgetBundle } from "../types";
import { fetchAccountingAccounts } from "../services/budgetService";
import { mapOfficeBudgetAccount } from "../services/pettyCashVoucherService";
import { sectionLeaves } from "../selectors/budgetSections";

export function BudgetAccountMappings({
  data,
  onChanged,
}: {
  data: DepartmentBudgetBundle;
  onChanged: () => Promise<void>;
}) {
  const { toast } = useToast();
  const [accounts, setAccounts] = useState<AccountingAccount[]>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    void fetchAccountingAccounts()
      .then((rows) => {
        if (active) setAccounts(rows.filter((a) => a.classification === "expense"));
      })
      .catch((e) => {
        if (active) {
          setFeedback({
            tone: "error",
            text: readableUiError(e, "We couldn’t load the account mappings.", "read"),
          });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const map = async (id: string, code: string) => {
    if (!code || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      await mapOfficeBudgetAccount(id, code);
      await onChanged();
      setFeedback({ tone: "success", text: "Journal account mapping saved." });
      toast("Journal account mapping saved.", "success");
    } catch (e) {
      const msg = readableUiError(e, "Mapping could not be saved.", "write");
      setFeedback({ tone: "error", text: msg });
      toast(msg, "error");
    } finally {
      setBusy(false);
    }
  };

  if (
    !data.sectionsAvailable ||
    !(data.sections || []).some((s) => "journalAccountCode" in s) ||
    data.summary?.status === "closed"
  ) {
    return null;
  }

  const leaves = sectionLeaves(data.sections || []);
  const mappedCount = leaves.filter((s) => Boolean(s.journalAccountCode)).length;

  return (
    <details className="group overflow-hidden rounded-[10px] border border-border bg-card">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-muted/50">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13px] font-semibold text-foreground">
              Link budget accounts to journal codes (optional)
            </h3>
            <span className="rounded-[5px] border border-border bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
              {mappedCount}/{leaves.length} mapped
            </span>
          </div>
          <p className="mt-0.5 text-[12px] text-muted-foreground">
            Choose which General Journal expense code each budget account uses when expenses are settled. Unlinked accounts use the default office expense code.
          </p>
        </div>
        <ChevronRight
          size={15}
          aria-hidden="true"
          className="shrink-0 text-muted-foreground transition group-open:rotate-90"
        />
      </summary>
      <div className="border-t border-border">
        <div className="divide-y divide-border">
          {leaves.map((s) => (
            <label
              key={s.id}
              className="grid items-center gap-3 px-4 py-2.5 text-[12px] sm:grid-cols-[minmax(0,1fr)_minmax(240px,340px)]"
            >
              <div className="min-w-0">
                <span className="font-medium text-foreground">{s.name}</span>
                {s.accountCode && (
                  <span className="ml-2 font-mono text-[11px] text-muted-foreground">
                    {s.accountCode}
                  </span>
                )}
              </div>
              <select
                disabled={busy}
                value={s.journalAccountCode || ""}
                onChange={(e) => void map(s.id, e.target.value)}
                className="h-9 w-full rounded-[6px] border border-border bg-card px-2.5 text-[12px] text-foreground"
              >
                <option value="" disabled>Default expense account</option>
                {accounts.map((a) => (
                  <option key={a.code} value={a.code}>
                    {a.code} · {a.title}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
        {feedback && (
          <p
            role={feedback.tone === "error" ? "alert" : "status"}
            className={`border-t border-border px-4 py-2 text-[12px] ${
              feedback.tone === "error"
                ? "bg-destructive/10 text-destructive"
                : "bg-emerald-50 text-emerald-800"
            }`}
          >
            {feedback.text}
          </p>
        )}
      </div>
    </details>
  );
}
