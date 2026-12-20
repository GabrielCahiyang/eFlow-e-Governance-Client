import { supabase } from "../../../../lib/supabase";

type Row = Record<string, unknown>;
const PAGE_SIZE = 500;

// The shared board also drives exports and requires the complete mapped Task.
// Keep one coverage count even if a deployment caps REST responses below 500.
// Later pages seek from the exact database timestamp, never from JS milliseconds.
export async function readActiveTasks(current: () => boolean): Promise<Row[]> {
  const rows: Row[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  while (current()) {
    const last = rows[rows.length - 1];
    let query = supabase.from("tasks").select("*", last ? {} : { count: "exact" })
      .is("deleted_at", null)
      .order("created_at", { ascending: false, nullsFirst: true })
      .order("id", { ascending: true });
    if (last) {
      const id = String(last.id);
      const date = last.created_at;
      if (!/^[0-9a-f-]{36}$/i.test(id) || (date !== null && (typeof date !== "string" || !/^[0-9T:+.Z-]+$/.test(date))))
        throw new Error("Invalid task cursor. Reload the board.");
      // DESC puts null timestamps first. Finish those IDs before dated rows.
      query = query.or(date === null
        ? `and(created_at.is.null,id.gt.${id}),created_at.not.is.null`
        : `created_at.lt.${date},and(created_at.eq.${date},id.gt.${id})`);
    }
    const { data, error, count } = await query.range(0, PAGE_SIZE - 1);
    if (error) throw Object.assign(new Error(error.message), { code: error.code });
    if (!Array.isArray(data)) throw new Error("Could not verify complete task data.");
    if (!last && typeof count === "number") total = count;
    for (const row of data) {
      if (!row.id || seen.has(row.id)) throw new Error("Tasks changed during loading. Reload the board.");
      seen.add(row.id);
      rows.push(row);
    }
    if (total === undefined ? data.length < PAGE_SIZE : rows.length === total) return rows;
    if (!data.length || (total !== undefined && rows.length > total))
      throw new Error("Tasks changed during loading. Reload the board.");
  }
  return [];
}
