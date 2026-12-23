import type { AuditEvent } from "../../services/auditService";
import {
  parseManilaDayEndMs,
  parseManilaDayStartMs,
} from "../../components/ui/filters/filterDateUtils";
import { redactAuditDisplay } from "./presentation";
export interface AuditFilters {
  query: string;
  entityType: string;
  action: string;
  actor: string;
  office: string;
  from: string;
  to: string;
}
export const EMPTY_AUDIT_FILTERS: AuditFilters = {
  query: "",
  entityType: "all",
  action: "all",
  actor: "all",
  office: "all",
  from: "",
  to: "",
};
export function filterAuditEvents(
  events: AuditEvent[],
  filters: AuditFilters,
  label: (event: AuditEvent) => string,
) {
  const from = parseManilaDayStartMs(filters.from) ?? -Infinity;
  const to = parseManilaDayEndMs(filters.to) ?? Infinity;
  const needle = filters.query.trim().toLowerCase();
  return events.filter(
    (event) =>
      (filters.entityType === "all" ||
        filters.entityType === event.entityType) &&
      (filters.action === "all" || filters.action === event.action) &&
      (filters.actor === "all" ||
        filters.actor === (event.actorId || event.actorName)) &&
      (filters.office === "all" || filters.office === event.orgId) &&
      event.createdAt >= from &&
      event.createdAt <= to &&
      (!needle ||
        [
          event.actorName,
          event.action,
          event.entityId,
          event.targetLabel,
          redactAuditDisplay("change_summary", event.changeSummary),
          redactAuditDisplay("reason", event.reason),
          label(event),
        ]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(needle))),
  );
}
