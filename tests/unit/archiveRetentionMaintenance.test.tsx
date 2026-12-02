// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchOverview: vi.fn(),
  savePolicy: vi.fn(),
  previewPurge: vi.fn(),
  setHold: vi.fn(),
  executePurge: vi.fn(),
  runMaintenance: vi.fn(),
  fetchCert: vi.fn(),
  phase2Request: vi.fn(),
  supabaseRpc: vi.fn(),
  realService: null as null | typeof import("../../src/app/features/administration/retention/retentionService"),
}));

vi.mock("../../src/app/shared/phase2Api", () => ({
  phase2Request: mocks.phase2Request,
  jsonRequest: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
}));

vi.mock("../../src/lib/supabase", () => ({
  supabase: {
    rpc: mocks.supabaseRpc,
  },
}));

vi.mock("../../src/app/features/administration/retention/retentionService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/features/administration/retention/retentionService")>();
  mocks.realService = actual;
  return {
    ...actual,
    fetchRetentionOverview: mocks.fetchOverview,
    saveRetentionPolicy: mocks.savePolicy,
    fetchProjectPurgePreview: mocks.previewPurge,
    updateProjectLegalHold: mocks.setHold,
    executeProjectPurge: mocks.executePurge,
    runRetentionMaintenanceNow: mocks.runMaintenance,
    fetchDispositionCertificate: mocks.fetchCert,
  };
});

vi.mock("../../src/app/components/ui/Modal", () => ({
  Modal: ({ children, footer, title }: any) => (
    <div role="dialog" aria-label={title}>
      {children}
      {footer}
    </div>
  ),
}));

import { ArchiveRetentionMaintenance } from "../../src/app/features/administration/retention/ArchiveRetentionMaintenance";
import { resolveSupportPage, resolveSupportSubTab } from "../../src/app/features/navigation/administrativePages";

const sampleOverview = {
  policy: {
    project_auto_archive_days: 30,
    archive_retention_days: 1825,
    archive_retention_notice_days: 30,
    archive_retention_require_seal: true,
    archive_retention_auto_purge: false,
    archive_retention_public_mode: "keep_manifest_purge_files" as const,
  },
  archivedProjects: [
    {
      id: "proj-sealed",
      title: "Public Market Drainage Upgrade",
      orgId: "org-1",
      orgName: "LEDIPO",
      archivedAt: "2021-10-01T00:00:00Z",
      isSealed: true,
      latestCertificateId: "cert-1",
      latestSealVersion: 1,
      sealedAt: "2021-10-02T00:00:00Z",
      txHash: "0xabc123",
      blockNumber: 123456,
      manifestHash: "a".repeat(64),
      expiresAt: "2026-10-01T00:00:00Z",
      daysRemaining: -49,
      isExpired: true,
      legalHold: { active: false },
      status: "ready_for_purge" as const,
      taskCount: 8,
      receiptCount: 5,
      storageObjectCount: 12,
      storageBytes: 4_194_304,
    },
    {
      id: "proj-unsealed",
      title: "Unsealed Legacy Initiative",
      orgId: "org-1",
      orgName: "LEDIPO",
      archivedAt: "2021-01-01T00:00:00Z",
      isSealed: false,
      isExpired: false,
      legalHold: { active: false },
      status: "blocked_unsealed" as const,
      taskCount: 3,
      receiptCount: 2,
      storageObjectCount: 4,
      storageBytes: 512_000,
    },
  ],
  dispositions: [],
  storageQueue: { pending: 0, deleted: 0, failed: 0, bytesReclaimed: 0, bytesPending: 0 },
};

