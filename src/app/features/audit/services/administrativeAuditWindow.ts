import { supabase } from "../../../../lib/supabase";
import type { AuditEvent } from "../../../services/auditService";
export const ADMIN_AUDIT_WINDOW = 500;
async function readAuditWindow() {
  if (typeof supabase.rpc === "function") {
    const { data, error } = await supabase.rpc("eflow_audit_window");
    if (error?.code !== "PGRST202") {
      return { data: data?.events as Record<string, any>[] | undefined, error, count: data?.total as number | undefined };
    }
  }
  return supabase.from("audit_events").select("*", { count: "exact" })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false }).limit(ADMIN_AUDIT_WINDOW);
}
export async function fetchAdministrativeAuditWindow(): Promise<{
  events: AuditEvent[];
  total: number;
}> {
  const { data, error, count } = await readAuditWindow();
  if (error)
    throw new Error(
      "Administrative audit could not be read. Retry to verify its coverage.",
    );
  if (
    !Array.isArray(data) ||
    !Number.isInteger(count) ||
    count! < 0 ||
    data.length !== Math.min(count!, ADMIN_AUDIT_WINDOW)
  )
    throw new Error("Administrative audit coverage could not be verified.");
  return {
    total: count!,
    events: data.map((row) => ({
      id: row.id,
      actorId: row.actor_id || undefined,
      actorName: row.actor_name || "System",
      entityType: row.entity_type || "",
      entityId: row.entity_id || undefined,
      targetLabel: row.target_label || undefined,
      action: row.action || "",
      reason: row.reason || undefined,
      changeSummary: row.change_summary || undefined,
      beforeData: row.before_data,
      afterData: row.after_data,
      metadata: row.metadata,
      orgId: row.org_id || undefined,
      createdAt: Date.parse(row.created_at),
    })),
  };
}
export function subscribeAdministrativeAuditInvalidation(onChange: () => void) {
  // Audit payloads intentionally stay outside the Realtime publication.
  const visible = () => { if (!document.hidden) onChange(); };
  const timer = window.setInterval(visible, 60_000);
  window.addEventListener("focus", visible);
  window.addEventListener("online", visible);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", visible);
    window.removeEventListener("online", visible);
  };
}
