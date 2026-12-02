// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AdminSealOverview,
  ProcessMiningMaintenanceData,
} from "../../src/app/features/administration/blockchain-telemetry/types";

const telemetryMocks = vi.hoisted(() => ({
  fetchAdminSealOverview: vi.fn(),
  triggerAdminSealStep: vi.fn(),
  fetchProcessMiningMaintenanceData: vi.fn(),
  saveProcessMiningMaintenanceConfig: vi.fn(),
  clearProcessMiningSnapshots: vi.fn(),
  pruneProcessMiningRuns: vi.fn(),
  supabaseFrom: vi.fn(),
}));

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/lib/supabase", () => ({
  supabase: {
    from: telemetryMocks.supabaseFrom,
  },
}));

vi.mock("../../src/app/features/administration/blockchain-telemetry/telemetryService", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../src/app/features/administration/blockchain-telemetry/telemetryService")
  >();
  return {
    ...actual,
    fetchAdminSealOverview: telemetryMocks.fetchAdminSealOverview,
    triggerAdminSealStep: telemetryMocks.triggerAdminSealStep,
    fetchProcessMiningMaintenanceData: telemetryMocks.fetchProcessMiningMaintenanceData,
    saveProcessMiningMaintenanceConfig: telemetryMocks.saveProcessMiningMaintenanceConfig,
    clearProcessMiningSnapshots: telemetryMocks.clearProcessMiningSnapshots,
    pruneProcessMiningRuns: telemetryMocks.pruneProcessMiningRuns,
  };
});

