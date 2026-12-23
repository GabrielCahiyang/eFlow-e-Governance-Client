import { createClient } from "npm:@supabase/supabase-js@2.108.2";

export class Problem extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}
export function requireThat(
  ok: unknown,
  message = "Access denied.",
  status = 403,
): asserts ok {
  if (!ok) throw new Problem(message, status);
}
export function env(name: string) {
  const value = Deno.env.get(name)?.trim();
  requireThat(value, "Account service is not configured.", 503);
  return value;
}
export type Body = Record<string, unknown>;
export function record(value: unknown): Body {
  requireThat(
    value && typeof value === "object" && !Array.isArray(value),
    "Invalid request.",
    422,
  );
  return value as Body;
}
export function field(value: unknown, max = 160, min = 1) {
  requireThat(
    typeof value === "string" && value.trim().length >= min &&
      value.length <= max &&
      !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/.test(value),
    "Invalid field.",
    422,
  );
  return value.trim();
}
export function uuid(value: unknown) {
  const id = field(value, 36);
  requireThat(
    /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id),
    "Invalid identifier.",
    422,
  );
  return id;
}
export function email(value: unknown) {
  const e = field(value, 254).toLowerCase();
  requireThat(
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e),
    "Enter a valid email address.",
    422,
  );
  return e;
}
export function password(value: unknown) {
  field(value, 128, 12);
  const raw = String(value);
  requireThat(
    /[A-Za-z]/.test(raw) && /[0-9]/.test(raw) && /[^A-Za-z0-9\s]/.test(raw),
    "Include a letter, number and special character.",
    422,
  );
  return raw;
}
export function tags(value: unknown) {
  requireThat(
    Array.isArray(value) && value.length <= 80,
    "Invalid skills.",
    422,
  );
  return [...new Set(value.map((label) => field(label, 100)))];
}
export function skillMap(value: unknown) {
  const input = record(value);
  const labels = tags(Object.keys(input));
  return Object.fromEntries(labels.map((label) => {
    requireThat(typeof input[label] === "boolean", "Invalid skill.", 422);
    return [label, input[label]];
  }));
}
export function newToken() {
  return btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  )
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
export async function digest(value: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(
    new Uint8Array(hash),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export function checked<T>(result: { data: T; error: unknown }) {
  if (result.error) {
    throw new Problem(
      "The operation could not be confirmed. Refresh before retrying.",
      409,
    );
  }
  return result.data;
}
export type DB = ReturnType<typeof client>;
function client(key: string, authorization?: string) {
  return createClient(env("SUPABASE_URL"), key, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: authorization ? { Authorization: authorization } : {} },
  });
}
export async function rpc(db: DB, name: string, args: Body = {}) {
  return checked(await db.rpc(name, args));
}
export async function limit(db: DB, key: string, maximum = 12) {
  const { error } = await db.rpc("eflow_managed_activation_limit", {
    p_key: key,
    p_max: maximum,
  });
  if (error) {
    throw new Problem("Too many attempts. Please wait and try again.", 429);
  }
}
const DEFAULT_APP_URL = "https://e-flow-e-governance-project.vercel.app";

export function projectOrigin() {
  const raw = Deno.env.get("EFLOW_APP_URL")?.trim() || DEFAULT_APP_URL;
  const url = new URL(raw);
  requireThat(
    url.protocol === "https:" ||
      ["localhost", "127.0.0.1"].includes(url.hostname),
    "Invalid site configuration.",
    503,
  );
  return url.origin;
}
function allowedCorsOrigin(
  requestOrigin: string | null,
  configuredOrigin: string,
): string | null {
  if (!requestOrigin) return configuredOrigin;
  if (requestOrigin === configuredOrigin) return requestOrigin;
  try {
    const parsed = new URL(requestOrigin);
    if (
      parsed.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
    ) {
      return parsed.origin;
    }
    if (
      parsed.protocol === "https:" &&
      /^e-flow-e-governance-project(?:-[a-z0-9-]+)?\.vercel\.app$/i.test(
        parsed.hostname,
      )
    ) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}
export async function mail(
  to: string,
  subject: string,
  text: string,
  key: string,
) {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: "Bearer " + env("RESEND_API_KEY"),
      "Content-Type": "application/json",
      "Idempotency-Key": key,
    },
    body: JSON.stringify({
      from: Deno.env.get("RESEND_FROM_EMAIL")?.trim() ||
        Deno.env.get("EFLOW_EMAIL_FROM")?.trim() || env("RESEND_FROM_EMAIL"),
      to: [email(to)],
      subject,
      text,
    }),
  });
  if (!response.ok) {
    throw new Problem(
      "Email delivery failed. Check delivery before resending.",
      502,
    );
  }
  return field((await response.json()).id);
}
export const managedFields =
  "invitation_id email full_name office_id office_name account_role requested_privileged_role source_mode status email_delivery_status expires_at created_at last_sent_at awaiting_authority needs_reconciliation requires_reinvite deleted";
export const officeFields =
  "id email account_role invitation_type status expires_at created_at send_count email_delivery_status";
