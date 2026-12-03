// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthContext, type AuthContextValue } from "../../src/app/contexts/authContextValue";
import { SessionSecurityProvider } from "../../src/app/features/session-security/SessionSecurityProvider";
import {
  buildLogoutNotice,
  clearLogoutNotice,
  readLogoutNotice,
} from "../../src/app/features/session-security/services/logoutNotice";
import { getSessionActivityStorageKey } from "../../src/app/features/session-security/services/sessionActivityStorage";
import { LogoutReasonModal } from "../../src/pages/Login/components/LogoutReasonModal";

const {
  mockReportUnrecognizedSignIn,
  mockConfirmUnrecognizedSignInWithToken,
  mockRequestPasswordReset,
} = vi.hoisted(() => ({
  mockReportUnrecognizedSignIn: vi.fn(async () => undefined),
  mockConfirmUnrecognizedSignInWithToken: vi.fn(async () => undefined),
  mockRequestPasswordReset: vi.fn(async () => undefined),
}));

vi.mock("../../src/app/features/session-security/services/sessionRegistry", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../src/app/features/session-security/services/sessionRegistry")
    >();
  return {
    ...actual,
    reportUnrecognizedSignIn: mockReportUnrecognizedSignIn,
    confirmUnrecognizedSignInWithToken: mockConfirmUnrecognizedSignInWithToken,
  };
});

vi.mock("../../src/app/features/authentication/services/passwordRecovery", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../src/app/features/authentication/services/passwordRecovery")
    >();
  return {
    ...actual,
    requestPasswordReset: mockRequestPasswordReset,
  };
});

function makeAuthValue(userId: string, logout = vi.fn(async () => undefined)): AuthContextValue {
  return {
    user: { id: userId } as AuthContextValue["user"],
    userProfile: null,
    loading: false,
    permissionsLoading: false,
    error: null,
    login: vi.fn(async () => undefined),
    resetPassword: vi.fn(async () => undefined),
    logout,
    updateUserProfile: vi.fn(),
    clearError: vi.fn(),
    can: () => false,
    permissions: new Set(),
  };
}

