// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalBytes,
  objectPath,
  prepareArchive,
  sha256Hex,
} from "../../supabase/functions/project-seals/archive";
import {
  createAdminLoginSecurity,
  parseIsoMicroseconds,
} from "../../supabase/functions/admin-login-security/handler";
import type { ProjectSeal, SealConfiguration } from "../../src/app/features/project-publication/types";

const pubMocks = vi.hoisted(() => ({
  loadSealStatus: vi.fn(),
  loadSealConfiguration: vi.fn(),
  advanceSealQueue: vi.fn(),
  prepareSeal: vi.fn(),
  loadSealPreview: vi.fn(),
  approveSeal: vi.fn(),
  discardSeal: vi.fn(),
  retrySeal: vi.fn(),
  downloadPreviewFile: vi.fn(),
  replacePublicationFile: vi.fn(),
}));

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/app/features/project-publication/services/publicationService", () => ({
  loadSealStatus: pubMocks.loadSealStatus,
  loadSealConfiguration: pubMocks.loadSealConfiguration,
  advanceSealQueue: pubMocks.advanceSealQueue,
  prepareSeal: pubMocks.prepareSeal,
  loadSealPreview: pubMocks.loadSealPreview,
  approveSeal: pubMocks.approveSeal,
  discardSeal: pubMocks.discardSeal,
  retrySeal: pubMocks.retrySeal,
  downloadPreviewFile: pubMocks.downloadPreviewFile,
  replacePublicationFile: pubMocks.replacePublicationFile,
}));

