import { EmptyState } from '../../../components/ui/EmptyState';
import { useEffect, useMemo, useState } from "react";
import {
  AttentionBox,
  Button,
} from "@vibe/core";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import {
  BookOpenCheck,
  Calendar as CalendarIcon,
  CheckCircle2,
  Layers,
  Plus,
  Scale,
} from "lucide-react";
import { WorkspaceFilterBar } from "../../../components/ui/filters";
import { useAuth } from "../../../contexts/AuthContext";
import { useGeneralJournal } from "../hooks/useGeneralJournal";
import { DEFAULT_BUDGET_PAGE_SIZE, useBudgetPagination } from "../hooks/useBudgetPagination";
import { BudgetPagination } from "./BudgetPagination";
import { getCurrentFiscalYear } from "../constants";
import { formatJournalMemoForDisplay } from "../selectors/cashWorkflowRules";
import { getJournalTotals } from "../selectors/journalSelectors";
import { JournalAdjustmentDialog } from "./JournalAdjustmentDialog";
import { JournalEntryPage } from './JournalEntryPage';
import { useJournalEntryNavigation } from '../hooks/useJournalEntryNavigation';
import { formatManilaDate } from '../../../shared/calendarDisplay';
import {
  formatCentavos,
  formatPeso,
  gtCentavos,
  gteCentavos,
  toCentavos,
} from "../../../shared/currency";
import { Badge } from "../../../components/ui/badge";
import { useToast } from "../../../components/ui/Toast";
import { BudgetTableRegion } from './BudgetTableRegion';
import "../accountingWorkspace.css";
interface JournalWorkspaceProps {
  orgId?: string;
  fiscalYear?: number;
  fiscalBudgetId?: string;
  approvedBudget?: number;
  settledExpenses?: number;
  returnedCash?: number;
  availableBudget?: number;
  journal?: ReturnType<typeof useGeneralJournal>;
}
export function GeneralJournalWorkspace(props: JournalWorkspaceProps) {
  return props.journal ? (
    <GeneralJournalView {...props} journal={props.journal} />
  ) : (
    <StandaloneGeneralJournal {...props} />
  );
}
function StandaloneGeneralJournal(props: JournalWorkspaceProps) {
  const { userProfile } = useAuth();
  const orgId =
    props.orgId || userProfile?.org_id || userProfile?.departmentId || "";
  const journal = useGeneralJournal(orgId, props.fiscalYear, userProfile?.id);
  return <GeneralJournalView {...props} orgId={orgId} journal={journal} />;
}
function GeneralJournalView({
  orgId = "",
  fiscalYear = getCurrentFiscalYear(),
  fiscalBudgetId,
  approvedBudget,
  availableBudget,
  journal,
}: JournalWorkspaceProps & { journal: ReturnType<typeof useGeneralJournal> }) {
  const { userProfile, can } = useAuth();
  const { toast } = useToast();
  const [query, setQuery] = useState("");
  const [classification, setClassification] = useState("all");
  const [startDate, setStartDate] = useState(`${fiscalYear}-01-01`);
  const [endDate, setEndDate] = useState(`${fiscalYear}-12-31`);
  const scope = `${userProfile?.id}:${orgId}:${fiscalYear}`;
  const navigation = useJournalEntryNavigation(scope);
  const inspected = journal.entries.find(entry => entry.id === navigation.selectedId && entry.orgId === orgId);
  const [receipt, setReceipt] = useState("");
  useEffect(() => {
    setStartDate(`${fiscalYear}-01-01`);
    setEndDate(`${fiscalYear}-12-31`);
    setQuery(''); setClassification('all');
  }, [scope]);
  const [adjusting, setAdjusting] = useState(false);
  const accountByCode = useMemo(
    () => new Map(journal.accounts.map((account) => [account.code, account])),
    [journal.accounts],
  );
  const filteredEntries = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return journal.entries
      .map((entry) => ({
        ...entry,
        lines: entry.lines.filter(
          (line) =>
            classification === "all" ||
            accountByCode.get(line.accountCode)?.classification ===
              classification,
        ),
      }))
      .filter(
        (entry) =>
          (!startDate || entry.entryDate >= startDate) &&
          (!endDate || entry.entryDate <= endDate) &&
          entry.lines.length > 0 &&
          (!needle ||
            `${entry.referenceNumber} ${entry.memo} ${entry.postedByName || ""} ${entry.lines.map((line) => `${line.accountCode} ${line.accountTitle}`).join(" ")}`
              .toLowerCase()
              .includes(needle)),
      );
  }, [
    accountByCode,
    classification,
    endDate,
    journal.entries,
    query,
    startDate,
  ]);
  const { debitCents, creditCents, diffCents, isBalanced, isFooterBalanced } = useMemo(() => {
    const totals = getJournalTotals(filteredEntries);
    const dCents = toCentavos(totals.debit);
    const cCents = toCentavos(totals.credit);
    const deltaCents = dCents - cCents;
    return {
      debitCents: dCents,
      creditCents: cCents,
      diffCents: deltaCents,
      isBalanced: deltaCents === 0 && (filteredEntries.length === 0 || dCents > 0),
      isFooterBalanced: deltaCents === 0 && dCents > 0,
    };
  }, [filteredEntries]);
  const pagination = useBudgetPagination(
    filteredEntries,
    `${scope}:${query}:${classification}:${startDate}:${endDate}`,
    DEFAULT_BUDGET_PAGE_SIZE,
  );
  const available = availableBudget;

  return (
    <div className="space-y-4">
      {navigation.selectedId && (inspected && !journal.error ? <JournalEntryPage entry={inspected} onBack={navigation.back} /> : <section className="space-y-3" role="status"><p>{journal.loading ? 'Loading journal entry…' : 'This entry is unavailable in the current Office and fiscal year.'}</p><Button onClick={navigation.back}>Back to journal</Button></section>)}
      <div hidden={Boolean(navigation.selectedId)} className="space-y-4">
      <div className="eflow-accounting-kpis">
        <JournalMetric
          icon={<Scale size={16} aria-hidden="true" />}
          label="Trial balance"
          value={journal.error ? "Unavailable" : formatCentavos(debitCents)}
          note={`Credits ${formatCentavos(creditCents)}`}
          good={!journal.error && isBalanced}
        />
        <JournalMetric
          icon={<CheckCircle2 size={16} aria-hidden="true" />}
          label="Balance delta"
          value={
            journal.error ? "Unavailable" : formatCentavos(Math.abs(diffCents))
          }
          note={
            isBalanced
              ? "Debits equal credits"
              : "Reconciliation required"
          }
          good={!journal.error && isBalanced}
        />
        <JournalMetric
          icon={<BookOpenCheck size={16} aria-hidden="true" />}
          label="Appropriation available"
          value={
            available == null
              ? "Linked to annual budget"
              : formatPeso(available)
          }
          note={
            approvedBudget == null
              ? `${fiscalYear} journal view`
              : "Available after holds and commitments"
          }
          good={available == null || gteCentavos(available, 0)}
        />
      </div>
      {journal.error && (
        <AttentionBox
          type="negative"
          title="Journal unavailable"
          text={
            journal.error +
            " Totals may be incomplete or outdated; refresh before a posting."
          }
        />
      )}
      <section className="eflow-accounting-panel">
        <header className="eflow-accounting-panel__header">
          <div className="eflow-accounting-panel__title">
            <BookOpenCheck size={17} aria-hidden="true" />
            <div>
              <h2>Journal entries</h2>
              <p>Balanced transactions and account lines posted for this fiscal year.</p>
            </div>
          </div>
          {fiscalBudgetId &&
            !journal.error &&
            userProfile?.role === "accounting_staff" &&
            can("accounting.post_journal") && (
              <Button
                kind="primary"
                size="small"
                onClick={() => setAdjusting(true)}
              >
                <Plus size={14} aria-hidden="true" /> Post adjustment
              </Button>
            )}
        </header>
        <div className="border-b border-border p-3">
          <WorkspaceFilterBar
            ariaLabel="Journal filters"
            mobileTitle="Journal filters"
            search={{
              value: query,
              onChange: (next) => setQuery(next.slice(0, 120)),
              placeholder: "Search voucher, account, memo, or recorder…",
              ariaLabel: "Search journal",
              maxLength: 120,
            }}
            facets={[
              {
                id: "dates",
                kind: "date-range",
                label: "Entry date",
                icon: <CalendarIcon size={14} aria-hidden="true" />,
                from: startDate,
                to: endDate,
                defaultFrom: `${fiscalYear}-01-01`,
                defaultTo: `${fiscalYear}-12-31`,
                fromLabel: "Start date",
                toLabel: "End date",
                presetMode: "past",
                onChange: ({ from, to }) => {
                  setStartDate(from);
                  setEndDate(to);
                },
              },
              {
                id: "classification",
                kind: "select",
                label: "Account class",
                icon: <Layers size={14} aria-hidden="true" />,
                value: classification,
                defaultValue: "all",
                allLabel: "All account classes",
                options: [
                  { value: "asset", label: "Assets" },
                  { value: "liability", label: "Liabilities" },
                  { value: "equity", label: "Equity" },
                  { value: "income", label: "Income" },
                  { value: "expense", label: "Expenses" },
                ],
                onChange: setClassification,
              },
            ]}
            resultCount={filteredEntries.length}
            totalCount={journal.entries.length}
            resultLabel="entries"
            onReset={() => {
              setQuery("");
              setClassification("all");
              setStartDate(`${fiscalYear}-01-01`);
              setEndDate(`${fiscalYear}-12-31`);
            }}
            resetLabel="Clear filters"
          />
        </div>
        {journal.loading ? (
          <JournalTableSkeleton label="Loading balanced entries…" />
        ) : filteredEntries.length ? (
          <>
          <BudgetTableRegion label="Journal line items">
            <table className="eflow-budget-record-table min-w-[850px] text-left">
              <thead>
                <tr>
                  <th className="px-4 py-3">Date / JEV</th>
                  <th className="px-4 py-3">Reference</th>
                  <th className="px-4 py-3">Chart of accounts title</th>
                  <th className="px-4 py-3 text-right">Debit</th>
                  <th className="px-4 py-3 text-right">Credit</th>
                  <th className="px-4 py-3">Memo / recorded by</th>
                </tr>
              </thead>
              <tbody>
                <AnimatePresence initial={false}>
                  {pagination.pageItems.flatMap((entry) =>
                    entry.lines.map((line, index) => (
                      <m.tr
                        layout
                        key={line.id}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className={index === 0 ? 'border-t border-border' : undefined}
                      >
                        <td className="px-4 py-3 text-[14px] text-neutral-600">
                          {index === 0 && (
                            <>
                              <div>
                                <time dateTime={entry.entryDate}>{formatManilaDate(entry.entryDate)}</time>
                              </div>
                              <div className="mt-1 font-mono text-[14px] text-neutral-600">
                                JEV-{fiscalYear}-
                                {String(entry.entryNumber).padStart(6, "0")}
                              </div>
                            </>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono text-[14px] text-neutral-700">
                          {index === 0 ? (
                            <button
                              type="button"
                              className="text-primary underline"
                              aria-label={`Inspect journal ${entry.referenceNumber}`}
                              onClick={() => navigation.open(entry.id)}
                            >
                              {entry.referenceNumber}
                            </button>
                          ) : (
                            ""
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <div className="text-[14px] font-medium text-neutral-800">
                            {line.accountTitle}
                          </div>
                          <div className="mt-0.5 font-mono text-[14px] text-neutral-600">
                            {line.accountCode}
                          </div>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap text-right text-[14px] tabular-nums">
                          {gtCentavos(line.debit, 0) ? formatPeso(line.debit) : "—"}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap text-right text-[14px] tabular-nums">
                          {gtCentavos(line.credit, 0) ? formatPeso(line.credit) : "—"}
                        </td>
                        <td className="max-w-[260px] px-4 py-3 text-[14px] text-neutral-500">
                          {index === 0 && (
                            <>
                              <div className="line-clamp-2 break-words">{formatJournalMemoForDisplay(entry.memo)}</div>
                              <div className="mt-1">
                                {entry.postedByName || "Automated posting"}
                              </div>
                            </>
                          )}
                        </td>
                      </m.tr>
                    )),
                  )}
                </AnimatePresence>
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-neutral-300 bg-neutral-50 font-semibold">
                  <td colSpan={3} className="px-4 py-3 text-[14px]">
                    Filtered trial balance ({filteredEntries.length} {filteredEntries.length === 1 ? "entry" : "entries"})
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap text-right text-[14px] tabular-nums">
                    {formatCentavos(debitCents)}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap text-right text-[14px] tabular-nums">
                    {formatCentavos(creditCents)}
                  </td>
                  <td className="px-4 py-3">
                    <Badge variant="outline" className="eflow-financial-status" data-tone={isFooterBalanced ? "positive" : "negative"}>{isFooterBalanced ? "Balanced" : `Delta ${formatCentavos(diffCents)}`}</Badge>
                  </td>
                </tr>
              </tfoot>
            </table>
          </BudgetTableRegion>
          <BudgetPagination
            page={pagination.page}
            pageSize={pagination.pageSize}
            totalItems={pagination.totalItems}
            visibleCount={pagination.pageItems.length}
            noun="entry"
            pluralNoun="entries"
            onPageChange={pagination.setPage}
            onPageSizeChange={pagination.setPageSize}
          />
          </>
        ) : (
          <EmptyState
            illustration="search"
            title="No journal entries match"
            description="Cash releases and settled liquidations post here automatically."
            action={
              (query || classification !== "all" || startDate !== `${fiscalYear}-01-01` || endDate !== `${fiscalYear}-12-31`) ? (
                <Button
                  kind="secondary"
                  size="small"
                  onClick={() => {
                    setQuery("");
                    setClassification("all");
                    setStartDate(`${fiscalYear}-01-01`);
                    setEndDate(`${fiscalYear}-12-31`);
                  }}
                >
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        )}
      </section>
      {receipt && (
        <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm">
          {receipt}
        </p>
      )}
      </div>
      {adjusting && fiscalBudgetId && (
        <JournalAdjustmentDialog
          orgId={orgId}
          fiscalYear={fiscalYear}
          fiscalBudgetId={fiscalBudgetId}
          accounts={journal.accounts}
          onClose={() => setAdjusting(false)}
          onSaved={async () => {
            setReceipt(
              "Correcting entry posted. Refreshing the current journal.",
            );
            setAdjusting(false);
            toast("Correcting journal entry posted.", "success");
            await journal.refresh();
            setReceipt("Correcting entry posted.");
          }}
        />
      )}
    </div>
  );
}

export function JournalTableSkeleton({ label = "Loading balanced entries…" }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" aria-label={label} className="overflow-x-auto">
      <span className="sr-only">{label}</span>
      <table className="w-full min-w-[900px] border-collapse text-left" aria-hidden="true">
        <thead className="bg-neutral-50 text-[14px] uppercase tracking-wider text-neutral-500">
          <tr>
            <th className="px-4 py-3">Date / JEV</th>
            <th className="px-4 py-3">Reference</th>
            <th className="px-4 py-3">Chart of accounts title</th>
            <th className="px-4 py-3 text-right">Debit</th>
            <th className="px-4 py-3 text-right">Credit</th>
            <th className="px-4 py-3">Memo / recorded by</th>
          </tr>
        </thead>
        <tbody>
          {[0, 1, 2, 3, 4].map((row) => (
            <tr key={row} className="border-t border-neutral-100 align-top">
              <td className="px-4 py-3 space-y-1.5">
                <div className="h-3.5 w-24 animate-pulse rounded bg-neutral-200/80" />
                <div className="h-3 w-28 animate-pulse rounded bg-neutral-100" />
              </td>
              <td className="px-4 py-3">
                <div className="h-3.5 w-24 animate-pulse rounded bg-neutral-200/70" />
              </td>
              <td className="px-4 py-3 space-y-1.5">
                <div className="h-3.5 w-44 animate-pulse rounded bg-neutral-200/80" />
                <div className="h-3 w-20 animate-pulse rounded bg-neutral-100" />
              </td>
              <td className="px-4 py-3">
                <div className="ml-auto h-3.5 w-20 animate-pulse rounded bg-neutral-200/80" />
              </td>
              <td className="px-4 py-3">
                <div className="ml-auto h-3.5 w-20 animate-pulse rounded bg-neutral-100" />
              </td>
              <td className="px-4 py-3 space-y-1.5">
                <div className="h-3.5 w-48 animate-pulse rounded bg-neutral-100" />
                <div className="h-2.5 w-28 animate-pulse rounded bg-neutral-100" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function JournalMetric({
  icon,
  label,
  value,
  note,
  good,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  note: string;
  good: boolean;
}) {
  return (
    <m.div layout className="eflow-accounting-kpi">
      <div className="eflow-accounting-kpi__label">
        {icon}
        {label}
      </div>
      <div className="eflow-accounting-kpi__value" data-tone={good ? undefined : "negative"}>
        {value}
      </div>
      <div className="eflow-accounting-kpi__note">{note}</div>
    </m.div>
  );
}