export function pick(row: Body, fields: string) {
  return Object.fromEntries(
    fields.split(" ").filter((k) => Object.hasOwn(row, k)).map(
      (k) => [k, row[k]],
    ),
  );
}
export async function sendInvite(
  db: DB,
  row: Body,
  token: string,
  managed: boolean,
  copy = false,
) {
  const id = uuid(managed ? row.invitation_id : row.id);
  const hash = await digest(token);
  const result = pick(row, managed ? managedFields : officeFields);
  if (row.token_hash !== hash) return result;
  const link = projectOrigin() +
    (managed ? "/activate-account" : "/accept-invite") + "?token=" + token;
  if (copy && !managed) return { ...result, invitation_url: link };
  const args = { p_id: id, p_hash: hash };
  if (
    !await rpc(
      db,
      managed
        ? "eflow_reserve_managed_activation_email"
        : "phase2_reserve_invitation_email",
      args,
    )
  ) return result;
  let messageId: string | null = null;
  try {
    messageId = await mail(
      email(row.email),
      "Your LEDIPO eFlow invitation",
      "Open this private link to join LEDIPO. Do not forward it.\n\n" + link,
      "invite/" + id + "/" + hash,
    );
  } catch {
    /* The pending invitation remains available for an explicit resend. */
  }
  const status = messageId ? "sent" : "failed";
  if (managed) {
    await rpc(db, "eflow_managed_activation_delivery", {
      ...args,
      p_status: status,
      p_message: messageId,
    });
  } else {checked(
      await db.from("user_invitations").update({
        email_delivery_status: status,
        resend_email_id: messageId,
      })
        .eq("id", id).eq("token_hash", hash).select("id").single(),
    );}
  return {
    ...result,
    email_delivery_status: status,
    ...(!messageId &&
      {
        delivery_error: "Invitation saved. Email delivery was not confirmed.",
      }),
  };
}

export type Context = {
  db: DB;
  path: string;
  method: string;
  body: Body;
  office: { id: string; name: string };
  request: Request;
};
export async function identity(ctx: Context) {
  const authorization = ctx.request.headers.get("Authorization");
  requireThat(authorization?.startsWith("Bearer "), "Sign in again.", 401);
  const jwt = authorization!.slice(7);
  const { data, error } = await ctx.db.auth.getUser(jwt);
  requireThat(!error && data.user, "Sign in again.", 401);
  const scoped = client(env("SUPABASE_ANON_KEY"), authorization!);
  return { user: data.user!, scoped };
}
export async function actor(ctx: Context) {
  const { user, scoped } = await identity(ctx);
  requireThat(
    (await rpc(scoped, "eflow_session_is_current"))?.current === true,
    "Sign in again.",
    401,
  );
  const profile = checked(
    await ctx.db.from("profiles").select("id,role,org_id,is_active")
      .eq("id", user.id).eq("is_active", true).single(),
  );
  const admin = await rpc(ctx.db, "is_admin", { caller_id: user.id }) === true;
  requireThat(
    profile && (profile.org_id === ctx.office.id || (admin && !profile.org_id)),
  );
  const can = async (permission: string) =>
    await rpc(ctx.db, "has_permission", {
      p_user_id: user.id,
      p_permission: permission,
    }) === true;
  return { user, scoped, profile, admin, can };
}
export async function publicLimit(ctx: Context, identifier: string) {
  const ip =
    ctx.request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ||
    "unknown";
  await limit(ctx.db, "lean-ip:" + await digest(ip), 30);
  await limit(ctx.db, "lean-key:" + await digest(identifier));
}
export async function handle(
  request: Request,
  name: string,
  route: (ctx: Context) => Promise<unknown>,
) {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Vary": "Origin",
  });
  try {
    const origin = projectOrigin();
    const corsOrigin = allowedCorsOrigin(request.headers.get("Origin"), origin);
    requireThat(corsOrigin);
    headers.set("Access-Control-Allow-Origin", corsOrigin);
    headers.set(
      "Access-Control-Allow-Headers",
      "authorization, apikey, x-client-info, content-type",
    );
    headers.set(
      "Access-Control-Allow-Methods",
      "GET,POST,PATCH,DELETE,OPTIONS",
    );
    if (request.method === "OPTIONS") {
      return new Response(null, { headers, status: 204 });
    }
    const pathname = new URL(request.url).pathname;
    const prefix = "/" + name + "/";
    requireThat(pathname.includes(prefix), "Unknown route.", 404);
    const path = pathname.slice(pathname.indexOf(prefix) + prefix.length);
    const raw = await request.text();
    requireThat(raw.length <= 65536, "Request too large.", 413);
    let body: Body;
    try {
      body = raw ? record(JSON.parse(raw)) : {};
    } catch {
      throw new Problem("Invalid JSON request.", 400);
    }
    const db = client(env("SUPABASE_SERVICE_ROLE_KEY"));
    const offices = checked(
      await db.from("organizations").select("id,name,slug").eq(
        "is_active",
        true,
      ).limit(2),
    );
    requireThat(
      offices?.length === 1 && offices[0].slug === "ledipo",
      "Configure a dedicated LEDIPO project.",
      503,
    );
    const office = offices[0];
    const value = await route({
      db,
      office,
      request,
      path,
      body,
      method: request.method,
    });
    return Response.json(value, { headers });
  } catch (error) {
    const issue = error instanceof Problem
      ? error
      : new Problem("Request could not be confirmed.", 500);
    return Response.json({ detail: issue.message }, {
      headers,
      status: issue.status,
    });
  }
}
