import { TaskDetailDrawer } from "../../task-inspector";
import * as React from "react";
import { Workflow } from "lucide-react";
import {
  WorkspaceFilterBar,
  type WorkspaceFilterFacet,
} from "../../../components/ui/filters";
import { useAuth } from "../../../contexts/AuthContext";
import type { UserProfile } from "../../../types";
import {
  getTaskTeamMemberIds,
  ScopedTaskKanban,
} from "../../tasks";
import type { CommittedProposalDeliverySummary } from "../selectors/deliveryProgress";
import {
  countOverdueDeliveryTasks,
  filterCommittedProposalBoardTasks,
} from "../selectors/deliveryBoard";

export function CommittedProposalBoard({
  delivery,
  profiles,
  readOnly = false,
}: {
  delivery: CommittedProposalDeliverySummary;
  profiles: UserProfile[];
  readOnly?: boolean;
}) {
  const { user, userProfile } = useAuth();
  const [query, setQuery] = React.useState("");
  const [projectId, setProjectId] = React.useState("all");
  const [selectedTaskId, setSelectedTaskId] = React.useState<string | null>(
    null,
  );
  const currentUserId = user?.id || userProfile?.id || "";
  const boardRole = [
    "head",
    "head",
  ].includes(userProfile?.role || "")
    ? "head"
    : "member";

  const visibleTasks = React.useMemo(() => {
    return filterCommittedProposalBoardTasks(
      delivery.tasks,
      query,
      projectId,
    );
  }, [delivery.tasks, projectId, query]);

  const selectedTask = selectedTaskId
    ? delivery.tasks.find((task) => task.id === selectedTaskId) || null
    : null;
  const canPostProgress = Boolean(
    !readOnly &&
      selectedTask &&
      currentUserId &&
      getTaskTeamMemberIds(selectedTask).includes(currentUserId),
  );
  const overdueCount = countOverdueDeliveryTasks(delivery.tasks);
  const hasFilters = Boolean(query.trim() || projectId !== "all");
  const clearFilters = () => {
    setQuery("");
    setProjectId("all");
  };
  const boardFacets: WorkspaceFilterFacet[] = React.useMemo(
    () => [
      {
        id: "project",
        kind: "select",
        label: "Project",
        value: projectId,
        defaultValue: "all",
        allLabel: "All proposal projects",
        options: delivery.projects.map((project) => ({
          value: project.id,
          label: project.title,
        })),
        hidden: delivery.projects.length <= 1 && projectId === "all",
        onChange: setProjectId,
      },
    ],
    [delivery.projects, projectId],
  );

  return (
    <div className="space-y-4">
      {/* Board Pulse Strip */}
      <div className="eflow-health-strip">
        <div className="eflow-health-item">
          <span className="eflow-health-item-label">Remaining tasks</span>
          <span className="eflow-health-item-value">
            {delivery.remainingTaskCount}
          </span>
        </div>

        <div className="eflow-health-item">
          <span className="eflow-health-item-label">In review</span>
          <div className="flex items-center gap-1.5">
            <span className="eflow-health-item-value text-blue-600">
              {delivery.awaitingReviewCount}
            </span>
            <span className="text-xs text-secondary">waiting</span>
          </div>
        </div>

        <div className="eflow-health-item">
          <span className="eflow-health-item-label">Approved tasks</span>
          <div className="flex items-center gap-1.5">
            <span className="eflow-health-item-value text-emerald-600">
              {delivery.completedTaskCount}
            </span>
            <span className="text-xs text-secondary">
              ({delivery.progress}%)
            </span>
          </div>
        </div>

        <div className="eflow-health-item">
          <span className="eflow-health-item-label">Overdue</span>
          <div className="flex items-center gap-1.5">
            <span
              className={`eflow-health-item-value ${overdueCount > 0 ? "text-red-600" : "text-neutral-900"}`}
            >
              {overdueCount}
            </span>
          </div>
        </div>
      </div>

      <section className="eflow-section-card">
        <header className="space-y-3">
          <div>
            <h2>Delivery Kanban board</h2>
            <p className="m-0 mt-1 text-xs text-secondary">
              Live task execution board grouped by status across all operational projects in this proposal.
            </p>
          </div>

          <WorkspaceFilterBar
            compact
            disableMobileSheet
            ariaLabel="Filter proposal delivery tasks"
            search={{
              value: query,
              onChange: setQuery,
              placeholder: "Search delivery tasks…",
              ariaLabel: "Search proposal tasks",
            }}
            facets={boardFacets}
            resultCount={visibleTasks.length}
            totalCount={delivery.tasks.length}
            resultLabel="tasks"
            onReset={clearFilters}
            resetLabel="Clear filters"
          />
        </header>

        <div className="p-4">
          {visibleTasks.length > 0 ? (
            <ScopedTaskKanban
              tasks={visibleTasks}
              profiles={profiles}
              role={boardRole}
              currentUserId={currentUserId}
              currentUserName={
                userProfile?.full_name || userProfile?.fullName || ""
              }
              readOnly={readOnly}
              onOpenTask={(task) => setSelectedTaskId(task.id)}
            />
          ) : (
            <div className="py-16 text-center">
              <Workflow size={28} className="mx-auto text-neutral-300" />
              <div className="mt-3 text-sm font-semibold text-neutral-800">
                No matching delivery tasks
              </div>
              <p className="mt-1 text-xs text-secondary">
                Clear the search query or select another project filter.
              </p>
              {hasFilters && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="mt-3 inline-flex min-h-9 items-center rounded-lg border border-neutral-200 bg-white px-3 text-xs font-medium text-neutral-700 hover:bg-neutral-50"
                >
                  Clear filters
                </button>
              )}
            </div>
          )}
        </div>
      </section>

      {selectedTask && (
        <TaskDetailDrawer
          task={selectedTask}
          onClose={() => setSelectedTaskId(null)}
          canReview={false}
          canPostProgress={canPostProgress}
          canDiscuss={true}
          readOnly={readOnly}
        />
      )}
    </div>
  );
}
