import { useMemo, useState } from "react";
import {
  BarChart3,
  Calendar as CalendarIcon,
  FolderKanban,
  Tag,
  UserRound,
  UsersRound,
} from "lucide-react";
import {
  WorkspaceFilterBar,
  type FilterCustomChip,
  type WorkspaceFilterFacet,
} from "../../../components/ui/filters";
import { formatManilaDate } from "../../../shared/calendarDisplay";
import { useAnalyticsFunding } from "../hooks/useAnalyticsFunding";
import {
  deliveryRows,
  filterDeliveryRows,
  peopleDelivery,
  completionTrend,
  deadlineBucket,
} from "../selectors/deliveryAnalytics";
import { AnalyticsDonut, AnalyticsBars } from "./AnalyticsCharts";
import { AnalyticsTables } from "./AnalyticsTables";
import { ProjectAnalysis } from "./ProjectAnalysis";
import {
  EMPTY_ANALYTICS_FILTERS,
  type AnalyticsInput,
  type AnalyticsFilters,
} from "../types";
import { orderedStatusLabels, resolveStatus, useWorkStatuses } from "../../work-status";
import type { Task } from "../../tasks";
import "../analytics.css";
const labels: Record<string, string> = {
  todo: "Not started",
  pending_assignment: "Unassigned",
  in_progress: "In progress",
  stuck: "Stuck",
  for_review: "Awaiting approval",
  changes_requested: "Changes requested",
  completed: "Completed",
};
const colors: Record<string, string> = {
  todo: "var(--eflow-text-muted, #5d706c)",
  pending_assignment: "#6d5c9a",
  in_progress: "var(--eflow-chart-2, #2767a7)",
  stuck: "var(--eflow-chart-5, #c92a3a)",
  for_review: "var(--eflow-chart-4, #b65b08)",
  changes_requested: "#a8572a",
  completed: "var(--eflow-primary, #0c6f6b)",
};
export function DeliveryAnalytics({
  input,
  onOpenTask,
  onOpenProject,
  onSelectPerson,
  overview = false,
  projectAnalysis = false,
  initialTable = "projects",
  fixedProject,
  error,
  loading = false,
}: {
  input: AnalyticsInput;
  onOpenTask: (task: Task) => void;
  onOpenProject?: (id: string) => void;
  onSelectPerson?: (id: string) => void;
  overview?: boolean;
  projectAnalysis?: boolean;
  initialTable?: "projects" | "people" | "tasks";
  fixedProject?: string;
  error?: string;
  loading?: boolean;
}) {
  const [filters, setFilters] = useState<AnalyticsFilters>({
      ...EMPTY_ANALYTICS_FILTERS,
      project: fixedProject || "",
    }),
    [table, setTable] = useState(initialTable),
    [trendIds, setTrendIds] = useState<string[] | null>(null),
    [limit, setLimit] = useState(25),
    [showDetails, setShowDetails] = useState(!overview),
    [special, setSpecial] = useState("");
  const selectedProject = (projectAnalysis || fixedProject)
    ? input.projects.find(project => project.id === (fixedProject || filters.project))
    : undefined;
  const showProjectAnalysis = !!selectedProject && !error && !loading;
  const all = useMemo(() => deliveryRows(input), [input]),
    rows = useMemo(() => filterDeliveryRows(all, filters), [all, filters]);
  const people = useMemo(
      () =>
        peopleDelivery(rows, input.people).filter(
          (p) => !filters.person || p.id === filters.person,
        ),
      [rows, input.people, filters.person],
    ),
    trend = completionTrend(rows, input.now);
  const update = (patch: Partial<AnalyticsFilters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setTrendIds(null);
    setSpecial("");
    setLimit(25);
  };
  const showTasks = (patch: Partial<AnalyticsFilters>) => {
    update(patch);
    setShowDetails(true);
    setTable("tasks");
  };
  const projectOptions = useMemo(
    () => input.projects.map((project) => ({ value: project.id, label: project.title })),
    [input.projects],
  );
  const personOptions = useMemo(
    () => input.people.map((person) => ({ value: person.id, label: person.name })),
    [input.people],
  );
  const overdueCount = useMemo(
    () => all.filter((r) => r.overdue).length,
    [all],
  );
  const SPECIAL_LABELS: Record<string, string> = {
    prerequisites: "Prerequisites pending",
    active: "Open work only",
    unassigned: "Needs a task lead",
    today: "Due today",
    soon: "Due soon",
  };
  const externalChips: FilterCustomChip[] = [];
  if (special) {
    externalChips.push({
      id: "special",
      label: SPECIAL_LABELS[special] || special,
      onRemove: () => setSpecial(""),
    });
  }
  if (trendIds) {
    externalChips.push({
      id: "trend-week",
      label: `Selected week (${trendIds.length})`,
      onRemove: () => setTrendIds(null),
    });
  }
  const resetAllFilters = () => {
    setFilters({
      ...EMPTY_ANALYTICS_FILTERS,
      project: fixedProject || "",
    });
    setTrendIds(null);
    setSpecial("");
    setLimit(25);
  };
  const invalidRange =
    !!filters.from && !!filters.to && filters.from > filters.to;
  const trusted = !error && !loading && !invalidRange,
    shown = (
      trendIds ? rows.filter((r) => trendIds.includes(r.task.id)) : rows
    ).filter((r) => {
      if (!special) return true;
      if (special === "prerequisites")
        return r.prerequisites.length > 0 || r.missingPrerequisites > 0;
      if (special === "active") return r.state !== "completed";
    if (special === "unassigned")
        return !r.task.assigneeId && !r.task.recommendationLeadId;
      return deadlineBucket(r, input.now) === special;
    });
  const {definitions}=useWorkStatuses();
  const states = orderedStatusLabels(definitions,labels).map(({id,label}) => ({
    id,
    label,
    color: resolveStatus(definitions,id,label).color ?? colors[id],
    value: rows.filter((r) => r.state === id).length,
  }));
  const projects = input.projects
    .filter(
      (p) =>
        (!fixedProject || p.id === fixedProject) &&
        (!filters.project || p.id === filters.project),
    )
    .map((project) => {
      const own = rows.filter((r) => r.project?.id === project.id);
      return {
        project,
        own,
        done: own.filter((r) => r.state === "completed").length,
      };
    });
  const funding = useAnalyticsFunding(
    trusted && showDetails && !showProjectAnalysis
      ? table === "projects"
        ? projects.slice(0, limit).map((p) => p.project.id)
        : table === "tasks"
          ? shown
              .slice(0, limit)
              .flatMap((r) => (r.project ? [r.project.id] : []))
          : []
      : [],
  );
  const metrics = [
    {
      label: "Active projects",
      value: projects.filter(
        (p) => !["completed", "archived"].includes(p.project.status),
      ).length,
      click: () => {
        setShowDetails(true);
        setTable("projects");
      },
    },
    {
      label: "Completed tasks",
      value: rows.filter((r) => r.state === "completed").length,
      click: () => showTasks({ status: "completed" }),
    },
    {
      label: "Overdue tasks",
      value: rows.filter((r) => r.overdue).length,
      click: () => showTasks({ status: "", overdue: true }),
    },
    {
      label: "Awaiting approval",
      value: rows.filter((r) => r.state === "for_review").length,
      click: () => showTasks({ status: "for_review" }),
    },
    {
      label: "Prerequisites pending",
      value: rows.filter(
        (r) => r.prerequisites.length || r.missingPrerequisites,
      ).length,
      click: () => {
        showTasks({});
        setSpecial("prerequisites");
      },
    },
    {
      label: "Needs a task lead",
      value: rows.filter(
        (r) => !r.task.assigneeId && !r.task.recommendationLeadId,
      ).length,
      click: () => {
        showTasks({ status: "" });
        setSpecial("unassigned");
      },
    },
  ];
  return (
    <div
      className="ea-workspace"
      aria-label="Delivery analytics"
      aria-busy={loading}
    >
      {error && (
        <div role="alert" className="ea-warning ea-error">
          Analytics could not be fully loaded. {error} Charts and comparisons
          are hidden until the source records can be verified.
        </div>
      )}
      {invalidRange && !showProjectAnalysis && (
        <p role="alert" className="ea-warning ea-error">
          The end date must be on or after the start date.
        </p>
      )}
      {loading && (
        <p role="status" className="ea-help">
          Loading analytics…
        </p>
      )}
      {showProjectAnalysis && selectedProject && (
        <>
          {!fixedProject && (
            <WorkspaceFilterBar
              ariaLabel="Project analysis scope"
              facets={[
                {
                  id: "project",
                  kind: "select",
                  label: "Project",
                  icon: <FolderKanban size={14} aria-hidden="true" />,
                  value: filters.project,
                  allLabel: "All projects",
                  options: projectOptions,
                  alwaysShowChip: true,
                  removable: true,
                  onChange: (value) => update({ project: value }),
                },
              ]}
              onReset={() => update({ project: "" })}
              resetLabel="All projects"
            />
          )}
          <ProjectAnalysis key={selectedProject.id} project={selectedProject} input={input} onOpenTask={onOpenTask}
            onOpenProject={onOpenProject && (() => onOpenProject(selectedProject.id))} />
        </>
      )}
      {!showProjectAnalysis && <>
      <div className="ea-metrics">
        {metrics.map((item) => (
          <button
            key={item.label}
            type="button"
            disabled={!trusted}
            onClick={item.click}
          >
            <span>{item.label}</span>
            <strong>{trusted ? item.value : "—"}</strong>
          </button>
        ))}
      </div>
      {!overview && (
        <WorkspaceFilterBar
          ariaLabel="Analytics filters"
          mobileTitle="Analytics filters"
          search={{
            value: filters.query,
            onChange: (query) => update({ query }),
            placeholder: "Search task, project, or lead…",
            ariaLabel: "Search task, project, or lead",
            maxLength: 120,
          }}
          facets={
            [
              {
                id: "overdue",
                kind: "toggle",
                label: "Overdue",
                activeLabel: "Overdue only",
                checked: filters.overdue,
                count: overdueCount,
                tone: "danger",
                pinned: true,
                onChange: (overdue) => update({ overdue }),
              },
              {
                id: "project",
                kind: "select",
                label: "Project",
                icon: <FolderKanban size={14} aria-hidden="true" />,
                value: filters.project,
                allLabel: "All projects",
                options: projectOptions,
                hidden: Boolean(fixedProject || showProjectAnalysis || projectOptions.length === 0),
                onChange: (project) => update({ project }),
              },
              {
                id: "person",
                kind: "select",
                label: "Person",
                icon: <UserRound size={14} aria-hidden="true" />,
                value: filters.person,
                allLabel: "All people",
                options: personOptions,
                hidden: personOptions.length === 0,
                onChange: (person) => update({ person }),
              },
              {
                id: "status",
                kind: "select",
                label: "Status",
                icon: <Tag size={14} aria-hidden="true" />,
                value: filters.status,
                allLabel: "All statuses",
                options: states.map(({ id, label }) => ({ value: id, label })),
                onChange: (status) => update({ status }),
              },
              {
                id: "deadline",
                kind: "date-range",
                label: "Deadline",
                icon: <CalendarIcon size={14} aria-hidden="true" />,
                from: filters.from,
                to: filters.to,
                fromLabel: "From",
                toLabel: "To",
                presetMode: "upcoming",
                onChange: ({ from, to }) => update({ from, to }),
              },
            ] satisfies WorkspaceFilterFacet[]
          }
          externalChips={externalChips}
          resultCount={shown.length}
          totalCount={all.length}
          resultLabel="tasks"
          onReset={resetAllFilters}
          resetLabel="Clear filters"
        />
      )}
      {trusted && (
        <>
          <div className="ea-grid">
            <AnalyticsDonut
              title="Task status"
              items={states}
              onSelect={(id) => showTasks({ status: id, overdue: false })}
            />
            <AnalyticsBars
              title="Project completion"
              unit="completed"
              items={projects.map(({ project, own, done }) => ({
                id: project.id,
                label: project.title,
                value: done,
                total: own.length,
                secondary: `${done} of ${own.length} tasks complete · ${own.length ? Math.round((done / own.length) * 100) : 0}%`,
              }))}
              onSelect={(id) => {
                showTasks({ project: id, status: "" });
              }}
            />
            <AnalyticsBars
              title="Team workload"
              items={people
                .slice()
                .sort(
                  (a, b) => b.active - a.active || a.name.localeCompare(b.name),
                )
                .map((p) => ({
                  id: p.id,
                  label: p.name,
                  value: p.active,
                  secondary: `${p.overdue} overdue · ${p.contributing} contributing`,
                }))}
              onSelect={(id) => {
                showTasks({ person: id, status: "" });
              setSpecial("active");
              }}
            />
            <AnalyticsBars
              title="Weekly completions"
              unit="completed"
              items={trend.map((week) => ({
                id: week.from,
                label: week.label,
                value: week.count,
                secondary: `${formatManilaDate(week.from, week.from)} to ${formatManilaDate(week.to, week.to)}`,
              }))}
              onSelect={(id) => {
                setTrendIds(trend.find((w) => w.from === id)?.ids || []);
                setSpecial("");
                setShowDetails(true);
                setTable("tasks");
              }}
            />
          </div>
          <p className="ea-help">
            Select any chart segment or bar to filter the table below.
          </p>
          {overview && (
            <div className="ea-grid">
              <AnalyticsBars
                title="Deadline overview"
                items={[
                  {
                    id: "overdue",
                    label: "Overdue",
                    value: rows.filter((r) => r.overdue).length,
                  },
                  {
                    id: "today",
                    label: "Due today",
                    value: rows.filter(
                      (r) => deadlineBucket(r, input.now) === "today",
                    ).length,
                  },
                  {
                    id: "soon",
                    label: "Due in the next 7 days",
                    value: rows.filter(
                      (r) => deadlineBucket(r, input.now) === "soon",
                    ).length,
                  },
                ]}
                onSelect={(id) => {
                  showTasks({ overdue: id === "overdue", status: "" });
                  if (id !== "overdue") setSpecial(id);
                }}
              />
              <section className="ea-panel ea-panel--chart">
                <h2>Needs attention</h2>
                {rows.some(
                  (r) =>
                    r.overdue ||
                    r.state === "stuck" ||
                    r.prerequisites.length ||
                    r.state === "for_review",
                ) ? (
                  <ul className="ea-attention-list">
                    {rows
                      .filter(
                        (r) =>
                          r.overdue ||
                          r.state === "stuck" ||
                          r.prerequisites.length ||
                          r.state === "for_review",
                      )
                      .slice(0, 6)
                      .map((r) => (
                        <li key={r.task.id}>
                          <button
                            type="button"
                            className="ea-link"
                            onClick={() => onOpenTask(r.task)}
                          >
                            {r.task.title}
                          </button>
                          <small className="ea-help">
                            {r.overdue
                              ? `${r.overdueDays} days overdue`
                              : r.prerequisites.length
                                ? "Prerequisites pending"
                                : resolveStatus(
                                    definitions,
                                    r.state,
                                    labels[r.state],
                                    r.task.customStatusId,
                                  ).label}
                          </small>
                        </li>
                      ))}
                  </ul>
                ) : (
                  <p className="ea-empty">No tasks need attention.</p>
                )}
              </section>
            </div>
          )}
          {showDetails && (
            <>
              <div
                className="ea-tabs"
                role="group"
                aria-label="Analytics tables"
              >
                {[
                  { id: "projects", label: "Projects", icon: FolderKanban },
                  { id: "people", label: "People", icon: UsersRound },
                  { id: "tasks", label: "Tasks", icon: BarChart3 },
                ].map(({ id, label, icon: Icon }) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={table === id}
                    onClick={() => {
                      setTable(id as typeof table);
                      setLimit(25);
                    }}
                  >
                    <Icon size={16} />
                    {label}
                  </button>
                ))}
              </div>
              <AnalyticsTables
                table={table}
                projects={projects}
                people={people}
                shown={shown}
                limit={limit}
                input={input}
                funding={funding}
                trendIds={trendIds}
                onOpenProject={(id) =>
                  onOpenProject ? onOpenProject(id) : showTasks({ project: id })
                }
                onSelectPerson={onSelectPerson}
                onOpenTask={onOpenTask}
                showTasks={showTasks}
                clearWeek={() => setTrendIds(null)}
              />
              {(table === "projects"
                ? projects.length
                : table === "people"
                  ? people.length
                  : shown.length) > limit && (
                <button
                  type="button"
                  className="ea-button"
                  onClick={() => setLimit((n) => n + 25)}
                >
                  Show 25 more rows
                </button>
              )}
            </>
          )}
        </>
      )}
      </>}
    </div>
  );
}