vi.mock("../../src/app/components/ui/Toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

vi.mock("../../src/app/features/project-publication/components/ArchivePreview", () => ({
  ArchivePreview: () => <div data-testid="archive-preview">Archive preview</div>,
}));

import { ProjectSealDialog } from "../../src/app/features/project-publication/components/ProjectSealDialog";

const readySeal: ProjectSeal = {
  id: "10000000-0000-4000-8000-000000000001",
  project_id: "20000000-0000-4000-8000-000000000001",
  version: 1,
  state: "review_ready",
  manifest: JSON.stringify({
    schema_version: 1,
    snapshot_id: "10000000-0000-4000-8000-000000000001",
    project_id: "20000000-0000-4000-8000-000000000001",
    version: 1,
    prepared_at: "2026-11-29T00:00:00Z",
    source_hash: "a".repeat(64),
    previous_certificate: null,
    records: {},
    files: [],
  }),
  manifest_hash: "b".repeat(64),
  approved_at: null,
  archive_uri: null,
  storage_kind: null,
  tx_hash: null,
  chain_id: 80002,
  contract_address: "0xFF690376c2CA42ce7D64a83b00Cd60723abf470B",
  block_number: null,
  block_hash: null,
  publisher: null,
  error: null,
};

function makeLiveConfig(overrides: Partial<NonNullable<SealConfiguration["wallet"]>> = {}): SealConfiguration {
  return {
    mode: "live",
    chain_id: 80002,
    configured: true,
    worker_enabled: true,
    message: "Polygon Amoy sealing ready.",
    wallet: {
      publisher_address: "0x1111111111111111111111111111111111111111",
      balance_wei: "500000000000000000", // 0.5 POL
      balance_pol: "0.5000",
      gas_price_gwei: "30.00",
      estimated_gas_units: 312000,
      estimated_fee_wei: "9360000000000000", // 0.00936 POL
      estimated_fee_pol: "0.00936",
      max_fee_pol: "0.03",
      estimated_seals_remaining: 53,
      can_seal: true,
      insufficient_balance: false,
      fee_exceeds_cap: false,
      low_balance: false,
      block_reason: null,
      contract_address: "0xFF690376c2CA42ce7D64a83b00Cd60723abf470B",
      contract_verified: true,
      rpc_connected: true,
      rpc_host: "polygon-amoy.drpc.org",
      block_number: 24501234,
      checked_at: "2026-11-29T05:00:00Z",
      ...overrides,
    },
  };
}

describe("ProjectSealDialog — POL balance notice & pre-seal confirmation modal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pubMocks.advanceSealQueue.mockResolvedValue({ processed: false });
    pubMocks.approveSeal.mockResolvedValue({ id: readySeal.id, state: "queued" });
    pubMocks.loadSealStatus.mockResolvedValue({
      project_id: readySeal.project_id,
      completed_at: "2026-11-01T00:00:00Z",
      auto_archive_at: "2026-12-01T00:00:00Z",
      snapshot: readySeal,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("blocks publishing and displays explicit warning when publisher POL balance is insufficient", async () => {
    pubMocks.loadSealConfiguration.mockResolvedValue(
      makeLiveConfig({
        balance_wei: "1200000000000000",
        balance_pol: "0.0012",
        estimated_fee_wei: "9360000000000000",
        estimated_fee_pol: "0.00936",
        estimated_seals_remaining: 0,
        can_seal: false,
        insufficient_balance: true,
        block_reason:
          "Insufficient Polygon Amoy POL: wallet has 0.0012 POL, but sealing requires ~0.00936 POL.",
      }),
    );

    render(
      <ProjectSealDialog
        projectId={readySeal.project_id}
        title="Road Rehabilitation 2026"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/0\.0012 POL/).length).toBeGreaterThan(0);
    });

    expect(screen.getByRole("alert").textContent).toMatch(/Insufficient Polygon Amoy POL/i);

    const checkbox = screen.getByRole("checkbox");
    fireEvent.click(checkbox);

    const publishBtn = screen.getByRole("button", { name: /Publish and seal/i }) as HTMLButtonElement;
    expect(publishBtn.disabled).toBe(true);
    expect(pubMocks.approveSeal).not.toHaveBeenCalled();
  });

  it("opens Pre-Blockchain Confirmation Modal with exact BigInt balance-after-seal before approving", async () => {
    const liveConfig = makeLiveConfig();
    pubMocks.loadSealConfiguration.mockResolvedValue(liveConfig);

    render(
      <ProjectSealDialog
        projectId={readySeal.project_id}
        title="Road Rehabilitation 2026"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/0\.5000 POL/)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("checkbox"));
    const publishBtn = screen.getByRole("button", { name: /Publish and seal/i }) as HTMLButtonElement;
    expect(publishBtn.disabled).toBe(false);

    // Clicking Publish and seal opens the confirmation modal instead of immediately calling approveSeal
    fireEvent.click(publishBtn);
    expect(pubMocks.approveSeal).not.toHaveBeenCalled();

    const confirmHeading = await screen.findByText(/Confirm blockchain seal/i);
    const confirmDialog = confirmHeading.closest('[role="dialog"]') as HTMLElement;
    expect(confirmDialog).toBeTruthy();

    // 0.500000 - 0.009360 = 0.490640 POL via BigInt wei math
    await waitFor(() => {
      expect(within(confirmDialog).getByText(/0\.49064/)).toBeTruthy();
    });
    expect(within(confirmDialog).getAllByText(/Polygon Amoy/i).length).toBeGreaterThan(0);

    const finalConfirmBtn = within(confirmDialog).getByRole("button", {
      name: /Confirm & seal on Amoy/i,
    }) as HTMLButtonElement;
    expect(finalConfirmBtn.disabled).toBe(false);

    fireEvent.click(finalConfirmBtn);

    await waitFor(() => {
      expect(pubMocks.approveSeal).toHaveBeenCalledTimes(1);
    });
  });
});

describe("project-seals Edge archive helpers", () => {
  it("produces deterministic sorted-key canonical bytes and rejects non-finite numbers or traversal paths", async () => {
    const a = canonicalBytes({ b: 2, a: { z: true, m: "Café" } });
    const b = canonicalBytes({ a: { m: "Café", z: true }, b: 2 });
    expect(await sha256Hex(a)).toBe(await sha256Hex(b));
    expect(() => canonicalBytes({ bad: Number.NaN })).toThrow();
    for (const badPath of ["../secret", "/abs", "https://evil/x", "a\\b", "a/./b"]) {
      expect(() => objectPath(badPath)).toThrow();
    }
  });

  it("prepares deterministic archive manifest and preserves prior publication copies", async () => {
    const objects = new Map<string, Uint8Array>();
    const storage = {
      async download(bucket: string, path: string) {
        const val = objects.get(`${bucket}:${path}`);
        if (!val) throw new Error("missing");
        return val;
      },
      async putImmutable(bucket: string, path: string, data: Uint8Array) {
        objects.set(`${bucket}:${path}`, data);
      },
    };
    const original = new TextEncoder().encode("Private original");
    const redacted = new TextEncoder().encode("Reviewed public copy");
    const origSha = await sha256Hex(original);
    const copySha = await sha256Hex(redacted);
    objects.set("task-attachments:task/original.pdf", original);
    objects.set(`project-seal-private:old-snap/files/${copySha}`, redacted);

    const res = await prepareArchive(
      {
        id: "new-snap",
        project_id: "proj-1",
        version: 2,
        created_at: "2026-11-29T00:00:00Z",
        source_hash: "c".repeat(64),
        previous_id: "old-snap",
        previous_manifest: JSON.stringify({
          files: [
            {
              publication_copy_of: origSha,
              publication_copy_note: "Redacted IDs",
              sha256: copySha,
              size: redacted.byteLength,
              path: `files/${copySha}`,
              name: "Public.pdf",
              mime_type: "application/pdf",
            },
          ],
        }),
        dossier: {
          task_files: [
            { id: "f1", file_path: "task/original.pdf", file_name: "Original.pdf" },
          ],
        },
      },
      storage,
    );

    expect(res.state).toBe("review_ready");
    const manifest = JSON.parse(res.manifest);
    expect(manifest.files[0].sha256).toBe(copySha);
    expect(manifest.files[0].publication_copy_of).toBe(origSha);
    expect(await sha256Hex(new TextEncoder().encode(res.manifest))).toBe(res.manifest_hash);
  });
});

