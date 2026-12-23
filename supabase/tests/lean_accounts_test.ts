import {
  type DB,
  digest,
  handle,
  newToken,
  sendInvite,
} from "../functions/_shared/lean.ts";
import { route as accounts } from "../functions/admin-accounts/handler.ts";
import { route as invitations } from "../functions/invitations-onboarding/handler.ts";

const origin = "https://ledipo.example";
const actorId = crypto.randomUUID(), officeId = crypto.randomUUID();
const office = { id: officeId, slug: "ledipo", name: "LEDIPO" };
function assert(condition: unknown, issue: string) {
  if (!condition) throw Error(issue);
}

async function scenario(path: string, options: {
  token?: boolean;
  current?: boolean;
  active?: boolean;
  org?: string;
  multi?: boolean;
  method?: string;
  body?: unknown;
  origin?: string;
  role?: string;
  permission?: boolean;
  notification?: boolean;
} = {}) {
  Deno.env.set("EFLOW_APP_URL", origin);
  Deno.env.set("SUPABASE_URL", "https://mock.example");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service");
  Deno.env.set("SUPABASE_ANON_KEY", "test-public");
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const name = url.pathname.split("/").pop()!;
    calls.push(name);
    assert(url.origin === "https://mock.example", "unexpected external call");
    if (name === "organizations") {
      return Response.json(options.multi ? [office, office] : [office]);
    }
    if (name === "user") {
      return Response.json({ id: actorId, email: "user@example.org" });
    }
    if (name === "eflow_session_is_current") {
      return Response.json({ current: options.current ?? true });
    }
    if (name === "profiles") {
      return Response.json({
        id: actorId,
        role: options.role ?? "member",
        is_active: options.active ?? true,
        org_id: options.org ?? officeId,
      });
    }
    if (name === "is_admin") return Response.json(options.role === "admin");
    if (name === "has_permission") {
      return Response.json(options.permission ?? false);
    }
    if (name === "notifications") {
      assert(
        url.searchParams.get("actor_id") === "eq." + actorId,
        "actor must match",
      );
      return Response.json(null);
    }
    if (name === "eflow_managed_activation_limit") return Response.json(null);
    if (name === "user_invitations") return Response.json(null);
    throw Error("Unexpected request " + name);
  };
  try {
    const admin = /^(admin|auth|notifications)\//.test(path);
    const endpoint = admin ? "admin-accounts" : "invitations-onboarding";
    const req = new Request(origin + "/functions/v1/" + endpoint + "/" + path, {
      method: options.method ?? "GET",
      headers: {
        Origin: options.origin ?? origin,
        ...(options.token ? { Authorization: "Bearer example" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
    const response = await handle(
      req,
      endpoint,
      admin ? accounts : invitations,
    );
    const result = await response.text();
    assert(!result.includes("test-service"), "leaked credentials");
    return { status: response.status, calls, result };
  } finally {
    globalThis.fetch = original;
  }
}
Deno.test("anonymous callers cannot access management, onboarding, moderation or mail", async () => {
  for (
    const path of [
      "admin/users/pending-activation",
      "office-team",
      "invitations",
      "onboarding/me",
      "admin/chat/messages/update",
      "notifications/email",
    ]
  ) {
    const res = await scenario(path);
    assert(
      res.status === 401 && res.calls.length === 1,
      path + " requires a session",
    );
  }
});
Deno.test("disallowed origin and ambiguous office fail before user lookup", async () => {
  assert(
    (await scenario("office-team", { origin: "https://other.example" })).calls
      .length === 0,
    "wrong origin",
  );
  assert(
    (await scenario("office-team", { token: true, multi: true })).status ===
      503,
    "multiple active offices",
  );
});
Deno.test("session, membership and permission checks precede privileged work", async () => {
  const path = "admin/users/pending-activation";
  for (
    const opts of [{ current: false }, { org: crypto.randomUUID() }, {
      permission: false,
    }]
  ) {
    const res = await scenario(path, { token: true, ...opts });
    assert(
      [401, 403].includes(res.status) &&
        !res.calls.includes("eflow_list_managed_activations"),
      res.result,
    );
  }
  const allowed = await scenario("admin/users/invite-options", {
    token: true,
    role: "admin",
    permission: true,
  });
  assert(
    allowed.status === 200 && allowed.result.includes(officeId),
    allowed.result,
  );
});
Deno.test("cannot delete the signed-in administrator", async () => {
  const response = await scenario("admin/users/" + actorId, {
    token: true,
    method: "DELETE",
    permission: true,
    role: "admin",
  });
  assert(
    response.status === 403 && response.result.includes("own account"),
    response.result,
  );
});
Deno.test("client-supplied recipient cannot trigger mail without an owned notification", async () => {
  const res = await scenario("notifications/email", {
    token: true,
    method: "POST",
    body: { id: crypto.randomUUID(), email: "other@example.org" },
  });
  assert(
    res.status === 403 && res.calls.at(-1) === "notifications",
    res.result,
  );
});
Deno.test("unknown invitation is rate limited and cannot create an account", async () => {
  const response = await scenario("invitations/create-account", {
    method: "POST",
    body: { token: newToken() },
  });
  assert(
    response.status === 400 &&
      response.calls.filter((s) => s === "eflow_managed_activation_limit")
          .length === 2,
    "invalid invite",
  );
});
Deno.test("a retried activation cannot send a replacement token or expose the persisted hash", async () => {
  const first = newToken(), retry = newToken(), hash = await digest(first);
  const result = await sendInvite(
    {} as DB,
    {
      invitation_id: crypto.randomUUID(),
      token_hash: hash,
      email: "invite@example.org",
    },
    retry,
    true,
  );
  assert(
    first !== retry && !JSON.stringify(result).includes(hash),
    "token mismatch",
  );
});
