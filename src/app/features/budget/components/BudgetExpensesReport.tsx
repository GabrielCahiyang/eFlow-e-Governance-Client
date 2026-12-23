import { WorkspaceHeader } from "../../../components/ui/workspace";
import { formatManilaDate, formatManilaDateTime, MANILA_TIMEZONE } from "../../../shared/calendarDisplay";
import { BudgetTableRegion } from './BudgetTableRegion';
import {
  exportCsv as exportReportCsv,
  exportPdf,
  type ReportColumn,
} from "../../../services/reportService";
import "../../../components/ui/workspace/analyticalWorkspace.css";
import { useMemo, useState } from "react";
import {
  Calendar as CalendarIcon,
  Download,
  FolderKanban,
  Printer,
  ReceiptText,
  Undo2,
  UserRound,
  WalletCards,
} from "lucide-react";
import { WorkspaceFilterBar } from "../../../components/ui/filters";
import type { DepartmentBudgetBundle } from "../types";
import { buildBudgetExpenseReportRows } from "../selectors/budgetSelectors";
import { formatFundingRequestCode } from "../selectors/cashWorkflowRules";
import { createReceiptSignedUrl } from "../services/budgetService";
import { useToast } from "../../../components/ui/Toast";
import { readableUiError } from "../../../shared/userFacingError";
import { BudgetCard, BudgetEmpty, peso } from "./budgetUi";
import { DEFAULT_BUDGET_PAGE_SIZE, useBudgetPagination } from "../hooks/useBudgetPagination";
import { BudgetPagination } from "./BudgetPagination";

