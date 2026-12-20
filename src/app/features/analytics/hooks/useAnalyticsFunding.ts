import { useEffect, useRef, useState } from "react";
import { useAuth } from "../../../contexts/AuthContext";
import { supabase } from "../../../../lib/supabase";
import { projectFlowCall, type ProjectFlow } from "../../project-setup";

export type FundingSummary = Pick<ProjectFlow, "total" | "allocated" | "released" | "spent"> & {
  id: string;
  taskFunding: { taskId: string; amount: number }[];
};

async function readSummaries(ids: string[]): Promise<FundingSummary[]> {
  const { data, error } = await supabase.rpc("eflow_analytics_funding", { p_projects: ids });
  if (error?.code === "PGRST202") {
    const rows: FundingSummary[] = [];
    for (const id of ids) {
      const snapshot = await projectFlowCall<ProjectFlow>("project_flow_snapshot", { p_project: id });
      if (snapshot?.project?.id === id) rows.push({ ...snapshot, id });
    }
    return rows;
  }
  if (error || !Array.isArray(data)) throw error || new Error("Funding unavailable.");
  return data;
}

/** Fetch only the visible page. Missing or incomplete projects stay unavailable. */
export function useAnalyticsFunding(projectIds: string[]) {
  const { user } = useAuth(),
    key = JSON.stringify([user?.id, [...new Set(projectIds)].sort()]),
    scope = useRef(key);
  scope.current = key;
  const [state, setState] = useState<{
    key: string;
    data: Map<string, FundingSummary>;
    errors: Set<string>;
  }>({ key: "", data: new Map(), errors: new Set() });
  useEffect(() => {
    let active = true,
      reading = false,
      again = false;
    const ids = [...new Set(projectIds)];
    const load = async () => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      do {
        again = false;
        const data = new Map<string, FundingSummary>();
        const errors = new Set(ids);
        for (let i = 0; active && scope.current === key && i < ids.length; i += 25) {
          const page = ids.slice(i, i + 25);
          try {
            const rows = await readSummaries(page);
            if (new Set(rows.map(row => row.id)).size !== rows.length) continue;
            for (const row of rows) {
              if (!page.includes(row.id) || !Array.isArray(row.taskFunding)
                || !row.taskFunding.every(line => line.taskId && Number.isFinite(line.amount))
                || ![row.total, row.allocated, row.released, row.spent].every(Number.isFinite)) continue;
              data.set(row.id, row);
              errors.delete(row.id);
            }
          } catch { break; }
        }
        if (active && scope.current === key) setState({ key, data, errors });
      } while (again && active);
      reading = false;
    };
    void load();
    let queued: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
        if (document.hidden || queued !== undefined) return;
        queued = setTimeout(() => {
          queued = undefined;
          if (active && !document.hidden) void load();
        }, 300);
      },
      timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("eflow:project-setup", refresh);
    window.addEventListener("eflow:work-updated", refresh);
    return () => {
      active = false;
      clearTimeout(queued);
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("eflow:project-setup", refresh);
      window.removeEventListener("eflow:work-updated", refresh);
    };
  }, [key]);
  return state.key === key
    ? state
    : { data: new Map<string, FundingSummary>(), errors: new Set<string>() };
}
