// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  edgeRequest: vi.fn(),
  toast: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock("../../src/lib/supabase", () => ({
  supabase: {
    rpc: mocks.rpc,
  },
}));

vi.mock("../../src/app/shared/edgeRequest", () => ({
  edgeRequest: mocks.edgeRequest,
}));

vi.mock("../../src/app/components/ui/Toast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock("../../src/app/components/ui/useConfirmation", () => ({
  useConfirmation: () => ({
    confirm: mocks.confirm,
    dialog: null,
  }),
}));

import { CloudBackupHealthWorkspace } from "../../src/app/features/administration/components/data-tools/CloudBackupHealthWorkspace";

const sampleHealth = {
  checkedAt: "2026-12-23T02:00:00Z",
  database: {
    sizeBytes: 45_088_768, // ~43.0 MB
    limitBytes: 524_288_000, // 500 MB
    cronLogBytes: 2_162_688, // 2.1 MB
    cronLogRows: 11949,
    activeUsers: 5,
    projects: 6,
    tasks: 29,
  },
  storage: {
    totalBytes: 53_248, // 52 KB
    limitBytes: 1_073_741_824, // 1 GB
    totalFiles: 2,
    buckets: [
      {
        id: "budget-receipts",
        public: false,
        fileSizeLimitBytes: 10_485_760,
        fileCount: 2,
        totalBytes: 53_248,
      },
      {
        id: "task-attachments",
        public: false,
        fileSizeLimitBytes: 10_485_760,
        fileCount: 0,
        totalBytes: 0,
      },
    ],
  },
  schedule: {
    cronUtc: "0 19 * * 6",
    labelPht: "Every Sunday · 03:00AM PHT",
    destination: "Private Google Drive (eFlow-Backups)",
    encryption: "AES-256-CBC (PBKDF2)",
    retentionSnapshots: 12,
  },
  recentRuns: [
    {
      id: "run-1",
      snapshotId: "eflow-db-2026-12-27_0300PHT",
      triggerSource: "schedule" as const,
      status: "completed" as const,
      destination: "Google Drive (eFlow-Backups)",
      dbPlainBytes: 4_500_000,
      dbEncryptedBytes: 4_500_032,
      dbSha256: "abcdef1234567890fedcba",
      tocEntries: 420,
      storageTotalObjects: 2,
      storageDeltaObjects: 2,
      storageTotalBytes: 53_248,
      errorMessage: null,
      workflowRunUrl: "https://github.com/Rivaly-Kun/eFlow-e-Governance-Project/actions/runs/1",
      startedAt: "2026-12-26T19:00:00Z",
      completedAt: "2026-12-26T19:01:30Z",
      createdAt: "2026-12-26T19:01:30Z",
    },
  ],
};

beforeEach(() => {
  mocks.rpc.mockReset();
  mocks.edgeRequest.mockReset();
  mocks.toast.mockReset();
  mocks.confirm.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
});

describe("CloudBackupHealthWorkspace", () => {
  it("renders live DB/Storage meters, bucket limits, PHT backup history, and disables Run backup now when unconfigured", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: sampleHealth, error: null });
    mocks.edgeRequest.mockResolvedValueOnce({
      configured: false,
      repo: "Rivaly-Kun/eFlow-e-Governance-Project",
      workflow: "weekly-backup.yml",
      ref: "main",
      workflowUrl:
        "https://github.com/Rivaly-Kun/eFlow-e-Governance-Project/actions/workflows/weekly-backup.yml",
    });

    render(<CloudBackupHealthWorkspace />);

    await waitFor(() => {
      expect(screen.getByText("43.0 MB")).toBeTruthy();
    });
    expect(screen.getAllByText("52 KB").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("budget-receipts")).toBeTruthy();
    expect(screen.getByText("task-attachments")).toBeTruthy();
    expect(screen.getByText("eflow-db-2026-12-27_0300PHT")).toBeTruthy();
    expect(screen.getByText("12/27/2026, 03:01 AM")).toBeTruthy();
    expect(screen.getByText("Verified")).toBeTruthy();
    const runButton = screen.getByRole("button", { name: "Run backup now" });
    expect(runButton.getAttribute("aria-disabled") === "true" || runButton.hasAttribute("disabled")).toBe(true);
    fireEvent.click(runButton);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(screen.getByText(/GITHUB_BACKUP_TOKEN/)).toBeTruthy();
  });

  it("confirms and dispatches an on-demand cloud backup when configured", async () => {
    mocks.rpc.mockResolvedValueOnce({
      data: { ...sampleHealth, recentRuns: [] },
      error: null,
    });
    mocks.edgeRequest
      .mockResolvedValueOnce({
        configured: true,
        repo: "Rivaly-Kun/eFlow-e-Governance-Project",
        workflow: "weekly-backup.yml",
        ref: "main",
        workflowUrl:
          "https://github.com/Rivaly-Kun/eFlow-e-Governance-Project/actions/workflows/weekly-backup.yml",
      })
      .mockResolvedValueOnce({
        dispatched: true,
        repo: "Rivaly-Kun/eFlow-e-Governance-Project",
        workflow: "weekly-backup.yml",
        ref: "main",
        include_storage: true,
        workflowUrl:
          "https://github.com/Rivaly-Kun/eFlow-e-Governance-Project/actions/workflows/weekly-backup.yml",
      });

    render(<CloudBackupHealthWorkspace />);

    await waitFor(() => {
      expect(screen.getByText("No cloud backups recorded yet")).toBeTruthy();
    });

    const triggerBtn = screen.getByRole("button", { name: "Run backup now" });
    expect(triggerBtn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(triggerBtn);

    await waitFor(() => {
      expect(mocks.confirm).toHaveBeenCalledTimes(1);
      expect(mocks.edgeRequest).toHaveBeenCalledWith("admin/backups/trigger", {
        method: "POST",
        body: JSON.stringify({ include_storage: true }),
      });
    });

    await waitFor(() => {
      expect(screen.getByText(/Backup workflow dispatched on/)).toBeTruthy();
    });
  });
});
