import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });

it("keeps localhost and empty hostnames on gateway by default and supports explicit rollback", async () => {
  vi.stubEnv("VITE_EFLOW_ACCOUNT_BACKEND", "");
  const { accountEdgeRoute } = await import("../../src/app/shared/accountBackend");
  expect(accountEdgeRoute("/office-team")).toBe(false);
  expect(accountEdgeRoute("/admin/users/create")).toBe(false);

  vi.resetModules();
  vi.stubGlobal("window", { location: { hostname: "" } });
  const blankHost = await import("../../src/app/shared/accountBackend");
  expect(blankHost.accountEdgeRoute("/office-team")).toBe(false);

  vi.resetModules();
  vi.stubEnv("VITE_EFLOW_ACCOUNT_BACKEND", "gateway");
  vi.stubGlobal("window", { location: { hostname: "e-flow-e-governance-project.vercel.app" } });
  const rollback = await import("../../src/app/shared/accountBackend");
  expect(rollback.accountEdgeRoute("/office-team")).toBe(false);
});

it("defaults hosted deployments to edge when unset", async () => {
  vi.stubEnv("VITE_EFLOW_ACCOUNT_BACKEND", "");
  vi.stubGlobal("window", { location: { hostname: "e-flow-e-governance-project.vercel.app" } });
  const { accountEdgeRoute } = await import("../../src/app/shared/accountBackend");
  expect(accountEdgeRoute("/office-team")).toBe(true);
  expect(accountEdgeRoute("/invitations")).toBe(true);
  expect(accountEdgeRoute("/admin/backups")).toBe(false);
  vi.unstubAllGlobals();
});

it("only switches supported account routes after deployment", async () => {
  vi.stubEnv("VITE_EFLOW_ACCOUNT_BACKEND", "edge");
  const { accountEdgeRoute } = await import("../../src/app/shared/accountBackend");
  for (const route of ["/office-team", "/invitations", "/invitations/accept", "/invitations/managed-account/activate",
    "/admin/users/pending-activation/id/approve", "/admin/users/create", "/onboarding/me"]) {
    expect(accountEdgeRoute(route), route).toBe(true);
  }
  for (const route of ["/pds/upload", "/invitations/project-office", "/admin/retention/overview",
    "/project-invitations/validate", "/professional-profile/me", "/admin/backups"]) {
    expect(accountEdgeRoute(route), route).toBe(false);
  }
});
