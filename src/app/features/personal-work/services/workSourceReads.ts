import { supabase } from "../../../../lib/supabase";
import type { WorkScope } from "../types";
import { isNetworkError, readableUiError } from "../../../shared/userFacingError";
const PAGE = 500;

export function isTransientWorkSourceError(reason: unknown): boolean {
  if (isNetworkError(reason)) return true;
  if (!reason || typeof reason !== "object") return false;
  const record = reason as { code?: unknown; status?: unknown; message?: unknown };
  const code = String(record.code || "");
  const status = Number(record.status || 0);
  const text = reason instanceof Error ? reason.message : String(record.message || "");
  return (
    code === "57014" ||
    status === 408 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /canceling statement due to statement timeout|statement timeout|upstream request timeout|request timeout|gateway timeout|timed out|connection reset|connection refused/i.test(text)
  );
}

/** Retry transient timeouts/network glitches silently before letting a work source defer. */
export async function retryTransientWorkRead<T>(
  run: () => Promise<T>,
  delaysMs: readonly number[] = [350],
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await run();
    } catch (reason) {
      if (attempt >= delaysMs.length || !isTransientWorkSourceError(reason)) {
        throw reason;
      }
      const delay = delaysMs[attempt++] + Math.floor(Math.random() * 150);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Keep the in-memory scope check for legacy and large selections. A selected
 * cross-office project can contribute tasks outside the workspace's office. */
export async function readWorkTable(table: string, scope?: WorkScope) {
  const office = scope?.workspace.kind === "office" ? scope.workspace.office_id : null;
  const selected = scope?.projectIds;
  const bounded = selected && selected.length <= 100 && selected.every(id => uuid.test(id));
  if (table === "projects" && bounded && !selected.length) return [];
  const columns: string = table === "projects" ? "id,org_id,title,status" : "*";
  const rows: Record<string, unknown>[] = [];
  for (let page = 0; page < 40; page++) {
    let query = supabase
      .from(table)
      .select(columns)
      .order("id", { ascending: true });
    if (table === "projects" && bounded) query = query.in("id", selected);
    if (table === "tasks") {
      query = query.is("deleted_at", null);
      if (office && uuid.test(office)) {
        if (!selected) query = query.eq("org_id", office);
        else if (bounded && !selected.length) query = query.eq("org_id", office).is("linked_project_id", null);
        else if (bounded) query = query.or(
          `linked_project_id.in.(${selected.join(",")}),and(linked_project_id.is.null,org_id.eq.${office})`,
        );
      }
    }
    const { data, error, status } = await query.range(
      page * PAGE,
      (page + 1) * PAGE - 1,
    );
    if (error) throw Object.assign(new Error(error.message), { code: error.code, status });
    // The projection is dynamic. Validate the rows before letting the mappers use them.
    const pageRows: unknown = data;
    if (!Array.isArray(pageRows) || pageRows.some(row => !row || typeof row !== "object" || Array.isArray(row)))
      throw new Error(`Invalid ${table} response`);
    rows.push(...pageRows);
    if (pageRows.length < PAGE) return rows;
  }
  throw new Error(
    `${table} exceeds 20,000 rows. This summary is unavailable; open its source workspace.`,
  );
}
export async function settledMap<T, R>(
  items: T[],
  run: (item: T) => Promise<R>,
) {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(2, items.length) }, async () => {
      while (index < items.length) {
        const current = index++;
        try {
          results[current] = {
            status: "fulfilled",
            value: await run(items[current]),
          };
        } catch (reason) {
          results[current] = { status: "rejected", reason };
        }
      }
    }),
  );
  return results;
}
export const message = (error: unknown) =>
  readableUiError(error, "Could not load this work source right now.", "read");
