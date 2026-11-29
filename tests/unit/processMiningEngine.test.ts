import { describe, expect, it } from "vitest";
import { runProcessMining } from "../../src/app/features/process-mining/engine/engine";
import { parseTimestampMs } from "../../src/app/features/process-mining/engine/eventLog";
import { computeStats, percentile } from "../../src/app/features/process-mining/engine/stats";
import {
  descendantOrgIds,
  isMissingSchemaError,
  type RawProcessMiningSources,
} from "../../src/app/features/process-mining/engine/supabaseReader";

function sampleRawData(): RawProcessMiningSources {
  return {
    projects: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        title: "Community Digital Literacy Workshop 2026",
        status: "active",
        org_id: "org-1",
        created_at: "2026-10-01T00:00:00Z",
        setup_completed_at: "2026-10-02T00:00:00Z",
        published_at: "2026-10-03T00:00:00Z",
        start_date: "2026-10-03",
        target_date: "2026-10-20",
        created_by: "head-1",
        project_lead_id: "lead-1",
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        title: "Community Esports",
        status: "completed",
        org_id: "org-1",
        created_at: "2026-09-01T00:00:00Z",
        setup_completed_at: "2026-09-01T12:00:00Z",
        published_at: "2026-09-02T00:00:00Z",
        completed_at: "2026-09-12T00:00:00Z",
        start_date: "2026-09-02",
        target_date: "2026-09-15",
        created_by: "head-1",
        project_lead_id: "lead-1",
      },
    ],
    tasks: [
      {
        id: "t-1",
        title: "Prepare venue & budget",
        status: "completed",
        linked_project_id: "11111111-1111-4111-8111-111111111111",
        created_at: "2026-10-03T01:00:00Z",
      },
      {
        id: "t-2",
        title: "Execute esports brackets",
        status: "completed",
        linked_project_id: "22222222-2222-4222-8222-222222222222",
        created_at: "2026-09-02T02:00:00Z",
      },
    ],
    task_status_history: [
      {
        id: "sh-1",
        task_id: "t-1",
        from_status: "todo",
        to_status: "in_progress",
        actor_id: "mem-1",
        created_at: "2026-10-03T02:00:00Z",
      },
      {
        id: "sh-2",
        task_id: "t-1",
        from_status: "in_progress",
        to_status: "for_review",
        actor_id: "mem-1",
        created_at: "2026-10-04T02:00:00Z",
      },
      {
        id: "sh-3",
        task_id: "t-1",
        from_status: "for_review",
        to_status: "changes_requested",
        actor_id: "lead-1",
        created_at: "2026-10-09T02:00:00Z",
      },
      {
        id: "sh-4",
        task_id: "t-1",
        from_status: "changes_requested",
        to_status: "in_progress",
        actor_id: "mem-1",
        created_at: "2026-10-09T06:00:00Z",
      },
      {
        id: "sh-5",
        task_id: "t-1",
        from_status: "in_progress",
        to_status: "for_review",
        actor_id: "mem-1",
        created_at: "2026-10-10T06:00:00Z",
      },
      {
        id: "sh-6",
        task_id: "t-1",
        from_status: "for_review",
        to_status: "completed",
        actor_id: "lead-1",
        created_at: "2026-10-10T10:00:00Z",
      },
      {
        id: "sh-7",
        task_id: "t-2",
        from_status: "todo",
        to_status: "in_progress",
        actor_id: "mem-1",
        created_at: "2026-09-02T03:00:00Z",
      },
      {
        id: "sh-8",
        task_id: "t-2",
        from_status: "in_progress",
        to_status: "for_review",
        actor_id: "mem-1",
        created_at: "2026-09-04T03:00:00Z",
      },
      {
        id: "sh-9",
        task_id: "t-2",
        from_status: "for_review",
        to_status: "completed",
        actor_id: "lead-1",
        created_at: "2026-09-04T07:00:00Z",
      },
    ],
    task_submissions: [
      {
        id: "sub-1",
        task_id: "t-1",
        version: 1,
        submitter_id: "mem-1",
        submitter_name: "Member One",
        decided_by: "lead-1",
        decided_by_name: "Lead One",
        status: "changes_requested",
        decision_feedback: "Attach signed attendance sheet",
        submitted_at: "2026-10-04T02:00:00Z",
        decided_at: "2026-10-09T02:00:00Z",
      },
      {
        id: "sub-2",
        task_id: "t-1",
        version: 2,
        submitter_id: "mem-1",
        submitter_name: "Member One",
        decided_by: "lead-1",
        decided_by_name: "Lead One",
        status: "approved",
        submitted_at: "2026-10-10T06:00:00Z",
        decided_at: "2026-10-10T10:00:00Z",
      },
      {
        id: "sub-3",
        task_id: "t-2",
        version: 1,
        submitter_id: "mem-1",
        submitter_name: "Member One",
        decided_by: "lead-1",
        decided_by_name: "Lead One",
        status: "approved",
        submitted_at: "2026-09-04T03:00:00Z",
        decided_at: "2026-09-04T07:00:00Z",
      },
    ],
    subtask_submissions: [],
    task_progress: [],
    subtask_progress: [],
    allocations: [
      {
        id: "al-1",
        task_id: "t-1",
        subtask_id: null,
        amount: 15000,
        status: "approved",
        requested_by: "lead-1",
        decided_by: "head-1",
        requested_at: "2026-10-03T01:30:00Z",
        decided_at: "2026-10-03T03:30:00Z",
      },
    ],
    petty_cash_requests: [
      {
        id: "pcr-1",
        task_id: "t-1",
        requester_id: "mem-1",
        purpose: "Workshop supplies",
        requested_amount: 5000,
        approved_amount: 5000,
        status: "settled",
        created_at: "2026-10-03T04:00:00Z",
        decided_at: "2026-10-04T04:00:00Z",
        liquidation_due_at: "2026-10-06T00:00:00Z",
        settled_at: "2026-10-08T00:00:00Z",
        actual_spent: 4800,
      },
    ],
    petty_cash_releases: [
      {
        id: "rel-1",
        request_id: "pcr-1",
        status: "released",
        released_at: "2026-10-04T08:00:00Z",
        acknowledged_at: "2026-10-04T09:00:00Z",
      },
    ],
    petty_cash_liquidations: [
      {
        id: "liq-1",
        request_id: "pcr-1",
        version: 1,
        declared_spent: 4800,
        returned_amount: 200,
        status: "changes_requested",
        submitted_by: "mem-1",
        submitted_at: "2026-10-06T12:00:00Z",
        decided_by: "head-1",
        decision_reason: "Missing OR number",
        decided_at: "2026-10-07T12:00:00Z",
      },
      {
        id: "liq-2",
        request_id: "pcr-1",
        version: 2,
        declared_spent: 4800,
        returned_amount: 200,
        status: "approved",
        submitted_by: "mem-1",
        submitted_at: "2026-10-07T18:00:00Z",
        decided_by: "head-1",
        decided_at: "2026-10-08T00:00:00Z",
      },
    ],
    liquidation_independent_reviews: [],
    project_field_history: [],
    project_seals: [],
    proposal_revisions: [],
    proposal_change_requests: [],
    audit_events: [],
    profiles: [
      { id: "head-1", full_name: "Cheryl Gallo" },
      { id: "lead-1", full_name: "Lead One" },
      { id: "mem-1", full_name: "Member One" },
    ],
  };
}

