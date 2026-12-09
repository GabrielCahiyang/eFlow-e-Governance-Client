import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildStaffingContext,
  runPdfTableEnrichment,
  runWorkspaceDecomposition,
  runWorkspaceStaffing,
} from "../../supabase/functions/eflow-gemini-ai/pipelines";
import type {
  ProviderState,
  SupabaseRest,
  VerifiedCaller,
} from "../../supabase/functions/eflow-gemini-ai/supabaseRest";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const HEAD_ID = "33333333-3333-4333-8333-333333333333";
const MEMBER_A_ID = "44444444-4444-4444-8444-444444444444";
const MEMBER_B_ID = "55555555-5555-4555-8555-555555555555";
const SOURCE_ID = "66666666-6666-4666-8666-666666666666";

const caller: VerifiedCaller = {
  id: HEAD_ID,
  email: "head@ledipo.gov.ph",
  fullName: "James Adrian Denoy",
  role: "head",
  orgId: ORG_ID,
  token: "test-jwt",
};

function makeState(): ProviderState {
  return {
    provider: "gemini",
    geminiModel: "gemini-3.5-flash-lite",
    geminiHelpModel: "gemini-3.1-flash-lite",
    quotaCascade: false,
    autoFallback: false,
    geminiApiKey: "AIzaSyTESTKEY1234567890abcdefghijk",
    geminiKeyConfigured: true,
    geminiKeyMasked: "AIza••••hijk",
    geminiKeySource: "app_config",
    updatedBy: "Admin",
    updatedAt: "2026-12-05T00:00:00Z",
    localEndpoint: "",
    localStatus: "offline",
    localHeartbeat: "",
    quotaDayPt: "2026-12-05",
    usageByModel: {},
  };
}