export function BudgetExpensesReport({
  data,
}: {
  data: DepartmentBudgetBundle & { loading?: boolean; error?: string };
}) {
  const { toast } = useToast();
  const rows = useMemo(() => buildBudgetExpenseReportRows(data), [data]);
  const [search, setSearch] = useState("");
  const [proposal, setProposal] = useState("all");
  const [employee, setEmployee] = useState("all");
  const [month, setMonth] = useState("all");
  const proposals = useMemo(
    () => unique(rows.map((row) => row.proposal)),
    [rows],
  );
  const employees = useMemo(
    () => unique(rows.map((row) => row.employee)),
    [rows],
  );
  const months = useMemo(
    () =>
      unique(rows.map((row) => row.monthKey))
        .sort()
        .reverse(),
    [rows],
  );
  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return rows.filter(
      (row) =>
        (proposal === "all" || row.proposal === proposal) &&
        (employee === "all" || row.employee === employee) &&
        (month === "all" || row.monthKey === month) &&
        (!needle ||
          [
            row.proposal,
            row.task,
            row.subtask,
            row.employee,
            row.purpose,
            ...row.categories,
            ...row.expenseClasses,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase()
            .includes(needle)),
    );
  }, [employee, month, proposal, rows, search]);
  const totals = useMemo(
    () => ({
      actual: filtered.reduce((sum, row) => sum + row.actualAmount, 0),
      returned: filtered.reduce((sum, row) => sum + row.returnedAmount, 0),
      receipts: filtered.reduce((sum, row) => sum + row.receiptCount, 0),
    }),
    [filtered],
  );
  const pagination = useBudgetPagination(
    filtered,
    `${data.summary?.id || ""}:${proposal}:${employee}:${month}:${search}`,
    DEFAULT_BUDGET_PAGE_SIZE,
  );

  if (data.loading) return <BudgetExpensesReportSkeleton />;
  if (data.error)
    return (
      <p role="alert" className="eflow-analytics-error">
        Expense facts unavailable: {data.error}. Retry the Office budget
        refresh.
      </p>
    );
  if (!rows.length)
    return (
      <BudgetEmpty
        title="No verified expenses yet"
        description="Only Head/Assistant-approved liquidations become actual spending. Settled packages will appear here with their proposal, task, member, category, and receipts."
      />
    );

  const columns: ReportColumn<(typeof filtered)[number]>[] = [
    {
      key: "request",
      header: "Request",
      value: (r) => formatFundingRequestCode(r.requestNumber),
    },
    {
      key: "settled",
      header: "Settled",
      value: (r) => formatManilaDateTime(r.settledAt, "—"),
    },
    { key: "proposal", header: "Proposal", value: (r) => r.proposal },
    { key: "task", header: "Task", value: (r) => r.task },
    { key: "subtask", header: "Subtask", value: (r) => r.subtask || "" },
    { key: "member", header: "Member", value: (r) => r.employee },
    {
      key: "class",
      header: "Expense class",
      value: (r) => r.expenseClasses.join("; "),
    },
    {
      key: "category",
      header: "Category",
      value: (r) => r.categories.join("; "),
    },
    { key: "purpose", header: "Purpose", value: (r) => r.purpose },
    {
      key: "actual",
      header: "Actual spent",
      value: (r) => peso.format(r.actualAmount),
    },
    {
      key: "returned",
      header: "Returned",
      value: (r) => peso.format(r.returnedAmount),
    },
    { key: "receipts", header: "Receipts", value: (r) => r.receiptCount },
  ];
  const meta = {
    title: "Office verified expense register",
    filters: {
      Scope: "Authorized Office budget",
      Proposal: proposal,
      Member: employee,
      Month: month,
      Search: search || "None",
    },
    totals: {
      "Actual spent": peso.format(totals.actual),
      Returned: peso.format(totals.returned),
      Receipts: totals.receipts,
    },
  };
  const exportCsv = () => exportReportCsv(filtered, columns, meta);

  return (
    <div className="eflow-analytics">
      <WorkspaceHeader
        title="Verified expense register"
        description="Settled cash requests showing verified spending, returned change, and attached receipts."
      />
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3">
        <BudgetCard
          label="Verified spending"
          value={peso.format(totals.actual)}
          note={`${filtered.length} settled expense package(s)`}
          icon={<WalletCards size={15} />}
        />
        <BudgetCard
          label="Returned cash"
          value={peso.format(totals.returned)}
          note="Restored to the funded work balance"
          icon={<Undo2 size={15} />}
          tone="good"
        />
        <BudgetCard
          label="Receipt records"
          value={String(totals.receipts)}
          note="Evidence in the current report"
          icon={<ReceiptText size={15} />}
        />
        <BudgetCard
          label="People accountable"
          value={String(new Set(filtered.map((row) => row.employee)).size)}
          note="Cash recipients represented"
          icon={<ReceiptText size={15} />}
        />
      </div>
      <section className="overflow-hidden rounded-[10px] border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h2 className="text-[14px] font-semibold text-foreground">Verified expense register</h2>
            <p className="text-[12px] text-muted-foreground">Permission-scoped settled and liquidated cash disbursements.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={exportCsv}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-3 text-[12px] transition-colors hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Download size={12} /> CSV
            </button>
            <button
              type="button"
              onClick={() => exportPdf(filtered, columns, meta)}
              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-[12px] text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Printer size={12} /> Print / PDF
            </button>
          </div>
        </div>
        <div className="border-b border-border p-3">
          <WorkspaceFilterBar
            ariaLabel="Expense report filters"
            mobileTitle="Expense filters"
            search={{
              value: search,
              onChange: setSearch,
              placeholder: "Search proposal, work, member, or category…",
              ariaLabel: "Search verified expenses",
              maxLength: 120,
            }}
            facets={[
              {
                id: "proposal",
                kind: "select",
                label: "Proposal",
                icon: <FolderKanban size={14} aria-hidden="true" />,
                value: proposal,
                defaultValue: "all",
                allLabel: "All proposals",
                options: proposals.map((item) => ({ value: item, label: item })),
                hidden: proposals.length === 0,
                onChange: setProposal,
              },
              {
                id: "member",
                kind: "select",
                label: "Member",
                icon: <UserRound size={14} aria-hidden="true" />,
                value: employee,
                defaultValue: "all",
                allLabel: "All members",
                options: employees.map((item) => ({ value: item, label: item })),
                hidden: employees.length === 0,
                onChange: setEmployee,
              },
              {
                id: "month",
                kind: "select",
                label: "Month",
                icon: <CalendarIcon size={14} aria-hidden="true" />,
                value: month,
                defaultValue: "all",
                allLabel: "All months",
                options: months.map((item) => ({ value: item, label: formatMonth(item) })),
                hidden: months.length === 0,
                onChange: setMonth,
              },
            ]}
            resultCount={filtered.length}
            totalCount={rows.length}
            resultLabel="expenses"
            onReset={() => {
              setSearch("");
              setProposal("all");
              setEmployee("all");
              setMonth("all");
            }}
            resetLabel="Clear filters"
          />
        </div>
        {!filtered.length ? (
          <BudgetEmpty illustration="search"
            title="No expenses match these filters"
            description="Clear one or more filters to restore the permission-scoped expense register."
            action={
              (search || proposal !== "all" || employee !== "all" || month !== "all") ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearch("");
                    setProposal("all");
                    setEmployee("all");
                    setMonth("all");
                  }}
                  className="inline-flex h-9 items-center rounded-lg border border-border bg-card px-3 text-[12.5px] font-semibold text-foreground hover:bg-accent"
                >
                  Clear filters
                </button>
              ) : undefined
            }
          />
        ) : (
          <BudgetTableRegion label="Expense register">
            <table className="eflow-budget-record-table min-w-[1000px] text-left">
              <thead className="bg-muted text-[11px] uppercase tracking-[0.08em] text-muted-foreground">
                <tr>
                  <th className="px-4 py-3 font-semibold">Request &amp; date</th>
                  <th className="px-3 py-3 font-semibold">Project &amp; task</th>
                  <th className="px-3 py-3 font-semibold">Recipient</th>
                  <th className="px-3 py-3 font-semibold">Category</th>
                  <th className="px-3 py-3 text-right font-semibold">Verified spent</th>
                  <th className="px-3 py-3 text-right font-semibold">
                    Returned cash
                  </th>
                  <th className="px-4 py-3 font-semibold">Receipts</th>
                </tr>
              </thead>
              <tbody>
                {pagination.pageItems.map((row) => {
                  const liquidation = data.liquidations
                    .filter((item) => item.requestId === row.id)
                    .sort((a, b) => b.version - a.version)[0];
                  return (
                    <tr
                      key={row.id}
                      className="border-t border-border/70 align-top transition-colors hover:bg-accent/60"
                    >
                      <td className="px-4 py-3">
                        <strong className="text-foreground">
                          {formatFundingRequestCode(row.requestNumber)}
                        </strong>
                        <div className="mt-1 text-muted-foreground">
                          {formatManilaDate(row.settledAt, "—")}
                        </div>
                      </td>
                      <td className="max-w-[300px] px-3 py-3">
                        <div className="font-medium text-foreground">
                          {row.proposal}
                        </div>
                        <div className="mt-1 text-muted-foreground">
                          {row.task}
                          {row.subtask ? ` → ${row.subtask}` : ""}
                        </div>
                        <div className="mt-1 truncate text-muted-foreground/75">
                          {row.purpose}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-foreground">
                        {row.employee}
                      </td>
                      <td className="px-3 py-3">
                        <div>
                          {row.expenseClasses.join(", ") ||
                            "Operational expense"}
                        </div>
                        <div className="mt-1 text-muted-foreground/75">
                          {row.categories.join(", ") || "Funded allocation"}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-right font-semibold tabular-nums text-foreground">
                        {peso.format(row.actualAmount)}
                      </td>
                      <td className="px-3 py-3 text-right text-primary tabular-nums">
                        {peso.format(row.returnedAmount)}
                      </td>
                      <td className="px-4 py-3">
                        {liquidation?.receipts.length ? (
                          <div className="flex flex-wrap gap-1">
                            {liquidation.receipts.map((receipt) => (
                              <button
                                key={receipt.id}
                                onClick={async () => {
                                  try {
                                    window.open(
                                      await createReceiptSignedUrl(
                                        receipt.filePath,
                                      ),
                                      "_blank",
                                      "noopener,noreferrer",
                                    );
                                  } catch (caught) {
                                    toast(
                                      readableUiError(
                                        caught,
                                        "Could not open receipt file.",
                                        "read",
                                      ),
                                      "error",
                                    );
                                  }
                                }}
                                className="rounded-md border border-border bg-card px-2 py-1.5 text-[11px] transition-colors hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                              >
                                {receipt.vendor} · {peso.format(receipt.amount)}
                              </button>
                            ))}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">
                            No receipt files
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </BudgetTableRegion>
        )}
        <BudgetPagination
          page={pagination.page}
          pageSize={pagination.pageSize}
          totalItems={pagination.totalItems}
          visibleCount={pagination.pageItems.length}
          noun="expense"
          onPageChange={pagination.setPage}
          onPageSizeChange={pagination.setPageSize}
        />
      </section>
    </div>
  );
}

export function BudgetExpensesReportSkeleton({
  label = "Loading expense facts",
}: {
  label?: string;
}) {
  return (
    <div role="status" aria-live="polite" aria-label={label} className="eflow-analytics space-y-4">
      <span className="sr-only">{label}</span>
      <WorkspaceHeader
        title="Verified expense register"
        description="Settled cash requests showing verified spending, returned change, and attached receipts."
      />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-hidden="true">
        {[
          "Verified spending",
          "Returned cash",
          "Receipt records",
          "People accountable",
        ].map((cardLabel) => (
          <div key={cardLabel} className="rounded-2xl border border-neutral-200 bg-white p-4 shadow-sm space-y-2">
            <div className="text-[12px] text-neutral-500">{cardLabel}</div>
            <div className="ml-auto h-6 w-28 animate-pulse rounded bg-neutral-200/80" />
            <div className="ml-auto h-3 w-36 animate-pulse rounded bg-neutral-100" />
          </div>
        ))}
      </div>
      <section
        aria-hidden="true"
        className="overflow-hidden rounded-[10px] border border-border bg-card shadow-[0_4px_6px_-4px_rgba(0,0,0,0.10)]"
      >
        <header className="eflow-analytics-filters">
          <div className="h-9 min-w-[220px] flex-1 animate-pulse rounded-md bg-neutral-100" />
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-9 w-36 animate-pulse rounded-md bg-neutral-100" />
          ))}
          <div className="h-9 w-20 animate-pulse rounded-md bg-neutral-100" />
          <div className="h-9 w-28 animate-pulse rounded-md bg-neutral-200/70" />
        </header>
        <div className="eflow-analytics-table">
          <table className="w-full min-w-[1050px] border-collapse text-left text-[12px]">
            <thead className="bg-muted text-[11px] uppercase tracking-[0.08em] text-muted-foreground">
              <tr>
                <th className="px-4 py-3 font-semibold">Expense package</th>
                <th className="px-3 py-3 font-semibold">Proposal / work</th>
                <th className="px-3 py-3 font-semibold">Accountability</th>
                <th className="px-3 py-3 font-semibold">Classification</th>
                <th className="px-3 py-3 text-right font-semibold">Actual</th>
                <th className="px-3 py-3 text-right font-semibold">Returned</th>
                <th className="px-4 py-3 font-semibold">Evidence</th>
              </tr>
            </thead>
            <tbody>
              {[0, 1, 2, 3, 4].map((row) => (
                <tr key={row} className="border-t border-border/70 align-top">
                  <td className="px-4 py-3 space-y-1.5">
                    <div className="h-3.5 w-20 animate-pulse rounded bg-neutral-200/80" />
                    <div className="h-2.5 w-16 animate-pulse rounded bg-neutral-100" />
                  </td>
                  <td className="px-3 py-3 space-y-1.5">
                    <div className="h-3.5 w-44 animate-pulse rounded bg-neutral-200/80" />
                    <div className="h-3 w-36 animate-pulse rounded bg-neutral-100" />
                  </td>
                  <td className="px-3 py-3">
                    <div className="h-3.5 w-28 animate-pulse rounded bg-neutral-100" />
                  </td>
                  <td className="px-3 py-3 space-y-1.5">
                    <div className="h-3.5 w-32 animate-pulse rounded bg-neutral-100" />
                    <div className="h-2.5 w-24 animate-pulse rounded bg-neutral-100" />
                  </td>
                  <td className="px-3 py-3">
                    <div className="ml-auto h-3.5 w-20 animate-pulse rounded bg-neutral-200/80" />
                  </td>
                  <td className="px-3 py-3">
                    <div className="ml-auto h-3.5 w-16 animate-pulse rounded bg-neutral-100" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="h-6 w-28 animate-pulse rounded-md bg-neutral-100" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function unique(values: string[]) {
  return Array.from(new Set(values.filter(Boolean))).sort((a, b) =>
    a.localeCompare(b),
  );
}
function formatMonth(value: string) {
  return new Date(`${value}-01T00:00:00+08:00`).toLocaleDateString('en-US', {
    timeZone: MANILA_TIMEZONE,
    month: "long",
    year: "numeric",
  });
}
