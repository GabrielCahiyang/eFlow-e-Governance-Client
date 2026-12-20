import { afterEach, describe, expect, it, vi } from "vitest";
import { readFeedTrees } from "../../src/app/features/personal-work/services/readFeedTrees";
import { readWorkTable } from "../../src/app/features/personal-work/services/workSourceReads";
import { fetchAdministrativeAuditWindow } from "../../src/app/features/audit/services/administrativeAuditWindow";
import { boundedReads } from "../../src/app/shared/boundedReads";
import { readActiveTasks } from "../../src/app/features/tasks/services/readActiveTasks";
import type { WorkScope } from "../../src/app/features/personal-work/types";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), legacy: vi.fn() }));
vi.mock("../../src/lib/supabase", () => ({ supabase: { rpc: mocks.rpc, from: mocks.from } }));
vi.mock("../../src/app/features/nested-work", () => ({ fetchWorkTree: mocks.legacy }));
afterEach(() => vi.resetAllMocks());
const row = (id: string) => ({ root: { id }, nodes: [], people: [] });

describe("bounded Supabase readers", () => {
  it("continues a capped task response across nulls and timestamp ties with one count", async () => {
    const id = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;
    const date = "2026-12-20T00:00:00.123456+00:00";
    const rows = [{ id: id(1), created_at: null }, { id: id(2), created_at: date }, { id: id(3), created_at: date }];
    const query = { select: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(), or: vi.fn().mockReturnThis(), range: vi.fn() };
    for (const [i, r] of rows.entries()) query.range.mockResolvedValueOnce({ data: [r], count: i === 0 ? 3 : null });
    mocks.from.mockReturnValue(query);
    await expect(readActiveTasks(() => true)).resolves.toEqual(rows);
    expect(query.or).toHaveBeenCalledWith(`and(created_at.is.null,id.gt.${id(1)}),created_at.not.is.null`);
    expect(query.or).toHaveBeenCalledWith(`created_at.lt.${date},and(created_at.eq.${date},id.gt.${id(2)})`);
    expect(query.select.mock.calls.map(c => c[1].count)).toEqual(["exact", undefined, undefined]);
  });

  it("deduplicates roots and preserves caller order across pages", async () => {
    mocks.rpc.mockImplementation(async (_, { p_roots }: { p_roots: string[] }) =>
      ({ data: p_roots.map(row).reverse() }));
    const ids = Array.from({ length: 41 }, (_, i) => String(i));
    ids.push("0");
    const reads = await readFeedTrees(ids);
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(mocks.rpc).toHaveBeenNthCalledWith(1, "eflow_work_feed", { p_roots: ids.slice(0, 40) });
    expect(mocks.rpc).toHaveBeenNthCalledWith(2, "eflow_work_feed", { p_roots: ["40"] });
    expect(reads).toEqual(ids.map(id => ({ status: "fulfilled", value: row(id) })));
  });

  it("treats omitted roots as denied and never fills them from legacy data", async () => {
    mocks.rpc.mockResolvedValue({ data: [row("allowed")] });
    const reads = await readFeedTrees(["no", "allowed"]);
    expect(reads[0]).toMatchObject({ status: "rejected", reason: { code: "42501" } });
    expect(reads[1].status).toBe("fulfilled");
    expect(mocks.legacy).not.toHaveBeenCalled();
  });

  it.each([{ error: { code: "57014" } }, { error: { code: "42501" } }, { data: [row("0"), row("0")] },
    { data: [row("outside")] }, { data: null }, null])("stops on errors or malformed pages %j", async response => {
    mocks.rpc.mockResolvedValue(response);
    const reads = await readFeedTrees(Array.from({ length: 90 }, (_, i) => String(i)));
    expect(reads.every(r => r.status === "rejected")).toBe(true);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.legacy).not.toHaveBeenCalled();
  });

  it("supports older backends only when the RPC is absent", async () => {
    mocks.rpc.mockResolvedValue({ error: { code: "PGRST202" } });
    mocks.legacy.mockResolvedValue(row("a"));
    expect(await readFeedTrees(["a"])).toEqual([{ status: "fulfilled", value: row("a") }]);
  });

  it("includes selected cross-office tasks and local unlinked tasks only", async () => {
    const office = "00000000-0000-0000-0000-000000000001";
    const project = "00000000-0000-0000-0000-000000000002";
    const scope = { workspace: { kind: "office", office_id: office }, projectIds: [project] } as WorkScope;
    const query = { select: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(), or: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: [] }) };
    mocks.from.mockReturnValue(query);
    await readWorkTable("tasks", scope);
    await readWorkTable("projects", scope);
    expect(query.or).toHaveBeenCalledWith(`linked_project_id.in.(${project}),and(linked_project_id.is.null,org_id.eq.${office})`);
    expect(query.in).toHaveBeenCalledWith("id", [project]);
    await readWorkTable("tasks", { ...scope, projectIds: ["untrusted,filter"] });
    expect(query.or).toHaveBeenCalledTimes(1);
  });

  it("rejects incomplete audit totals without repeating the count", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: { events: [], total: 1 } })
      .mockResolvedValueOnce({ data: { events: [], total: 0 } });
    await expect(fetchAdministrativeAuditWindow()).rejects.toThrow(/coverage/);
    await expect(fetchAdministrativeAuditWindow()).resolves.toEqual({ events: [], total: 0 });
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("caps report reads and retains input order", async () => {
    let current = 0, peak = 0;
    const ids = [0, 1, 2, 3, 4, 5, 6];
    const result = await boundedReads(ids.map(id => async () => {
      peak = Math.max(++current, peak);
      await Promise.resolve();
      if (id === 0) await Promise.resolve();
      current--;
      return id;
    }));
    expect(peak).toBe(3);
    expect(result).toEqual(ids);
  });

  it("stops scheduling reads after failure", async () => {
    const later = vi.fn();
    await expect(boundedReads([async () => { throw new Error("failed"); }, later], 1)).rejects.toThrow("failed");
    expect(later).not.toHaveBeenCalled();
  });
});