describe("LogoutReasonModal", () => {
  beforeEach(() => {
    mockReportUnrecognizedSignIn.mockReset();
    mockReportUnrecognizedSignIn.mockResolvedValue(undefined);
    mockConfirmUnrecognizedSignInWithToken.mockReset();
    mockConfirmUnrecognizedSignInWithToken.mockResolvedValue(undefined);
    mockRequestPasswordReset.mockReset();
    mockRequestPasswordReset.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders inactivity timeout details on the Client login screen and dismisses on click", () => {
    const onDismiss = vi.fn();
    const notice = buildLogoutNotice({
      reason: "inactivity",
      timeoutMinutes: 60,
      occurredAt: Date.parse("2026-11-24T02:00:00Z"),
    });

    render(
      <LogoutReasonModal
        notice={notice}
        isAdminPortal={false}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(screen.getByText("Inactivity timeout")).toBeTruthy();
    expect(screen.getByText("Signed out due to inactivity")).toBeTruthy();
    expect(screen.getByText(/after 1 hour without user activity/i)).toBeTruthy();
    expect(screen.getByText(/eFlow ·/)).toBeTruthy();
    expect(screen.getByText(/10:00\s*AM/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Continue to sign in" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("renders account deactivation notice on the Admin portal and dismisses on Escape", () => {
    const onDismiss = vi.fn();
    const notice = buildLogoutNotice({
      reason: "deactivated",
      occurredAt: Date.parse("2026-11-24T02:00:00Z"),
    });

    render(
      <LogoutReasonModal
        notice={notice}
        isAdminPortal={true}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByText("Account deactivated")).toBeTruthy();
    expect(screen.getByText("Your account was deactivated")).toBeTruthy();
    expect(screen.getByText(/eFlow Admin ·/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Understood" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("renders nothing when there is no logout notice", () => {
    const { container } = render(
      <LogoutReasonModal notice={null} onDismiss={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("replaces 'Report to Admin' with a locked read-only change-password reset flow on the Admin portal", async () => {
    const staleNotice = buildLogoutNotice({
      reason: "signed_in_elsewhere",
      incidentId: "inc-admin-1",
      reportToken: "tok-admin-1",
      newDevice: "Web · Windows · Chrome",
      occurredAt: Date.parse("2026-12-03T09:21:00Z"),
      // Deliberately simulate an older cached notice with legacy staff copy
      detail:
        "eFlow allows one active session per account at a time. If this wasn't you, report it to your Admin immediately to sign out all devices and protect your account.",
    });

    render(
      <LogoutReasonModal
        notice={staleNotice}
        isAdminPortal={true}
        prefilledEmail="admin@ormoc.gov.ph"
        onDismiss={vi.fn()}
        onRequestPasswordReset={vi.fn()}
      />,
    );

    expect(screen.queryByText(/report it to your Admin/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Report to Admin/i })).toBeNull();
    expect(
      screen.getByText(/sign out all devices and send a password reset link to your email address/i),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /This wasn’t me — Change password/i }));

    expect(screen.queryByText(/Optional details for your Admin/i)).toBeNull();
    // Must NEVER expose an editable email input where someone could type another account's email
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("Account email")).toBeTruthy();
    expect(screen.getByText("admin@ormoc.gov.ph")).toBeTruthy();

    // Confirming revokes all sessions AND sends password reset strictly to the locked account email
    fireEvent.click(screen.getByRole("button", { name: /Send reset link & sign out all/i }));

    await waitFor(() => {
      expect(mockReportUnrecognizedSignIn).toHaveBeenCalledWith({
        incidentId: "inc-admin-1",
        token: "tok-admin-1",
        note: "Admin requested password reset and signed out all devices.",
      });
      expect(mockRequestPasswordReset).toHaveBeenCalledWith("admin@ormoc.gov.ph");
    });

    expect(screen.getByText("Password reset sent")).toBeTruthy();
    expect(screen.getByText("All sessions signed out & reset link sent")).toBeTruthy();
    expect(screen.getByText(/admin@ormoc\.gov\.ph/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Send to another email/i })).toBeNull();
  });

  it("allows retrying password reset email without re-consuming the revocation token if email sending fails", async () => {
    mockRequestPasswordReset.mockRejectedValueOnce(new Error("SMTP rate limit reached"));

    const notice = buildLogoutNotice({
      reason: "signed_in_elsewhere",
      incidentId: "inc-admin-2",
      reportToken: "tok-admin-2",
      accountEmail: "superadmin@ormoc.gov.ph",
      isAdminAccount: true,
    });

    render(
      <LogoutReasonModal
        notice={notice}
        isAdminPortal={true}
        onDismiss={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /This wasn’t me — Change password/i }));
    fireEvent.click(screen.getByRole("button", { name: /Send reset link & sign out all/i }));

    await waitFor(() => {
      expect(screen.getByText(/SMTP rate limit reached/i)).toBeTruthy();
    });
    expect(screen.getByText(/All active sessions on your admin account have been signed out/i)).toBeTruthy();
    expect(mockReportUnrecognizedSignIn).toHaveBeenCalledTimes(1);

    mockRequestPasswordReset.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: /Retry sending reset link/i }));

    await waitFor(() => {
      expect(screen.getByText("Password reset sent")).toBeTruthy();
    });
    expect(mockReportUnrecognizedSignIn).toHaveBeenCalledTimes(1);
    expect(mockRequestPasswordReset).toHaveBeenCalledTimes(2);
  });

  it("keeps the standard 'Report to Admin' flow intact for non-admin client portal users", async () => {
    const notice = buildLogoutNotice({
      reason: "signed_in_elsewhere",
      incidentId: "inc-staff-1",
      reportToken: "tok-staff-1",
      newDevice: "Web · Windows · Edge",
    });

    render(
      <LogoutReasonModal
        notice={notice}
        isAdminPortal={false}
        onDismiss={vi.fn()}
        onRequestPasswordReset={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /This wasn’t me — Report to Admin/i }));
    const noteBox = screen.getByLabelText(/Optional details for your Admin/i);
    fireEvent.change(noteBox, { target: { value: "Not my laptop" } });
    fireEvent.click(screen.getByRole("button", { name: /Send report & sign out all/i }));

    await waitFor(() => {
      expect(mockReportUnrecognizedSignIn).toHaveBeenCalledWith({
        incidentId: "inc-staff-1",
        token: "tok-staff-1",
        note: "Not my laptop",
      });
    });
    expect(mockRequestPasswordReset).not.toHaveBeenCalled();
    expect(screen.getByText("Reported to Admin")).toBeTruthy();
  });
});

describe("SessionSecurityProvider fresh-open vs AFK behavior", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-25T07:05:00+08:00"));
    localStorage.clear();
    sessionStorage.clear();
    clearLogoutNotice();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("does NOT immediately log out on fresh site open when stale yesterday activity exists, but still expires after genuine AFK", async () => {
    const userId = "admin-user-1";
    const key = getSessionActivityStorageKey(userId);
    // Simulate stale activity left over from yesterday when the browser was closed
    const twelveHoursAgo = String(Date.now() - 12 * 60 * 60 * 1000);
    localStorage.setItem(key, twelveHoursAgo);
    sessionStorage.setItem(key, twelveHoursAgo);

    const logout = vi.fn(async () => undefined);
    render(
      <AuthContext.Provider value={makeAuthValue(userId, logout)}>
        <SessionSecurityProvider timeoutMs={60 * 60 * 1000} warningLeadMs={5 * 60 * 1000}>
          <div>Active Workspace</div>
        </SessionSecurityProvider>
      </AuthContext.Provider>,
    );

    // Must NOT kick out on initial open and must clean up stale localStorage key
    expect(logout).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
    expect(readLogoutNotice()).toBeNull();

    // Still active at 54 minutes AFK
    act(() => {
      vi.advanceTimersByTime(54 * 60 * 1000);
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(logout).not.toHaveBeenCalled();

    // Warning dialog appears at 55 minutes AFK
    act(() => {
      vi.advanceTimersByTime(60 * 1000);
    });
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(screen.getByText("Your session is about to expire")).toBeTruthy();
    expect(logout).not.toHaveBeenCalled();

    // Auto-expires after full 60 minutes AFK while open
    await act(async () => {
      vi.advanceTimersByTime(5 * 60 * 1000);
    });
    expect(logout).toHaveBeenCalledWith({ preserveNotice: true });
    expect(readLogoutNotice()).toMatchObject({
      reason: "inactivity",
      title: "Signed out due to inactivity",
    });
  });
});