describe("admin-login-security Edge handler", () => {
  it("enforces admin role, validates max_attempts, and preserves ban ownership on unlock", async () => {
    expect(
      parseIsoMicroseconds("2126-01-01T00:00:00.123457+00:00")! -
        parseIsoMicroseconds("2126-01-01T00:00:00.123456789Z")!,
    ).toBe(1n);

    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method || "GET"} ${url}`);
      if (url.endsWith("/auth/v1/user")) {
        const auth = (init?.headers as Record<string, string>)?.Authorization || "";
        return Response.json({ id: auth.includes("member") ? "member-1" : "admin-1" });
      }
      if (url.includes("/rest/v1/profiles")) {
        const isMember = url.includes("member-1");
        return Response.json([
          { id: isMember ? "member-1" : "admin-1", role: isMember ? "member" : "admin", is_active: true },
        ]);
      }
      if (url.endsWith("/rest/v1/rpc/eflow_login_admin")) {
        const body = JSON.parse(String(init?.body || "{}"));
        if (body.p_action === "read") return Response.json({ max_attempts: 5, accounts: [] });
        if (body.p_action === "unlock_begin") {
          return Response.json({
            status: "ready",
            lease: "lease-1",
            auth_ban_until: "2126-01-01T00:00:00+00:00",
          });
        }
        if (body.p_action === "unlock_finish") return Response.json({ status: "unlocked" });
      }
      if (url.includes("/auth/v1/admin/users/") && init?.method === "GET") {
        return Response.json({ banned_until: "2126-01-01T00:00:00Z" });
      }
      if (url.includes("/auth/v1/admin/users/") && init?.method === "PUT") {
        return Response.json({ id: "00000000-0000-4000-8000-000000000009" });
      }
      return Response.json({ status: "ok" });
    });

    const handler = createAdminLoginSecurity(
      { url: "https://example.supabase.co", serviceKey: "svc-key" },
      fetchMock as unknown as typeof fetch,
    );

    const denied = await handler(
      new Request("https://example.supabase.co/functions/v1/admin-login-security", {
        headers: { Authorization: "Bearer member-jwt" },
      }),
    );
    expect(denied.status).toBe(403);

    const badLimit = await handler(
      new Request("https://example.supabase.co/functions/v1/admin-login-security", {
        method: "PATCH",
        headers: { Authorization: "Bearer admin-jwt", "Content-Type": "application/json" },
        body: JSON.stringify({ max_attempts: 99 }),
      }),
    );
    expect(badLimit.status).toBe(422);

    const okRead = await handler(
      new Request("https://example.supabase.co/functions/v1/admin-login-security", {
        headers: { Authorization: "Bearer admin-jwt" },
      }),
    );
    expect(okRead.status).toBe(200);
    expect(await okRead.json()).toEqual({ max_attempts: 5, accounts: [] });

    const okUnlock = await handler(
      new Request(
        "https://example.supabase.co/functions/v1/admin-login-security/00000000-0000-4000-8000-000000000009/unlock",
        {
          method: "POST",
          headers: { Authorization: "Bearer admin-jwt" },
        },
      ),
    );
    expect(okUnlock.status).toBe(200);
    expect(await okUnlock.json()).toEqual({ status: "unlocked" });
    expect(calls.some((c) => c.startsWith("PUT https://example.supabase.co/auth/v1/admin/users/"))).toBe(true);
  });
});
