import { EmptyState } from '../../../../components/ui/EmptyState';
import {
  WorkspaceFilterBar,
  type WorkspaceFilterFacet,
} from '../../../../components/ui/filters';
import { ShieldAlert, UsersRound } from "lucide-react";
import { useMemo, useState } from "react";
import type { SkillCoverageRow } from "../../types";

export function SkillCoveragePanel({ rows }: { rows: SkillCoverageRow[] }) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | SkillCoverageRow["coverage"]>("all");
  const filtered = useMemo(
    () =>
      rows.filter(
        (row) =>
          (filter === "all" || row.coverage === filter) &&
          (!search.trim() ||
            `${row.skill} ${row.employeeNames.join(" ")}`
              .toLowerCase()
              .includes(search.trim().toLowerCase())),
      ),
    [filter, rows, search],
  );

  const facets: WorkspaceFilterFacet[] = useMemo(
    () => [
      {
        id: "coverage",
        kind: "select",
        label: "Coverage",
        value: filter,
        defaultValue: "all",
        allLabel: "All coverage",
        options: [
          { value: "single_point", label: "Single-person risk" },
          { value: "limited", label: "Limited coverage" },
          { value: "covered", label: "Covered" },
        ],
        onChange: (value) => setFilter(value as typeof filter),
      },
    ],
    [filter],
  );

  const hasFilters = Boolean(search.trim() || filter !== "all");
  const clearFilters = () => {
    setSearch("");
    setFilter("all");
  };

  return (
    <section className="rounded-xl border border-neutral-200 bg-white">
      <div className="space-y-3 border-b border-neutral-100 p-4">
        <div className="min-w-0">
          <h2 className="text-[16px] font-semibold text-neutral-900">Skills and continuity coverage</h2>
          <p className="mt-0.5 text-[12px] text-neutral-500">Profile skills and manager-confirmed tags currently available to AI assignment matching.</p>
        </div>
        <WorkspaceFilterBar
          compact
          disableMobileSheet
          ariaLabel="Filter skills coverage"
          search={{
            value: search,
            onChange: setSearch,
            placeholder: "Search skills or people…",
            ariaLabel: "Search skills",
          }}
          facets={facets}
          resultCount={filtered.length}
          totalCount={rows.length}
          resultLabel="skills"
          onReset={clearFilters}
          resetLabel="Clear"
        />
      </div>
      <div className="divide-y divide-neutral-100">
        {filtered.map((row) => {
          const tone = row.coverage === "single_point" ? "bg-red-50 text-red-700" : row.coverage === "limited" ? "bg-amber-50 text-amber-700" : "bg-emerald-50 text-emerald-700";
          return (
            <div key={row.skill} className="flex flex-wrap sm:flex-nowrap items-center gap-2.5 sm:gap-3 px-4 py-3">
              <div className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg ${tone}`}>
                {row.coverage === "single_point" ? <ShieldAlert size={14} /> : <UsersRound size={14} />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-neutral-800">{row.skill}</div>
                <div className="mt-0.5 truncate text-[12px] text-neutral-500">{row.employeeNames.join(", ")}</div>
              </div>
              <span className={`shrink-0 rounded-[6px] border px-2 py-1 text-[12px] font-medium ${tone}`}>
                {row.coverage === "single_point" ? "Single-person dependency" : row.coverage === "limited" ? "2 people" : `${row.employeeIds.length} people`}
              </span>
            </div>
          );
        })}
        {filtered.length === 0 && (
          <EmptyState
            illustration="search"
            size="compact"
            title="No skills match these filters."
            action={
              hasFilters ? (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="inline-flex min-h-9 items-center rounded-lg border border-neutral-200 bg-white px-3 text-xs font-medium text-neutral-700 hover:bg-neutral-50"
                >
                  Clear filters
                </button>
              ) : undefined
            }
          />
        )}
      </div>
    </section>
  );
}