beforeEach(() => {
  mocks.fetchOverview.mockResolvedValue(sampleOverview);
  mocks.savePolicy.mockImplementation(async (p) => p);
  mocks.setHold.mockResolvedValue({ projectId: "proj-sealed", legalHold: true, saved: true });
  mocks.previewPurge.mockResolvedValue({
    projectId: "proj-sealed",
    projectTitle: "Public Market Drainage Upgrade",
    orgName: "LEDIPO",
    status: "archived",
    isSealed: true,
    legalHoldActive: false,
    expiresAt: "2026-10-01T00:00:00Z",
    isExpired: true,
    publicArchiveMode: "keep_manifest_purge_files",
    canPurgeNormally: true,
    canPurgeWithEarlyOverride: true,
    rowsToPurge: { tasks: 8, subtasks: 14, cashRequests: 4, liquidations: 4, receipts: 5, taskAttachments: 6, libraryFiles: 1, comments: 10, chatMessages: 22 },
    trailsPreserved: { auditEvents: 41, budgetLedgerEntries: 12, generalJournalEntries: 8, taskStatusHistory: 19, projectFieldHistory: 4, workTreeEvents: 9, projectLibraryEvents: 2, blockchainCertificates: 1 },
    storageSummary: { totalFiles: 12, totalBytes: 4_194_304, byBucket: [{ bucket: "budget-receipts", files: 5, bytes: 2_000_000 }] },
    fiscalRollup: [{ fiscalBudgetId: "fb-1", fiscalYear: 2021, budgetStatus: "closed", committedAmount: 150000, spentAmount: 145000 }],
  });
  mocks.executePurge.mockResolvedValue({ disposition: { dispositionId: "disp-1" }, storageDrain: { claimed: 12, deleted: 12, failed: 0 } });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("resolves Archive & Retention admin navigation sub-tab cleanly", () => {
  expect(resolveSupportPage("administration", "Archive & Retention")).toBe("System & Maintenance");
  expect(resolveSupportSubTab("administration", "Archive & Retention")).toBe("retention");
});

it("renders retention policy presets, blocks purging unsealed archives, and saves updated policy", async () => {
  render(<ArchiveRetentionMaintenance embedded />);
  expect(await screen.findByText("Public Market Drainage Upgrade")).toBeVisible();
  expect(screen.getByText("Unsealed Legacy Initiative")).toBeVisible();

  // Unsealed project's Preview Purge button is disabled
  const unsealedRow = screen.getByText("Unsealed Legacy Initiative").closest("tr")!;
  expect(within(unsealedRow).getByRole("button", { name: /Preview Purge/ })).toBeDisabled();

  // Clicking 10-year COA preset enables Save Retention Policy
  fireEvent.click(screen.getByRole("button", { name: "10 years (COA financial)" }));
  const saveBtn = screen.getByRole("button", { name: "Save Retention Policy" });
  expect(saveBtn).toBeEnabled();
  fireEvent.click(saveBtn);
  await waitFor(() =>
    expect(mocks.savePolicy).toHaveBeenCalledWith(
      expect.objectContaining({ archive_retention_days: 3650 }),
    ),
  );
});

it("allows clearing and typing custom day counts without snapping back and toggles safeguards", async () => {
  render(<ArchiveRetentionMaintenance embedded />);
  const autoInput = (await screen.findByLabelText(/Auto-Archive After Completion/i)) as HTMLInputElement;
  const retentionInput = screen.getByLabelText(/Sealed Archive Retention/i) as HTMLInputElement;
  const saveBtn = screen.getByRole("button", { name: "Save Retention Policy" });

  // Clearing input must stay empty (not snap back to 30 / 1825) and disable Save
  fireEvent.change(autoInput, { target: { value: "" } });
  expect(autoInput.value).toBe("");
  expect(saveBtn).toBeDisabled();

  fireEvent.change(retentionInput, { target: { value: "" } });
  expect(retentionInput.value).toBe("");
  expect(saveBtn).toBeDisabled();

  // Typing custom values (45d & 730d) shows Custom badges and saves exact custom integers
  fireEvent.change(autoInput, { target: { value: "45" } });
  fireEvent.change(retentionInput, { target: { value: "730" } });
  expect(autoInput.value).toBe("45");
  expect(retentionInput.value).toBe("730");
  expect(screen.getAllByText("Custom").length).toBeGreaterThanOrEqual(2);

  // Toggle Auto-Purge switch
  const autoPurgeSwitch = screen.getByRole("switch", {
    name: /Enable automatic scheduled purge/i,
  });
  expect(autoPurgeSwitch).toHaveAttribute("aria-checked", "false");
  fireEvent.click(autoPurgeSwitch);
  expect(autoPurgeSwitch).toHaveAttribute("aria-checked", "true");

  expect(saveBtn).toBeEnabled();
  fireEvent.click(saveBtn);
  await waitFor(() =>
    expect(mocks.savePolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        project_auto_archive_days: 45,
        archive_retention_days: 730,
        archive_retention_auto_purge: true,
      }),
    ),
  );
});

it("opens dry-run purge preview, shows preserved trails, and requires exact title confirmation", async () => {
  render(<ArchiveRetentionMaintenance embedded />);
  const sealedRow = (await screen.findByText("Public Market Drainage Upgrade")).closest("tr")!;
  fireEvent.click(within(sealedRow).getByRole("button", { name: /Review & Purge/ }));

  const dialog = await screen.findByRole("dialog", { name: /Purge Archived Project/ });
  expect(await within(dialog).findByText("Preserved Permanently (Never Purged)")).toBeVisible();
  expect(within(dialog).getByText(/FY 2021/)).toBeVisible();

  const confirmBtn = within(dialog).getByRole("button", { name: /Permanently Purge Project/ });
  expect(confirmBtn).toBeDisabled();

  fireEvent.change(within(dialog).getByPlaceholderText("Public Market Drainage Upgrade"), {
    target: { value: "Public Market Drainage Upgrade" },
  });
  fireEvent.change(within(dialog).getByLabelText(/Disposition reason/), {
    target: { value: "Retention expired per COA schedule" },
  });
  expect(confirmBtn).toBeEnabled();

  fireEvent.click(confirmBtn);
  await waitFor(() =>
    expect(mocks.executePurge).toHaveBeenCalledWith(
      "proj-sealed",
      expect.objectContaining({
        confirm_title: "Public Market Drainage Upgrade",
        reason: "Retention expired per COA schedule",
        early_override: false,
      }),
    ),
  );
});

