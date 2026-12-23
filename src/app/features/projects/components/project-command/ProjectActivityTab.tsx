import { useEffect, useRef, useState } from "react";
import { Button } from "../../../../components/ui/button";
import {
  EmptyWorkspaceState,
  StatusPill,
  WorkspaceHeader,
} from "../../../../components/ui/workspace";
import { useAuth } from "../../../../contexts/AuthContext";
import { useWorkspaceScope } from "../../../workspaces";
import {
  DEFAULT_ACTIVITY_FILTERS,
  type ActivityFilters,
} from "../../activity/types";
import { useActivityPage } from "../../activity/useActivityPage";
import { fetchActivityPrint } from "../../activity/activityService";
import {
  buildActivityPrint,
  formatActivityTime,
} from "../../activity/activityPrint";
import { ActivityPrintPreview } from "../../activity/ActivityPrintPreview";
import { ActivityFilterControls } from "../../activity/ActivityFilterControls";
import type { ProjectCommandData } from "./types";
import "../../../../components/ui/workspace/analyticalWorkspace.css";

function ProjectActivityTableSkeleton({ timezone }: { timezone: string }) {
  const pulse = "animate-pulse rounded bg-muted";
  return (
    <div role="status" aria-label="Loading activity history" aria-busy="true">
      <span className="sr-only">Loading activity history</span>
      <div className="eflow-analytics-table" aria-hidden="true">
        <table>
          <thead>
            <tr>
              <th>What changed</th>
              <th>Changed by</th>
              <th>Type</th>
              <th>Occurred ({timezone})</th>
            </tr>
          </thead>
          <tbody>
            {[0, 1, 2, 3, 4].map((row) => (
              <tr key={row}>
                <td className="space-y-1.5">
                  <span className={`block h-4 w-48 ${pulse}`} />
                  <span className={`block h-3 w-72 max-w-full ${pulse}`} />
                </td>
                <td>
                  <span className={`inline-block h-3.5 w-28 ${pulse}`} />
                </td>
                <td>
                  <span className={`inline-block h-5 w-16 rounded-full ${pulse}`} />
                </td>
                <td>
                  <span className={`inline-block h-3.5 w-32 ${pulse}`} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <footer className="eflow-analytics-pagination" aria-hidden="true">
        <span className={`inline-block h-4 w-40 ${pulse}`} />
        <span className={`inline-block h-8 w-20 rounded-md ${pulse}`} />
        <span className={`inline-block h-8 w-16 rounded-md ${pulse}`} />
      </footer>
    </div>
  );
}

export function ProjectActivityTab({ data, auditTrail }: { data: ProjectCommandData; auditTrail?: boolean }) {
  return (
    <ProjectActivityHistory
      projectId={data.project.id}
      title={data.project.title}
      auditTrail={auditTrail}
    />
  );
}
export function ProjectActivityHistory({
  projectId,
  title,
  auditTrail = false,
}: {
  projectId: string;
  title: string;
  auditTrail?: boolean;
}) {
  const { user } = useAuth();
  const context = useWorkspaceScope();
  return (
    <Activity
      key={`${user?.id}:${context?.workspace.id}:${projectId}`}
      auditTrail={auditTrail}
      data={{ project: { id: projectId, title } }}
      workspace={context?.workspace.name || "Office project"}
      timezone={context?.workspace.timezone || "Asia/Manila"}
    />
  );
}
function Activity({
  data,
  workspace,
  timezone,
  auditTrail,
}: {
  data: { project: { id: string; title: string } };
  workspace: string;
  timezone: string;
  auditTrail: boolean;
}) {
  const [filters, setFilters] = useState<ActivityFilters>({
      ...DEFAULT_ACTIVITY_FILTERS,
      timezone,
    }),
    [size, setSize] = useState(25);
  const history = useActivityPage(data.project.id, filters, size);
  const [scope, setScope] = useState<"all" | "page">("all"),
    [printing, setPrinting] = useState(false),
    [printStatus, setPrintStatus] = useState(""),
    [printError, setPrintError] = useState(""),
    [preview, setPreview] = useState("");
  const generation = useRef(0);
  useEffect(() => {
    const clear = () => {
      generation.current++;
      setPrinting(false);
      setPreview("");
    };
    window.addEventListener("eflow-project-access-changed", clear);
    window.addEventListener("focus", clear);
    return () => {
      clear();
      window.removeEventListener("eflow-project-access-changed", clear);
      window.removeEventListener("focus", clear);
    };
  }, []);
  useEffect(() => {
    if (!history.data) return;
    const timer = window.setTimeout(
      () => {
        generation.current++;
        setPreview("");
        history.refresh();
      },
      Math.max(0, Date.parse(history.data.expiresAt) - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [history.data?.snapshot]);
  useEffect(() => {
    if (history.error) {
      generation.current++;
      setPrinting(false);
      setPreview("");
    }
  }, [history.error]);
  const change = (patch: Partial<ActivityFilters>) => {
    generation.current++;
    setPrinting(false);
    setPreview("");
    setPrintError("");
    setFilters((prior) => ({ ...prior, ...patch }));
  };
  const prepare = async () => {
    if (!history.data) return;
    const revision = ++generation.current;
    setPrinting(true);
    setPrintError("");
    setPreview("");
    try {
      const rows = await fetchActivityPrint(
        data.project.id,
        filters,
        history.data,
        scope,
        (loaded, total) => {
          if (revision === generation.current)
            setPrintStatus(`Preparing ${loaded} of ${total} events…`);
        },
      );
      if (revision === generation.current)
        setPreview(
          buildActivityPrint(
            rows,
            data.project.title,
            workspace,
            timezone,
            filters,
            history.data,
            scope,
          ),
        );
    } catch (error) {
      if (revision === generation.current)
        setPrintError(
          `Print preparation failed; no partial document was created. ${error instanceof Error ? error.message : ""}`,
        );
    } finally {
      if (revision === generation.current) {
        setPrinting(false);
        setPrintStatus("");
      }
    }
  };
  return (
    <section
      className="eflow-analytics eflow-activity"
      aria-label={auditTrail ? "Audit Trail" : "Project activity"}
    >
      <WorkspaceHeader
        title={auditTrail ? "Audit Trail" : "Project activity"}
        description={auditTrail ? "Who changed this project or its tasks, what changed, and when." : "Authorized audit, status, progress, review and delegation history."}
        actions={
          <Button
            variant="outline"
            onClick={() => {
              generation.current++;
              setPrinting(false);
              setPreview("");
              history.refresh();
            }}
          >
            Refresh history
          </Button>
        }
      />
      <ActivityFilterControls
        filters={filters}
        resultCount={history.data?.total}
        onChange={change}
      />
      <p className="eflow-analytics-caption">
        {workspace} · {timezone}. History is frozen until Refresh history; new
        events appear on refresh.
      </p>
      {history.loading && !history.data && (
        <ProjectActivityTableSkeleton timezone={timezone} />
      )}
      {history.error && (
        <div className="eflow-analytics-error" role="alert">
          {history.error}
          <Button variant="outline" onClick={history.retry}>
            Retry history
          </Button>
          <Button variant="ghost" onClick={history.refresh}>
            Start fresh history
          </Button>
        </div>
      )}
      {history.data && (
        <>
          <div
            className="eflow-analytics-table"
            role="region"
            aria-label="Activity events"
            tabIndex={0}
          >
            <table>
              <thead>
                <tr>
                  <th>What changed</th>
                  <th>Changed by</th>
                  <th>Type</th>
                  <th>Occurred ({timezone})</th>
                </tr>
              </thead>
              <tbody>
                {history.data.events.map((item) => (
                  <tr key={item.id} data-event-id={item.id}>
                    <td>
                      <strong>{item.title}</strong>
                      <p className="whitespace-pre-line">{item.detail}</p>
                    </td>
                    <td>{item.actorName}</td>
                    <td>
                      <StatusPill
                        label={
                          item.kind === "submission" ? "Review" : item.kind
                        }
                        tone={
                          item.kind === "submission" ? "warning" : "neutral"
                        }
                      />
                    </td>
                    <td>
                      <time dateTime={new Date(item.occurredAt).toISOString()}>
                        {formatActivityTime(item.occurredAt, timezone)}
                      </time>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!history.data.events.length && (
            <EmptyWorkspaceState illustration="search"
              title="No activity matches these filters"
              description="Change the search, type or dates to see other events."
            />
          )}
          <footer className="eflow-analytics-pagination">
            <p role="status">
              {history.data.total
                ? `${history.data.page * size + 1}–${history.data.page * size + history.data.events.length} of ${history.data.total} events`
                : "0 matching events"}{" "}
              · Page {history.data.page + 1}
            </p>
            <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--eflow-text-secondary)]">
              <span>Rows</span>
              <select
                aria-label="Events per page"
                className="h-8 rounded-md border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-2 text-[12px] text-[var(--eflow-text)]"
                value={size}
                onChange={(e) => {
                  generation.current++;
                  setPreview("");
                  setPrinting(false);
                  setSize(Number(e.target.value));
                }}
              >
                {[25, 50, 100].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <Button
              variant="outline"
              disabled={history.data.page === 0}
              onClick={() => {
                generation.current++;
                setPrinting(false);
                setPreview("");
                history.go(history.data!.page - 1);
              }}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              disabled={!history.data.more}
              onClick={() => {
                generation.current++;
                setPrinting(false);
                setPreview("");
                history.go(history.data!.page + 1);
              }}
            >
              Next
            </Button>
          </footer>
          <div className="eflow-analytics-filters">
            <label>
              Print scope
              <select
                className="eflow-control"
                value={scope}
                onChange={(e) => {
                  generation.current++;
                  setPrinting(false);
                  setPreview("");
                  setScope(e.target.value as "all" | "page");
                }}
              >
                <option value="all">All matching events</option>
                <option value="page">Current page only</option>
              </select>
            </label>
            <Button disabled={printing} onClick={() => void prepare()}>
              Prepare print
            </Button>
            {printing && (
              <p role="status">{printStatus || "Preparing history…"}</p>
            )}
          </div>
        </>
      )}
      {printError && (
        <p role="alert" className="eflow-analytics-error">
          {printError}
        </p>
      )}
      {preview && (
        <ActivityPrintPreview html={preview} onClose={() => setPreview("")} />
      )}
    </section>
  );
}
