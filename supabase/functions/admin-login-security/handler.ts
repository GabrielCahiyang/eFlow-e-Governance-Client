type Config = {
  url: string;
  serviceKey: string;
  extraOrigins?: string;
};

const upstreamTimeoutMs = 20_000;
const uuidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function reply(status: number, body: string | Record<string, unknown>) {
  return Response.json(typeof body === "string" ? { detail: body } : body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function parseExtraOrigins(raw?: string) {
  let allowAny = false;
  const exact = new Set<string>();
  if (!raw) return { allowAny, exact };
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed === "*") {
      allowAny = true;
      continue;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        exact.add(parsed.origin);
      }
    } catch {
      // Ignore malformed entries.
    }
  }
  return { allowAny, exact };
}

function browserOrigin(
  request: Request,
  extra: { allowAny: boolean; exact: Set<string> },
) {
  const raw = request.headers.get("Origin");
  if (!raw) return { requested: false, allowed: "" };
  try {
    const origin = new URL(raw);
    const isHttp = origin.protocol === "http:" || origin.protocol === "https:";
    const local =
      origin.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    const vercelApp =
      origin.protocol === "https:" &&
      (origin.hostname === "vercel.app" ||
        origin.hostname.endsWith(".vercel.app"));
    const figmaPreview =
      origin.protocol === "https:" &&
      (origin.hostname === "figma.site" ||
        origin.hostname.endsWith(".figma.site"));
    const configured =
      isHttp && (extra.allowAny || extra.exact.has(origin.origin));
    return {
      requested: true,
      allowed: local || vercelApp || figmaPreview || configured ? raw : "",
    };
  } catch {
    return { requested: true, allowed: "" };
  }
}

function addBrowserCors(response: Response, origin: string) {
  if (!origin) return response;
  response.headers.set("Access-Control-Allow-Origin", origin);
  response.headers.set("Access-Control-Allow-Methods", "GET, PATCH, POST, OPTIONS");
  response.headers.set(
    "Access-Control-Allow-Headers",
    "apikey, authorization, content-type",
  );
  response.headers.set("Vary", "Origin");
  return response;
}

/** Parse ISO-8601 timestamp into epoch microseconds so GoTrue ns vs Postgres us comparison stays exact. */
export function parseIsoMicroseconds(raw: string): bigint | null {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/i.exec(
      raw.trim(),
    );
  if (!match) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? BigInt(Math.trunc(ms)) * 1000n : null;
  }
  const [, y, mo, d, h, mi, s, frac = "", tz] = match;
  const baseMs = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}${tz === "Z" || tz === "z" ? "Z" : tz.includes(":") ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`}`);
  if (!Number.isFinite(baseMs)) return null;
  const paddedMicros = frac.slice(0, 6).padEnd(6, "0");
  return BigInt(Math.trunc(baseMs)) * 1000n + BigInt(paddedMicros);
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

function subPath(request: Request): string {
  const pathname = new URL(request.url).pathname;
  const marker = "/admin-login-security";
  const idx = pathname.indexOf(marker);
  const tail = idx >= 0 ? pathname.slice(idx + marker.length) : pathname;
  return tail.replace(/^\/+|\/+$/g, "");
}

