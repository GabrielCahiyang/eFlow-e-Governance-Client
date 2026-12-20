import { supabase } from "../../../../lib/supabase";
import { fetchWorkTree } from "../../nested-work";
import { retryTransientWorkRead, settledMap } from "./workSourceReads";
import type { FeedTree } from "../types";

const PAGE_SIZE = 40;
type Result = PromiseSettledResult<FeedTree>;

function isSummary(item: FeedTree, ids: string[]) {
  return ids.includes(item?.root?.id) && Array.isArray(item.people) && Array.isArray(item.nodes)
    && item.nodes.every(node => node?.task_id === item.root.id && node.id && Array.isArray(node.assigned_to_ids))
    && new Set(item.nodes.map(node => node.id)).size === item.nodes.length;
}

/** One request per bounded set of roots. Missing rows are denied, never rebuilt
 * from an earlier list. Only an older API without the RPC uses the legacy reader. */
export async function readFeedTrees(ids: string[]): Promise<Result[]> {
  const unique = [...new Set(ids)];
  const results = new Map<string, Result>();
  for (let index = 0; index < unique.length; index += PAGE_SIZE) {
    const page = unique.slice(index, index + PAGE_SIZE);
    try {
      const response = typeof supabase.rpc === "function"
        ? await supabase.rpc("eflow_work_feed", { p_roots: page })
        : undefined;
      if (typeof supabase.rpc !== "function" || response?.error?.code === "PGRST202") {
        const legacy = await settledMap(page, id => retryTransientWorkRead(() => fetchWorkTree(id)));
        legacy.forEach((value, i) => results.set(page[i], value));
        continue;
      }
      if (!response) throw new Error("Missing work summary response.");
      if (response.error) throw response.error;
      const rows: FeedTree[] = response.data;
      if (!Array.isArray(rows) || rows.some(row => !isSummary(row, page))
        || new Set(rows.map(row => row.root.id)).size !== rows.length) {
        throw new Error("Invalid work summary response.");
      }
      for (const row of rows) results.set(row.root.id, { status: "fulfilled", value: row });
    } catch (reason) {
      // Do not turn timeouts or access errors into a burst of individual requests.
      for (const id of unique.slice(index)) results.set(id, { status: "rejected", reason });
      break;
    }
  }
  return ids.map(id => results.get(id) ?? {
    status: "rejected", reason: Object.assign(new Error("Work is no longer available."), { code: "42501" }),
  });
}