describe("Process Mining TypeScript Engine (Python parity)", () => {
  it("discovers DFG, bottlenecks, rework, deviations, variants, and recommendations", () => {
    const raw = sampleRawData();
    const stagesSeen: string[] = [];
    const result = runProcessMining(raw, {
      nowMs: 1792540800000,
      onProgress: (stage) => stagesSeen.push(stage),
    });

    expect(stagesSeen).toContain("reconstructing_traces");
    expect(stagesSeen).toContain("discovering_workflow");
    expect(stagesSeen).toContain("analyzing_bottlenecks");
    expect(stagesSeen).toContain("checking_conformance");

    expect(result.summary.projectsAnalyzed).toBe(2);
    expect(result.summary.totalEvents).toBeGreaterThan(15);
    expect(result.summary.reworkLoops).toBeGreaterThanOrEqual(2);
    expect(result.summary.bottleneckCount).toBeGreaterThanOrEqual(1);
    expect(result.summary.variantCount).toBe(2);

    const nodeIds = new Set(result.dfg.nodes.map((n) => n.id));
    expect(nodeIds.has("Planning & Setup")).toBe(true);
    expect(nodeIds.has("Work Review & Approval")).toBe(true);
    expect(nodeIds.has("Cash Advance & Liquidation")).toBe(true);
    expect(result.dfg.edges.some((e) => e.kind === "rework")).toBe(true);
    expect(result.dfg.edges.every((e) => e.source !== e.target)).toBe(true);

    for (const variant of result.variants) {
      expect(variant.stages.length).toBeLessThanOrEqual(6);
    }

    const taskRecs = result.recommendations.filter((r) => r.id === "rec:rework:task_reviews");
    expect(taskRecs).toHaveLength(1);
    expect(taskRecs[0].affectedTasks?.[0]?.title).toBe("Prepare venue & budget");

    // Duplicate review return in task_status_history at exact same timestamp must not double-count
    const returnEvents = result.recentEvents.filter(
      (e) => e.isRework && e.entityType === "task" && e.taskId === "t-1",
    );
    expect(returnEvents).toHaveLength(2);

    const kinds = new Set(result.reworkAndDeviations.map((item) => item.kind));
    expect(kinds.has("task_review_rework")).toBe(true);
    expect(kinds.has("liquidation_rework")).toBe(true);
    expect(kinds.has("overdue_liquidation")).toBe(true);

    // Single-project filtering
    const p1Only = runProcessMining(raw, {
      projectId: "11111111-1111-4111-8111-111111111111",
      nowMs: 1792540800000,
    });
    expect(p1Only.summary.projectsAnalyzed).toBe(1);
    expect(p1Only.projects[0].title).toBe("Community Digital Literacy Workshop 2026");
    expect(p1Only.projects[0].conformanceRate).toBeLessThan(100);
    expect(p1Only.projects[0].budgetAllocated).toBe(15000);
    expect(p1Only.projects[0].cashSpent).toBe(4800);

    // Exclude completed projects
    const activeOnly = runProcessMining(raw, {
      includeCompleted: false,
      nowMs: 1792540800000,
    });
    expect(activeOnly.summary.projectsAnalyzed).toBe(1);
    expect(activeOnly.projects[0].projectId).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("matches NumPy linear interpolation for percentiles and stats", () => {
    expect(percentile([10, 20, 30, 40], 90)).toBeCloseTo(37, 6);
    expect(percentile([4, 120, 4], 50)).toBe(4);
    expect(percentile([4, 120, 4], 90)).toBeCloseTo(96.8, 6);
    expect(computeStats([4, 120, 4])).toEqual({
      median: 4,
      mean: 42.67,
      p90: 96.8,
      max: 120,
      total: 128,
    });
  });

  it("resolves descendant org IDs across both path prefix and parent_id links", () => {
    const scoped = descendantOrgIds(
      [
        { id: "org-root", path: "lgu.ledipo", parent_id: null },
        { id: "org-div-path-only", path: "lgu.ledipo.investment", parent_id: null },
        { id: "org-unit-parent-only", path: "", parent_id: "org-div-path-only" },
        { id: "org-other", path: "lgu.engineering", parent_id: null },
      ],
      "org-root",
    );
    expect(Array.from(scoped).sort()).toEqual([
      "org-div-path-only",
      "org-root",
      "org-unit-parent-only",
    ]);
  });

  it("detects PostgREST missing schema/table errors without masking invalid UUID errors", () => {
    expect(isMissingSchemaError({ status: 404 })).toBe(true);
    expect(
      isMissingSchemaError({
        code: "PGRST204",
        message: "Could not find the 'reviewer_id' column of 'task_submissions' in the schema cache",
      }),
    ).toBe(true);
    expect(isMissingSchemaError({ message: 'column "foo" does not exist' })).toBe(true);
    expect(
      isMissingSchemaError({
        code: "22P02",
        message: "invalid input syntax for type uuid",
      }),
    ).toBe(false);
  });

  it("parses ISO, calendar date, and Postgres timestamps and includes proposal revision change_summary", () => {
    expect(parseTimestampMs("2026-10-01")).toBe(Date.parse("2026-10-01T00:00:00Z"));
    expect(parseTimestampMs("2026-10-01 01:00:00+00")).toBe(Date.parse("2026-10-01T01:00:00Z"));
    expect(parseTimestampMs("2026-10-01T01:00:00")).toBe(Date.parse("2026-10-01T01:00:00Z"));

    const raw = sampleRawData();
    raw.projects[0].source_collaboration_draft_id = "draft-1";
    raw.proposal_revisions = [
      {
        id: "rev-1",
        draft_id: "draft-1",
        revision_number: 2,
        change_summary: "Updated scope",
        created_by: "head-1",
        created_at: "2026-10-01T01:00:00Z",
      },
    ];
    const result = runProcessMining(raw, { nowMs: 1792540800000 });
    const revEvents = result.recentEvents.filter(
      (e) => e.activity === "Proposal Revision Recorded",
    );
    expect(revEvents).toHaveLength(1);
    expect(revEvents[0].detail).toContain("Updated scope");
    expect(revEvents[0].isRework).toBe(true);
  });
});