vi.mock("../../src/app/components/ui/Toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

import {
  BlockchainMaintenance,
  ProcessMiningMaintenanceSection,
} from "../../src/app/features/administration/blockchain-telemetry";
import {
  fetchSavedProcessMiningSnapshot,
  saveProcessMiningSnapshot,
} from "../../src/app/features/process-mining/services/processMiningService";
import {
  resolveSupportPage,
  resolveSupportSubTab,
} from "../../src/app/features/navigation/administrativePages";

function makeSealOverview(overrides: Partial<NonNullable<AdminSealOverview["configuration"]["wallet"]>> = {}): AdminSealOverview {
  return {
    configuration: {
      mode: "live",
      chain_id: 80002,
      configured: true,
      worker_enabled: true,
      message: "Polygon Amoy sealing ready.",
      wallet: {
        publisher_address: "0x1111111111111111111111111111111111111111",
        balance_wei: "1200000000000000",
        balance_pol: "0.0012",
        gas_price_gwei: "30.00",
        estimated_gas_units: 312000,
        estimated_fee_wei: "9360000000000000",
        estimated_fee_pol: "0.00936",
        max_fee_pol: "0.03",
        estimated_seals_remaining: 0,
        can_seal: false,
        insufficient_balance: true,
        fee_exceeds_cap: false,
        low_balance: false,
        block_reason:
          "Insufficient Polygon Amoy POL: wallet has 0.0012 POL, but sealing requires ~0.00936 POL.",
        contract_address: "0xFF690376c2CA42ce7D64a83b00Cd60723abf470B",
        contract_verified: true,
        rpc_connected: true,
        rpc_host: "polygon-amoy.drpc.org",
        block_number: 24501234,
        checked_at: "2026-11-29T05:00:00Z",
        ...overrides,
      },
    },
    counts: { confirmed: 3, pending: 1, review_ready: 0, failed: 0, total: 4 },
    last_sealed_at: "2026-11-28T21:45:00Z",
    snapshots: [
      {
        id: "snap-1",
        project_id: "proj-1",
        project_title: "Smart Drainage Phase 1",
        version: 1,
        state: "confirmed",
        manifest_hash: "a".repeat(64),
        archive_uri: "https://example.supabase.co/storage/v1/object/public/project-seal-public/aaa/manifest.json",
        tx_hash: "0x" + "f".repeat(64),
        block_number: 24500111,
        publisher: "0x1111111111111111111111111111111111111111",
        error: null,
        attempts: 1,
        created_at: "2026-11-28T21:40:00Z",
        approved_at: "2026-11-28T21:42:00Z",
        confirmed_at: "2026-11-28T21:45:00Z",
      },
    ],
  };
}

function makePmData(): ProcessMiningMaintenanceData {
  return {
    config: {
      enabled: true,
      bottleneckMedianHours: 12,
      bottleneckP90Hours: 48,
      snapshotRetentionDays: 30,
    },
    summary: {
      snapshot_count: 8,
      stale_snapshot_count: 2,
      oldest_snapshot_at: "2026-10-01T00:00:00Z",
      newest_snapshot_at: "2026-11-28T21:45:00Z",
      run_count: 14,
      retention_days: 30,
    },
    runs: [
      {
        id: "run-1",
        org_id: "org-1",
        org_name: "LEDIPO",
        actor_id: "u-1",
        actor_name: "James Adrian Denoy",
        actor_role: "head",
        scope_key: "project=all|completed=1|from=|to=",
        project_id: null,
        project_title: null,
        include_completed: true,
        from_date: null,
        to_date: null,
        projects_analyzed: 5,
        total_events: 142,
        total_tasks: 28,
        bottleneck_count: 2,
        rework_loops: 3,
        conformance_rate: 88.5,
        duration_ms: 420,
        status: "completed",
        error_message: null,
        created_at: "2026-11-28T21:45:00Z", // 11/29/2026, 05:45 AM in Asia/Manila
      },
      {
        id: "run-2",
        org_id: "org-2",
        org_name: "City Engineering",
        actor_id: "u-2",
        actor_name: "Maria Santos",
        actor_role: "head",
        scope_key: "project=p2|completed=1|from=|to=",
        project_id: "p2",
        project_title: "Bridge Inspection",
        include_completed: true,
        from_date: null,
        to_date: null,
        projects_analyzed: 0,
        total_events: 0,
        total_tasks: 0,
        bottleneck_count: 0,
        rework_loops: 0,
        conformance_rate: null,
        duration_ms: 190,
        status: "failed",
        error_message: "Network timeout",
        created_at: "2026-11-27T10:00:00Z",
      },
    ],
  };
}

describe("Standalone BlockchainMaintenance & ProcessMiningMaintenanceSection Bento Grids", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    telemetryMocks.fetchAdminSealOverview.mockResolvedValue(makeSealOverview());
    telemetryMocks.fetchProcessMiningMaintenanceData.mockResolvedValue(makePmData());
    telemetryMocks.saveProcessMiningMaintenanceConfig.mockImplementation(async (cfg) => cfg);
    telemetryMocks.triggerAdminSealStep.mockResolvedValue({ processed: true });
    telemetryMocks.clearProcessMiningSnapshots.mockResolvedValue({ deletedCount: 2 });
    telemetryMocks.pruneProcessMiningRuns.mockResolvedValue({ deletedCount: 4 });
  });

  afterEach(() => {
    cleanup();
  });

  it("routes Blockchain, Workload & Process Mining, and legacy deep links to System & Maintenance", () => {
    expect(resolveSupportPage("administration", "Blockchain")).toBe("System & Maintenance");
    expect(resolveSupportSubTab("administration", "Blockchain")).toBe("blockchain");
    expect(resolveSupportSubTab("administration", "Blockchain & Process Mining")).toBe("blockchain");
    expect(resolveSupportPage("administration", "Workload & Process Mining")).toBe(
      "System & Maintenance",
    );
    expect(resolveSupportSubTab("administration", "Workload & Process Mining")).toBe("workload");
    expect(resolveSupportSubTab("administration", "Workload & Overload")).toBe("workload");
  });

  it("renders standalone Blockchain POL warning, seal ledger, PH timestamps, and Process queue trigger", async () => {
    render(<BlockchainMaintenance embedded />);

    await waitFor(() => {
      expect(screen.getAllByText(/0\.0012 POL/).length).toBeGreaterThan(0);
    });

    expect(screen.getByRole("alert").textContent).toMatch(/Insufficient Polygon Amoy POL/i);
    expect(screen.getByText("Smart Drainage Phase 1")).toBeTruthy();
    expect(screen.getAllByText(/11\/29\/2026, 05:45 AM/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: /Process queue/i }));
    await waitFor(() => {
      expect(telemetryMocks.triggerAdminSealStep).toHaveBeenCalledTimes(1);
    });
  });

  it("validates Process Mining thresholds (p90 >= median) and saves valid maintenance config", async () => {
    render(<ProcessMiningMaintenanceSection />);

    const medianInput = (await screen.findByLabelText(/Bottleneck Median/i)) as HTMLInputElement;
    const p90Input = screen.getByLabelText(/Bottleneck P90/i) as HTMLInputElement;

    // Invalid: P90 < Median
    fireEvent.change(medianInput, { target: { value: "60" } });
    fireEvent.change(p90Input, { target: { value: "24" } });

    const saveBtn = screen.getByRole("button", { name: /^Save$/i }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    // Fix P90 >= Median
    fireEvent.change(p90Input, { target: { value: "72" } });
    expect(saveBtn.disabled).toBe(false);

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(telemetryMocks.saveProcessMiningMaintenanceConfig).toHaveBeenCalledWith({
        enabled: true,
        bottleneckMedianHours: 60,
        bottleneckP90Hours: 72,
        snapshotRetentionDays: 30,
      });
    });
  });

  it("filters Process Mining audit log by status and search query", async () => {
    render(<ProcessMiningMaintenanceSection />);

    await screen.findByText("James Adrian Denoy");
    expect(screen.getByText("Maria Santos")).toBeTruthy();
    expect(screen.getAllByText(/11\/29\/2026, 05:45 AM/).length).toBeGreaterThan(0);

    const statusGroup = screen.getByRole("group", { name: /Filter runs by status/i });
    const failedBtn = Array.from(statusGroup.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Failed",
    )!;
    fireEvent.click(failedBtn);
    expect(screen.queryByText("James Adrian Denoy")).toBeNull();
    expect(screen.getByText("Maria Santos")).toBeTruthy();
  });

  it("shows daily pg_cron snapshot expiry policy in ProcessMiningMaintenanceSection", async () => {
    render(<ProcessMiningMaintenanceSection />);
    await screen.findByLabelText(/Snapshot Retention/i);
    expect(screen.getByText(/Daily expiry · pg_cron/i)).toBeTruthy();
    expect(screen.getByText(/automatically archived daily via/i)).toBeTruthy();
    expect(screen.getByText(/ignored on load/i)).toBeTruthy();
  });

  it("filters archived_at IS NULL, expires snapshots past live retention days, and clears archived_at on save", async () => {
    const isSpy = vi.fn();
    const upsertSpy = vi.fn();
    const filters = { projectId: "", includeCompleted: true, fromDate: "", toDate: "" };
    const reportStub = { summary: { generatedAt: "2026-12-01T00:00:00Z" } } as any;

    const configureMock = (snapshotRow: Record<string, unknown> | null, configValue: string | null) => {
      isSpy.mockReset();
      upsertSpy.mockReset();
      telemetryMocks.supabaseFrom.mockImplementation((table: string) => {
        if (table === "process_mining_snapshots") {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  is: (col: string, val: unknown) => {
                    isSpy(col, val);
                    return {
                      maybeSingle: () => Promise.resolve({ data: snapshotRow, error: null }),
                    };
                  },
                }),
              }),
            }),
            upsert: (payload: Record<string, unknown>, opts: Record<string, unknown>) => {
              upsertSpy(payload, opts);
              return {
                select: () => ({
                  maybeSingle: () =>
                    Promise.resolve({
                      data: { saved_at: payload.saved_at, saved_by_name: payload.saved_by_name },
                      error: null,
                    }),
                }),
              };
            },
          };
        }
        if (table === "system_config") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({
                    data: configValue === null ? null : { value: configValue },
                    error: null,
                  }),
              }),
            }),
          };
        }
        return {};
      });
    };

    // Expired snapshot (40 days old with 30-day retention) returns null
    const expiredIso = new Date(Date.now() - 40 * 86_400_000).toISOString();
    configureMock({ report: reportStub, saved_at: expiredIso, generated_at: expiredIso, saved_by_name: "Admin" }, "30");
    expect(await fetchSavedProcessMiningSnapshot("org-1", filters)).toBeNull();
    expect(isSpy).toHaveBeenCalledWith("archived_at", null);

    // Fresh snapshot (5 days old with 30-day retention) returns snapshot
    const freshIso = new Date(Date.now() - 5 * 86_400_000).toISOString();
    configureMock({ report: reportStub, saved_at: freshIso, generated_at: freshIso, saved_by_name: "Admin" }, "30");
    const fresh = await fetchSavedProcessMiningSnapshot("org-1", filters);
    expect(fresh?.savedAt).toBe(freshIso);
    expect(fresh?.savedByName).toBe("Admin");

    // Missing config defaults to 90 days (60 days old is valid, 95 days old is expired)
    const day60Iso = new Date(Date.now() - 60 * 86_400_000).toISOString();
    configureMock({ report: reportStub, saved_at: day60Iso, generated_at: day60Iso, saved_by_name: null }, null);
    expect(await fetchSavedProcessMiningSnapshot("org-1", filters)).not.toBeNull();

    const day95Iso = new Date(Date.now() - 95 * 86_400_000).toISOString();
    configureMock({ report: reportStub, saved_at: day95Iso, generated_at: day95Iso, saved_by_name: null }, null);
    expect(await fetchSavedProcessMiningSnapshot("org-1", filters)).toBeNull();

    // Saving a fresh snapshot clears archived_at: null on upsert
    await saveProcessMiningSnapshot({
      orgId: "org-1",
      userId: "user-1",
      userName: "Admin",
      filters,
      report: reportStub,
    });
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({ org_id: "org-1", archived_at: null }),
      { onConflict: "org_id,scope_key" },
    );
  });
});