describe("retentionService direct Supabase RPC fallback", () => {
  it("falls back to Admin-guarded Supabase RPCs when the local Python server is offline", async () => {
    const svc = mocks.realService!;
    const offlineError = Object.assign(new Error("Local eFlow gateway (port 8322) is offline."), {
      name: "GatewayHttpStatusError",
      status: 503,
    });
    mocks.phase2Request.mockRejectedValue(offlineError);

    mocks.supabaseRpc.mockResolvedValueOnce({ data: sampleOverview, error: null });
    const overview = await svc.fetchRetentionOverview();
    expect(mocks.supabaseRpc).toHaveBeenLastCalledWith("admin_get_retention_overview");
    expect(overview.archivedProjects).toHaveLength(2);

    const updatedPolicy = { ...sampleOverview.policy, archive_retention_days: 3650 };
    mocks.supabaseRpc.mockResolvedValueOnce({ data: updatedPolicy, error: null });
    const saved = await svc.saveRetentionPolicy(updatedPolicy);
    expect(mocks.supabaseRpc).toHaveBeenLastCalledWith("retention_admin_save_policy", {
      p_policy: updatedPolicy,
    });
    expect(saved.archive_retention_days).toBe(3650);

    mocks.supabaseRpc.mockResolvedValueOnce({
      data: { projectId: "proj-sealed", projectTitle: "Public Market Drainage Upgrade" },
      error: null,
    });
    const preview = await svc.fetchProjectPurgePreview("proj-sealed", "purge_all_public");
    expect(mocks.supabaseRpc).toHaveBeenLastCalledWith("admin_preview_project_purge", {
      p_project_id: "proj-sealed",
      p_public_mode: "purge_all_public",
    });
    expect(preview.projectId).toBe("proj-sealed");

    mocks.supabaseRpc.mockResolvedValueOnce({ data: {}, error: null });
    const holdRes = await svc.updateProjectLegalHold("proj-sealed", true, "COA audit hold");
    expect(mocks.supabaseRpc).toHaveBeenLastCalledWith("admin_set_project_legal_hold", {
      p_project_id: "proj-sealed",
      p_hold: true,
      p_reason: "COA audit hold",
    });
    expect(holdRes).toEqual({ projectId: "proj-sealed", legalHold: true, saved: true });

    mocks.supabaseRpc.mockResolvedValueOnce({
      data: { purged: 1, notified: 2, blockedUnsealed: 1, autoPurgeEnabled: false },
      error: null,
    });
    const maint = await svc.runRetentionMaintenanceNow();
    expect(mocks.supabaseRpc).toHaveBeenLastCalledWith("admin_evaluate_retention_due");
    expect(maint).toEqual({
      evaluation: { purged: 1, notified: 2, blockedUnsealed: 1, autoPurgeEnabled: false },
      storageDrain: { claimed: 0, deleted: 0, failed: 0 },
    });

    mocks.supabaseRpc.mockResolvedValueOnce({
      data: { id: "disp-1", projectId: "proj-sealed" },
      error: null,
    });
    const cert = await svc.fetchDispositionCertificate("disp-1");
    expect(mocks.supabaseRpc).toHaveBeenLastCalledWith("admin_get_retention_disposition_detail", {
      p_disposition_id: "disp-1",
    });
    expect(cert.id).toBe("disp-1");
  });

  it("keeps executeProjectPurge on phase2Request with a clear message when offline and never swallows 401/403/422 errors", async () => {
    const svc = mocks.realService!;

    // Offline purge must NOT silently fall back to RPC; it must explain the local worker requirement
    mocks.phase2Request.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(
      svc.executeProjectPurge("proj-sealed", {
        confirm_title: "Public Market Drainage Upgrade",
        reason: "COA retention expired",
        early_override: false,
      }),
    ).rejects.toThrow(/local eFlow maintenance worker/i);
    expect(mocks.supabaseRpc).not.toHaveBeenCalled();

    // Real 401/403/422 errors must propagate without triggering RPC fallback
    for (const [status, message] of [
      [401, "Your session needs to be refreshed. Please sign in again."],
      [403, "Administrator settings permission is required."],
      [422, "Auto-archive delay must be between 1 and 3,650 days."],
    ] as const) {
      mocks.phase2Request.mockRejectedValueOnce(Object.assign(new Error(message), { status }));
      await expect(svc.fetchRetentionOverview()).rejects.toThrow(message);
    }
    expect(mocks.supabaseRpc).not.toHaveBeenCalled();
  });
});
