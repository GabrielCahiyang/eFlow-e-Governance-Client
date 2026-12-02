type Config = { url: string; serviceKey: string; extraOrigins?: string };

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxBodyBytes = 4 * 1024;

function reply(status: number, body: Record<string, unknown>) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function allowedOrigin(request: Request, extraOrigins?: string): { requested: boolean; allowed: string } {
  const raw = request.headers.get("Origin");
  if (!raw) return { requested: false, allowed: "" };
  try {
    const origin = new URL(raw);
    const local = origin.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    const vercel = origin.protocol === "https:" &&
      (origin.hostname === "vercel.app" || origin.hostname.endsWith(".vercel.app"));
    const figma = origin.protocol === "https:" &&
      (origin.hostname === "figma.site" || origin.hostname.endsWith(".figma.site"));
    const extras = (extraOrigins ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const configured = extras.includes("*") ||
      extras.some((entry) => {
        try { return new URL(entry).origin === origin.origin; } catch { return false; }
      });
    return { requested: true, allowed: local || vercel || figma || configured ? raw : "" };
  } catch {
    return { requested: true, allowed: "" };
  }
}

function withCors(response: Response, origin: string) {
  if (!origin) return response;
  response.headers.set("Access-Control-Allow-Origin", origin);
  response.headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  response.headers.set("Access-Control-Allow-Headers", "apikey, authorization, content-type");
  response.headers.set("Vary", "Origin");
  return response;
}

async function readBody(request: Request) {
  const text = await request.text().catch(() => "");
  if (!text || text.length > maxBodyBytes) return null;
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const incident = typeof body.incident_id === "string" ? body.incident_id : "";
    const token = typeof body.token === "string" ? body.token : "";
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 300) : "";
    const action = body.action === "confirm" ? "confirm" : "report";
    if (!uuidRegex.test(incident) || token.length < 32 || token.length > 128) return null;
    return { incident, token, note, action } as const;
  } catch {
    return null;
  }
}

export function createReportUnrecognizedSignIn(
  { url, serviceKey, extraOrigins }: Config,
  fetchUpstream = fetch,
) {
  const base = url.replace(/\/+$/, "");

  return async (request: Request) => {
    const origin = allowedOrigin(request, extraOrigins);
    if (origin.requested && !origin.allowed) {
      return reply(403, { detail: "This browser origin is not allowed." });
    }
    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } }), origin.allowed);
    }
    if (request.method !== "POST") {
      return withCors(reply(405, { detail: "Use POST." }), origin.allowed);
    }
    if (!base || !serviceKey) {
      return withCors(reply(503, { detail: "Reporting is unavailable. Contact your Admin." }), origin.allowed);
    }
    const body = await readBody(request);
    if (!body) return withCors(reply(422, { detail: "Check the report details." }), origin.allowed);

    try {
      const rpcName =
        body.action === "confirm"
          ? "eflow_confirm_incident_with_token"
          : "eflow_report_incident_with_token";
      const rpcPayload =
        body.action === "confirm"
          ? { p_incident: body.incident, p_token: body.token }
          : { p_incident: body.incident, p_token: body.token, p_note: body.note || null };

      const response = await fetchUpstream(`${base}/rest/v1/rpc/${rpcName}`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(rpcPayload),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        return withCors(reply(503, { detail: "Reporting is unavailable. Contact your Admin." }), origin.allowed);
      }
      if (body.action === "confirm") {
        return withCors(reply(200, { status: data?.status === "confirmed" ? "confirmed" : "ignored" }), origin.allowed);
      }
      if (data?.status === "reported" || data?.status === "already_reported") {
        return withCors(reply(200, { status: "reported" }), origin.allowed);
      }
      return withCors(
        reply(400, { detail: "This report link is no longer valid. Contact your Admin." }),
        origin.allowed,
      );
    } catch {
      return withCors(reply(503, { detail: "Reporting is unavailable. Contact your Admin." }), origin.allowed);
    }
  };
}