export function createAdminLoginSecurity(
  { url, serviceKey, extraOrigins }: Config,
  fetchUpstream = fetch,
) {
  const base = url.replace(/\/+$/, "");
  const parsedExtraOrigins = parseExtraOrigins(extraOrigins);

  async function upstream(
    method: string,
    path: string,
    body?: object,
    bearer?: string,
  ) {
    const headers: Record<string, string> = {
      apikey: serviceKey,
      Authorization: `Bearer ${bearer ?? serviceKey}`,
    };
    const init: RequestInit = {
      method,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(upstreamTimeoutMs),
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetchUpstream(base + path, init);
    const data = await response.json().catch(() => null);
    return { response, data };
  }

  async function requireAdmin(request: Request): Promise<
    { ok: true; userId: string } | { ok: false; response: Response }
  > {
    const token = bearerToken(request);
    if (!token) {
      return { ok: false, response: reply(401, "Sign in as an Admin to continue.") };
    }
    const authRes = await upstream("GET", "/auth/v1/user", undefined, token);
    const userId =
      authRes.response.ok && typeof authRes.data?.id === "string"
        ? authRes.data.id.trim()
        : "";
    if (!userId) {
      return { ok: false, response: reply(401, "Invalid or expired session.") };
    }
    const profRes = await upstream(
      "GET",
      `/rest/v1/profiles?select=id,role,is_active&id=eq.${encodeURIComponent(userId)}&limit=1`,
    );
    const profile =
      profRes.response.ok && Array.isArray(profRes.data) ? profRes.data[0] : null;
    if (
      !profile ||
      profile.is_active !== true ||
      (profile.role !== "admin" && profile.role !== "super_admin")
    ) {
      return {
        ok: false,
        response: reply(403, "Only Admin can manage account lockouts."),
      };
    }
    return { ok: true, userId };
  }

  async function rpc(name: "admin" | "finish", body: Record<string, unknown>) {
    const { response, data } = await upstream(
      "POST",
      `/rest/v1/rpc/eflow_login_${name}`,
      body,
    );
    if (!response.ok) {
      throw new Error(
        typeof data?.message === "string"
          ? data.message
          : "Login security state unavailable.",
      );
    }
    return data;
  }

  async function handleUnlock(adminId: string, targetUserId: string) {
    const attempt = await rpc("admin", {
      p_actor: adminId,
      p_action: "unlock_begin",
      p_user: targetUserId,
    });
    if (attempt?.status === "not_locked") {
      return reply(200, { status: "not_locked" });
    }
    if (attempt?.status !== "ready" || typeof attempt?.lease !== "string") {
      return reply(409, "This account is being updated. Try again shortly.");
    }
    const lease = attempt.lease;
    try {
      const current = await upstream(
        "GET",
        `/auth/v1/admin/users/${encodeURIComponent(targetUserId)}`,
      );
      if (!current.response.ok) {
        throw new Error("Could not read Auth user state.");
      }
      const actual =
        typeof current.data?.banned_until === "string"
          ? current.data.banned_until
          : null;
      const expected =
        typeof attempt.auth_ban_until === "string"
          ? attempt.auth_ban_until
          : null;

      if (!expected && actual) {
        const actualUs = parseIsoMicroseconds(actual);
        if (actualUs !== null && actualUs > BigInt(Date.now()) * 1000n) {
          await rpc("finish", {
            p_user: targetUserId,
            p_lease: lease,
            p_outcome: "abort",
          }).catch(() => undefined);
          return reply(
            409,
            "An account restriction needs review in Supabase before unlocking.",
          );
        }
      }

      if (expected) {
        if (actual) {
          const actualUs = parseIsoMicroseconds(actual);
          const expectedUs = parseIsoMicroseconds(expected);
          const diff =
            actualUs !== null && expectedUs !== null
              ? actualUs >= expectedUs
                ? actualUs - expectedUs
                : expectedUs - actualUs
              : null;
          if (diff === null || diff > 1000n) {
            await rpc("finish", {
              p_user: targetUserId,
              p_lease: lease,
              p_outcome: "abort",
            }).catch(() => undefined);
            return reply(
              409,
              "A separate account restriction has changed. Review it in Supabase before unlocking.",
            );
          }
        }
        const unban = await upstream(
          "PUT",
          `/auth/v1/admin/users/${encodeURIComponent(targetUserId)}`,
          { ban_duration: "none" },
        );
        if (!unban.response.ok) {
          throw new Error("Failed to lift Auth user ban.");
        }
      }

      const result = await rpc("admin", {
        p_actor: adminId,
        p_action: "unlock_finish",
        p_user: targetUserId,
        p_lease: lease,
      });
      if (result?.status !== "unlocked" && result?.status !== "not_locked") {
        return reply(
          409,
          "Unlock could not be confirmed. Refresh the list before retrying.",
        );
      }
      return reply(200, result);
    } catch {
      await rpc("finish", {
        p_user: targetUserId,
        p_lease: lease,
        p_outcome: "abort",
      }).catch(() => undefined);
      return reply(
        503,
        "The account security service is unavailable. Please try again shortly.",
      );
    }
  }

  async function handleRequest(request: Request): Promise<Response> {
    if (!base || !serviceKey) {
      return reply(
        503,
        "The account security service is unavailable. Please try again shortly.",
      );
    }
    const admin = await requireAdmin(request);
    if (!admin.ok) return admin.response;

    const path = subPath(request);
    try {
      if (request.method === "GET" && path === "") {
        const data = await rpc("admin", {
          p_actor: admin.userId,
          p_action: "read",
        });
        return reply(200, data);
      }

      if (request.method === "PATCH" && path === "") {
        const body = (await request.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        const maxAttempts = body?.max_attempts;
        if (
          !body ||
          Object.keys(body).length !== 1 ||
          typeof maxAttempts !== "number" ||
          !Number.isInteger(maxAttempts) ||
          maxAttempts < 1 ||
          maxAttempts > 20
        ) {
          return reply(422, "Max attempts must be an integer between 1 and 20.");
        }
        const data = await rpc("admin", {
          p_actor: admin.userId,
          p_action: "settings",
          p_limit: maxAttempts,
        });
        return reply(200, data);
      }

      const unlockMatch = /^([^/]+)\/unlock$/.exec(path);
      if (request.method === "POST" && unlockMatch) {
        const targetUserId = decodeURIComponent(unlockMatch[1]);
        if (!uuidRegex.test(targetUserId)) {
          return reply(422, "Invalid user ID.");
        }
        return await handleUnlock(admin.userId, targetUserId);
      }

      return reply(404, "Endpoint not found.");
    } catch {
      return reply(
        503,
        "The account security service is unavailable. Please try again shortly.",
      );
    }
  }

  return async (request: Request) => {
    const origin = browserOrigin(request, parsedExtraOrigins);
    if (origin.requested && !origin.allowed) {
      return reply(403, "This browser origin is not allowed.");
    }
    if (request.method === "OPTIONS") {
      return addBrowserCors(
        new Response(null, {
          status: 204,
          headers: { "Cache-Control": "no-store" },
        }),
        origin.allowed,
      );
    }
    return addBrowserCors(await handleRequest(request), origin.allowed);
  };
}