function geminiOkResponse(payload: unknown) {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: { parts: [{ text: JSON.stringify(payload) }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 150 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function makeRest(overrides: Partial<SupabaseRest> = {}): SupabaseRest {
  return {
    serviceGet: vi.fn(async (path: string) => {
      if (path.startsWith("projects?")) {
        return [
          {
            id: PROJECT_ID,
            org_id: ORG_ID,
            title: "Ormoc Investment Forum",
            description: "Prepare and conduct the annual investment forum.",
            scope: "Stakeholder engagement and forum execution.",
            start_date: "2099-11-01",
            target_date: "2099-12-15",
            funding_not_required: true,
            status: "planning",
            created_by: HEAD_ID,
            owner_id: HEAD_ID,
            project_lead_id: HEAD_ID,
            source_collaboration_draft_id: null,
          },
        ];
      }
      if (path.startsWith("project_groups?")) return [];
      if (path.startsWith("tasks?")) return [];
      if (path.startsWith("organizations?")) {
        return [{ id: ORG_ID, name: "LEDIPO", slug: "ledipo" }];
      }
      if (path.startsWith("user_professional_profiles?")) return [];
      if (path.startsWith("profiles?")) {
        return [
          {
            id: HEAD_ID,
            role: "head",
            skills: { "Data Analysis": true, "Project Coordination": true },
          },
          {
            id: MEMBER_A_ID,
            role: "member",
            skills: { "Stakeholder Engagement": true, Presentation: true },
          },
          {
            id: MEMBER_B_ID,
            role: "member",
            skills: { Procurement: true },
          },
        ];
      }
      return [];
    }),
    serviceRpc: vi.fn(async (fn: string) => {
      if (fn === "pdf_import_available_people") {
        return [
          { id: HEAD_ID, full_name: "James Adrian Denoy" },
          { id: MEMBER_A_ID, full_name: "Andres Manili" },
          { id: MEMBER_B_ID, full_name: "Gabriel Cahiyang" },
        ];
      }
      return [];
    }),
    callerRpc: vi.fn(async (token: string, fn: string) => {
      void token;
      if (fn === "get_office_workload_summary") {
        return {
          thresholds: {
            heavyPoints: 70,
            overloadPoints: 100,
            maxActiveProjectLeads: 3,
            maxActiveTaskLeads: 10,
            maxOverdueItems: 3,
            weightTaskLead: 5,
            weightTaskContributor: 2,
          },
          members: [
            {
              userId: HEAD_ID,
              activeProjectsLed: 1,
              taskLeads: 1,
              taskContributions: 0,
              subtaskLeads: 0,
              subtaskContributions: 0,
              overdueCount: 0,
              loadPoints: 10,
              tier: "balanced",
            },
            {
              userId: MEMBER_A_ID,
              activeProjectsLed: 0,
              taskLeads: 0,
              taskContributions: 0,
              subtaskLeads: 0,
              subtaskContributions: 0,
              overdueCount: 0,
              loadPoints: 0,
              tier: "balanced",
            },
            {
              userId: MEMBER_B_ID,
              activeProjectsLed: 2,
              taskLeads: 9,
              taskContributions: 2,
              subtaskLeads: 0,
              subtaskContributions: 0,
              overdueCount: 3,
              loadPoints: 110,
              tier: "overloaded",
            },
          ],
        };
      }
      return null;
    }),
    recordUsage: vi.fn(async () => null),
    hasPermission: vi.fn(async () => true),
    isOfficeHead: vi.fn(async () => true),
    ...overrides,
  } as unknown as SupabaseRest;
}

describe("Online AI (Gemini) PDF import pipelines", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["pdf", "brief"])("applies the subtask policy for a %s in workspace_decomposition", async (sourceFormat) => {
    const rest = makeRest();
    fetchMock.mockResolvedValueOnce(
      geminiOkResponse({
        project: {
          title: "Ormoc Investment Forum",
          description: "Annual forum",
          objectives: "Attract investors",
          startDate: "2099-11-01",
          targetDate: "2099-12-15",
        },
        offices: [],
        groups: [
          {
            title: "Inception",
            color: "#579bfc",
            tasks: [
              {
                key: "t1",
                title: "Conduct Kickoff Meeting",
                description: "Host kickoff meeting with stakeholders.",
                priority: "high",
                estimatedHours: 8,
                estimatedDuration: "1 day",
                requiredSkills: ["Project Coordination"],
                startDate: "2020-01-01",
                dueDate: "",
                officeKey: "",
                sourceQuote: "",
                dependencies: [],
                subitems: [
                  { title: "Prepare agenda", dueDate: "2020-01-01" },
                  { title: "Prepare presentation deck", dueDate: "2099-11-02" },
                  { title: "Conduct Kickoff Meeting", dueDate: "" },
                  ...(sourceFormat === "pdf" ? [
                    { title: "PREPARE  AGENDA", dueDate: "" },
                    { title: "Record agreed project actions", dueDate: "" },
                    { title: "Book venue", dueDate: "" },
                  ] : []),
                ],
              },
              {
                key: "t2",
                title: "Stakeholder Consultation Workshop",
                description: "Facilitate sectoral workshop with MSME leaders.",
                priority: "medium",
                estimatedHours: 16,
                estimatedDuration: "2 days",
                requiredSkills: [],
                startDate: "",
                dueDate: "",
                officeKey: "",
                sourceQuote: "",
                dependencies: ["t1"],
                subitems: [],
              },
            ],
          },
        ],
      }),
    );

    const out = await runWorkspaceDecomposition(
      caller,
      {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        sourceText:
          "Project Proposal: Ormoc Investment Forum. Conduct kickoff meeting and stakeholder consultation workshop.",
        context: {
          scheduleStart: "2099-11-01",
          sourceFormat,
          addSubtasks: true,
          addBudget: false,
        },
      },
      makeState(),
      rest,
    );

    const sentBody = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    const subitemsSchema =
      sentBody.generationConfig.responseJsonSchema.properties.groups.items.properties.tasks.items
        .properties.subitems;
    expect(subitemsSchema.minItems).toBe(sourceFormat === "pdf" ? undefined : 2);
    expect(subitemsSchema.maxItems).toBe(sourceFormat === "pdf" ? 3 : 6);

    const parsed = JSON.parse(out.message.content);
    const [t1, t2] = parsed.groups[0].tasks;

    // Task 1: past startDate clamped to scheduleStart, missing dueDate filled, duplicate parent title stripped, out-of-range subitem dueDate cleared
    expect(t1.startDate).toBe("2099-11-01");
    expect(t1.dueDate).toBe("2099-11-02");
    expect(t1.subitems).toEqual([
      { title: "Prepare agenda", dueDate: "" },
      { title: "Prepare presentation deck", dueDate: "2099-11-02" },
      ...(sourceFormat === "pdf" ? [{ title: "Record agreed project actions", dueDate: "" }] : []),
    ]);

    expect(t2.startDate).toBe("2099-11-01");
    expect(t2.dueDate >= t2.startDate).toBe(true);
    if (sourceFormat === "pdf") {
      expect(t2.subitems).toEqual([]);
    } else {
      expect(t2.subitems.length).toBeGreaterThanOrEqual(3);
      expect(t2.subitems.map((s: { title: string }) => s.title).join(" ")).toMatch(/workshop|materials|facilitators/i);
    }
    expect(parsed.budgetAllocations).toBeUndefined();
  });

  it("omits subtasks completely in workspace_decomposition when addSubtasks=false", async () => {
    const rest = makeRest();
    fetchMock.mockResolvedValueOnce(
      geminiOkResponse({
        project: { title: "Forum", description: "", objectives: "", startDate: "", targetDate: "" },
        offices: [],
        groups: [
          {
            title: "Execution",
            color: "#579bfc",
            tasks: [
              {
                key: "t1",
                title: "Kickoff Meeting",
                description: "Host kickoff.",
                priority: "medium",
                estimatedHours: 8,
                estimatedDuration: "1 day",
                requiredSkills: [],
                startDate: "2099-11-01",
                dueDate: "2099-11-03",
                officeKey: "",
                sourceQuote: "",
                dependencies: [],
                subitems: [{ title: "Should be stripped", dueDate: "" }],
              },
            ],
          },
        ],
      }),
    );

    const out = await runWorkspaceDecomposition(
      caller,
      {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        sourceText: "Project brief for kickoff meeting and execution plan.",
        context: { scheduleStart: "2099-11-01", addSubtasks: false, addBudget: false },
      },
      makeState(),
      rest,
    );

    const parsed = JSON.parse(out.message.content);
    expect(parsed.groups[0].tasks[0].subitems).toEqual([]);
  });

  it("allocates centavo-safe task budgets in workspace_decomposition ONLY when funded and addBudget=true", async () => {
    const fundedRest = makeRest({
      serviceGet: vi.fn(async (path: string) => {
        if (path.startsWith("projects?")) {
          return [
            {
              id: PROJECT_ID,
              org_id: ORG_ID,
              title: "Funded Forum",
              description: "Funded project",
              scope: "Workshops and printing",
              start_date: "2099-11-01",
              target_date: "2099-12-15",
              funding_not_required: false,
              status: "planning",
              created_by: HEAD_ID,
              owner_id: HEAD_ID,
              project_lead_id: HEAD_ID,
              source_collaboration_draft_id: null,
            },
          ];
        }
        return [];
      }),
    });

    fetchMock
      .mockResolvedValueOnce(
        geminiOkResponse({
          project: { title: "Funded Forum", description: "", objectives: "", startDate: "", targetDate: "" },
          offices: [],
          groups: [
            {
              title: "Delivery",
              color: "#579bfc",
              tasks: [
                {
                  key: "t1",
                  title: "Conduct Workshop",
                  description: "Workshop with meals",
                  priority: "high",
                  estimatedHours: 16,
                  estimatedDuration: "2 days",
                  requiredSkills: [],
                  startDate: "2099-11-01",
                  dueDate: "2099-11-05",
                  officeKey: "",
                  sourceQuote: "",
                  dependencies: [],
                  subitems: [
                    { title: "Prepare materials", dueDate: "" },
                    { title: "Book venue", dueDate: "" },
                  ],
                },
                {
                  key: "t2",
                  title: "Print Final Report",
                  description: "Layout and print report",
                  priority: "medium",
                  estimatedHours: 8,
                  estimatedDuration: "1 day",
                  requiredSkills: [],
                  startDate: "2099-11-06",
                  dueDate: "2099-11-10",
                  officeKey: "",
                  sourceQuote: "",
                  dependencies: ["t1"],
                  subitems: [
                    { title: "Finalize layout", dueDate: "" },
                    { title: "Coordinate printing", dueDate: "" },
                  ],
                },
              ],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        geminiOkResponse({
          "s1-t1": 3500,
          "s1-t2": 1500,
        }),
      );

    const out = await runWorkspaceDecomposition(
      caller,
      {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        sourceText: "Conduct stakeholder workshop and print final report.",
        context: {
          scheduleStart: "2099-11-01",
          addSubtasks: true,
          addBudget: true,
          authorizedBudget: {
            fundingNotRequired: false,
            totalAvailable: 5000,
            sources: [{ id: SOURCE_ID, name: "MOOE", fiscalYear: 2026, available: 5000 }],
          },
        },
      },
      makeState(),
      fundedRest,
    );

    const parsed = JSON.parse(out.message.content);
    expect(parsed.budgetAllocations).toEqual([
      { key: "s1-t1", lines: [{ sourceId: SOURCE_ID, amount: 3500, particular: "Conduct Workshop" }] },
      { key: "s1-t2", lines: [{ sourceId: SOURCE_ID, amount: 1500, particular: "Print Final Report" }] },
    ]);
  });

  it("allows zero subtasks and caps ranked PDF table suggestions without a budget call", async () => {
    const rest = makeRest();
    fetchMock.mockResolvedValueOnce(
      geminiOkResponse({
        "task-1": {
          priority: "high",
          estimatedHours: 8,
          subtasks: ["Kick Off Meeting", "Prepare technical presentation", "PREPARE TECHNICAL  PRESENTATION",
            "Facilitate stakeholder discussion", "Record agreed actions", "Book venue"],
        },
        "task-2": { priority: "medium", estimatedHours: 1, subtasks: [] },
      }),
    );

    const out = await runPdfTableEnrichment(
      {
        schemaVersion: 1,
        addSubtasks: true,
        addBudget: false,
        tasks: [
          {
            key: "task-1",
            title: "Kick Off Meeting",
            methodology: ["Technical Presentations"],
            schedule: "Month 1",
          },
          { key: "task-2", title: "Send signed minutes", methodology: [], schedule: "Month 1" },
        ],
        costs: [],
        authorizedBudget: {
          fundingNotRequired: false,
          totalAvailable: 50000,
          sources: [{ id: SOURCE_ID, name: "MOOE", fiscalYear: 2026, available: 50000 }],
        },
      },
      makeState(),
      rest,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    const schema = sentBody.generationConfig.responseJsonSchema.properties['task-1'].properties.subtasks;
    expect(schema.minItems).toBeUndefined();
    expect(schema.maxItems).toBe(3);
    const parsed = JSON.parse(out.message.content);
    expect(parsed.tasks[0].subtasks).toEqual([
      "Prepare technical presentation",
      "Facilitate stakeholder discussion",
      "Record agreed actions",
    ]);
    expect(parsed.tasks[1].subtasks).toEqual([]);
    expect(parsed.budgetAllocations).toBeUndefined();
  });

  it("includes office profile skill tags, task requiredSkills, subtasks, and workload in import staffing context and recommendations", async () => {
    const rest = makeRest();
    const ctx = await buildStaffingContext(
      caller,
      {
        projectId: PROJECT_ID,
        autoAssign: true,
        draftTask: {
          title: "Kick Off Meeting",
          description: "Coordinate stakeholders and present project diagnostic data.",
          requiredSkills: ["Project Coordination"],
          subitems: ["Prepare presentation deck", "Send invitations"],
        },
        plannedAssignments: [{ lead: HEAD_ID, contributors: [MEMBER_B_ID] }],
      },
      rest,
    );

    expect(ctx.task.skills).toContain("Project Coordination");
    expect(ctx.task.skills).toContain("presentation");
    expect((ctx.task as { subtasks?: string[] }).subtasks).toEqual([
      "Prepare presentation deck",
      "Send invitations",
    ]);

    const memberA = ctx.candidates.find((c) => c.id === MEMBER_A_ID) as Record<string, unknown>;
    const head = ctx.candidates.find((c) => c.id === HEAD_ID) as Record<string, unknown>;
    const memberB = ctx.candidates.find((c) => c.id === MEMBER_B_ID) as Record<string, unknown>;
    expect(memberA.skills).toEqual(["Stakeholder Engagement", "Presentation"]);
    expect(head.skills).toEqual(["Data Analysis", "Project Coordination"]);
    // Planned lead (+5) on HEAD_ID (10 + 5 = 15) and planned contributor (+2) on MEMBER_B_ID (110 + 2 = 112)
    expect(head.loadPoints).toBe(15);
    expect(memberB.loadPoints).toBe(112);
    expect(memberB.isOverloaded).toBe(true);
    // Lightest balanced candidate sorted first
    expect(ctx.candidates[0].id).toBe(MEMBER_A_ID);

    fetchMock.mockResolvedValueOnce(
      geminiOkResponse({
        recommendations: [
          { userId: MEMBER_A_ID, evidence: ["Presentation", "Stakeholder Engagement"] },
          { userId: HEAD_ID, evidence: ["Project Coordination"] },
        ],
      }),
    );

    const staffRes = await runWorkspaceStaffing(
      caller,
      {
        schemaVersion: 1,
        taskId: PROJECT_ID,
        projectId: PROJECT_ID,
        autoAssign: true,
        draftTask: {
          title: "Kick Off Meeting",
          description: "Coordinate stakeholders and present project diagnostic data.",
          requiredSkills: ["Project Coordination"],
          subitems: ["Prepare presentation deck", "Send invitations"],
        },
        plannedAssignments: [{ lead: HEAD_ID, contributors: [MEMBER_B_ID] }],
      },
      makeState(),
      rest,
    );

    const staffParsed = JSON.parse(staffRes.message.content);
    expect(staffParsed.recommendations).toEqual([
      { userId: MEMBER_A_ID, evidence: ["Presentation", "Stakeholder Engagement"], activeTasks: 0 },
      { userId: HEAD_ID, evidence: ["Project Coordination"], activeTasks: 2 },
    ]);
  });
});
