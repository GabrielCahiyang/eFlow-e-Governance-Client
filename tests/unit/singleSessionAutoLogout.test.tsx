// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildLogoutNotice,
  clearLogoutNotice,
  formatLogoutTimestamp,
  parseLogoutNotice,
  readLogoutNotice,
  writeLogoutNotice,
} from "../../src/app/features/session-security/services/logoutNotice";
import {
  beginSelfReauth,
  endSelfReauth,
  getOrCreateDeviceId,
  isSelfReauthInFlight,
  sessionIdFromAccessToken,
} from "../../src/app/features/session-security/services/sessionRegistry";
import { resolveNotificationDestination } from "../../src/app/features/notifications/navigation";
import { getNotificationDetail } from "../../src/app/features/notifications/presentation";
import { auditActionTone, humanizeAuditAction } from "../../src/app/features/audit/presentation";
import { LogoutReasonModal } from "../../src/pages/Login/components/LogoutReasonModal";
import type { Notification } from "../../src/app/services/notificationService";

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.sig`;
}

describe("Single-session auto-logout & report flow", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.stubEnv("VITE_SUPABASE_URL", "https://project.supabase.co");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "anon-key");
    localStorage.clear();
    clearLogoutNotice();
  });

  afterEach(() => {
    cleanup();
    while (isSelfReauthInFlight()) endSelfReauth();
    localStorage.clear();
  });

  it("extracts session_id from JWT access tokens and persists a stable device id", () => {
    const token = makeJwt({ sub: "u1", session_id: "11111111-2222-3333-4444-555555555555" });
    expect(sessionIdFromAccessToken(token)).toBe("11111111-2222-3333-4444-555555555555");
    expect(sessionIdFromAccessToken("not-a-jwt")).toBeNull();
    expect(sessionIdFromAccessToken(null)).toBeNull();

    const first = getOrCreateDeviceId();
    const second = getOrCreateDeviceId();
    expect(first).toMatch(/^web-/);
    expect(second).toBe(first);

    expect(isSelfReauthInFlight()).toBe(false);
    beginSelfReauth();
    expect(isSelfReauthInFlight()).toBe(true);
    endSelfReauth();
    expect(isSelfReauthInFlight()).toBe(false);
  });

  it("preserves displacement metadata and formats timestamps in PH MM/DD/YYYY hh:mmAM/PM", () => {
    const occurredAt = Date.parse("2026-12-02T07:25:00Z"); // 12/02/2026 03:25PM PHT
    expect(formatLogoutTimestamp(occurredAt)).toMatch(/12\/02\/2026,?\s+03:25\s*PM/i);

    const written = writeLogoutNotice({
      reason: "signed_in_elsewhere",
      incidentId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      reportToken: "a".repeat(64),
      newDevice: "Web · Windows · Firefox",
      displacedDevice: "Web · Windows · Chrome",
      supportEmail: "it@ledipo.gov.ph",
      occurredAt,
    });

    const readBack = readLogoutNotice();
    expect(readBack).toEqual(written);
    expect(readBack?.reason).toBe("signed_in_elsewhere");
    expect(readBack?.newDevice).toBe("Web · Windows · Firefox");
    expect(readBack?.reportToken).toBe("a".repeat(64));

    const legacy = parseLogoutNotice("Signed out because you logged in on another device");
    expect(legacy?.reason).toBe("signed_in_elsewhere");
  });

  it("renders 'Signed in on another device' modal, supports 'That was me' and 'This wasn't me — Report to Admin'", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "reported" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const onDismiss = vi.fn();
    const onReset = vi.fn();
    const notice = buildLogoutNotice({
      reason: "signed_in_elsewhere",
      incidentId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      reportToken: "b".repeat(64),
      newDevice: "Web · macOS · Safari",
      supportEmail: "support@ledipo.gov.ph",
      occurredAt: Date.parse("2026-12-02T07:25:00Z"),
    });

    render(
      <LogoutReasonModal
        notice={notice}
        onDismiss={onDismiss}
        onRequestPasswordReset={onReset}
      />,
    );

    expect(screen.getByText("Signed in on another device")).toBeTruthy();
    expect(screen.getByText("Web · macOS · Safari")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /This wasn’t me — Report to Admin/i }));

    const textarea = screen.getByLabelText("Optional details for your Admin");
    expect(screen.getByText("0 / 300")).toBeTruthy();
    fireEvent.change(textarea, { target: { value: "Not my laptop!" } });
    expect(screen.getByText("14 / 300")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Send report & sign out all/i }));

    await waitFor(() => {
      expect(screen.getByText(/Admin alerted & all sessions signed out/i)).toBeTruthy();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://project.supabase.co/functions/v1/report-unrecognized-signin");
    expect(JSON.parse(init.body)).toEqual({
      action: "report",
      incident_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      token: "b".repeat(64),
      note: "Not my laptop!",
    });

    fireEvent.click(screen.getByRole("button", { name: /Reset password/i }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onReset).toHaveBeenCalledOnce();
  });

  it("confirms 'That was me' via token endpoint and dismisses cleanly", () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "confirmed" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const onDismiss = vi.fn();
    const notice = buildLogoutNotice({
      reason: "signed_in_elsewhere",
      incidentId: "11111111-2222-3333-4444-555555555555",
      reportToken: "c".repeat(64),
      newDevice: "Web · Windows · Edge",
    });

    render(<LogoutReasonModal notice={notice} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole("button", { name: "That was me" }));

    expect(onDismiss).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      action: "confirm",
      incident_id: "11111111-2222-3333-4444-555555555555",
      token: "c".repeat(64),
    });
  });

  it("routes security notifications cleanly and hides internal incident UUID from detail text", () => {
    const adminAlert: Notification = {
      id: "n-1",
      type: "security_alert",
      title: "Unrecognized sign-in reported",
      message: "Staff reported an unrecognized sign-in.",
      read: false,
      createdAt: Date.now(),
      reason: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    };
    const userAlert: Notification = {
      ...adminAlert,
      id: "n-2",
      type: "security_new_sign_in",
      title: "New sign-in on your account",
    };

    expect(resolveNotificationDestination(adminAlert, "admin")).toMatchObject({
      section: "users",
      page: "Reported sign-ins",
    });
    expect(resolveNotificationDestination(adminAlert, "member")).toBeNull();
    expect(resolveNotificationDestination(userAlert, "member")).toMatchObject({
      section: "settings",
      page: "Security",
    });

    expect(getNotificationDetail(adminAlert)).toBeNull();
    expect(getNotificationDetail(userAlert)).toBeNull();

    expect(humanizeAuditAction("security.session_displaced")).toBe("Signed in on another device");
    expect(humanizeAuditAction("security.unrecognized_signin_reported")).toBe("Unrecognized sign-in reported");
    expect(humanizeAuditAction("settings.single_session.updated")).toBe("Single-session policy updated");
    expect(auditActionTone("security.unrecognized_signin_reported")).toBe("bad");
    expect(auditActionTone("security.session_displaced")).toBe("warn");
    expect(auditActionTone("security.incident_acknowledged")).toBe("good");
  });
});
