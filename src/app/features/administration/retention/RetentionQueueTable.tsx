import { useMemo, useState } from "react";
import { Archive, Eye, Lock, Search, ShieldAlert, Trash2, Unlock } from "lucide-react";
import { Button } from "../../../components/ui/button";
import { StatusPill } from "../../../components/ui/workspace/StatusPill";
import { formatManilaDate } from "../../../shared/calendarDisplay";
import { formatStorageBytes } from "./retentionService";
import type { RetentionArchivedProject, RetentionProjectStatus } from "./types";

const STATUS_META: Record<
  RetentionProjectStatus,
  { label: string; tone: "neutral" | "info" | "positive" | "warning" | "negative" }
> = {
  on_hold: { label: "Legal Hold", tone: "warning" },
  blocked_unsealed: { label: "Unsealed", tone: "negative" },
  ready_for_purge: { label: "Ready", tone: "info" },
  expiring_soon: { label: "Expiring", tone: "warning" },
  retained: { label: "Retained", tone: "positive" },
};

function formatDate(iso?: string | null): string {
  return formatManilaDate(iso, "—");
}

export function RetentionQueueTable({
  projects,
  busy,
  onToggleHold,
  onPreviewPurge,
}: {
  projects: RetentionArchivedProject[];
  busy: boolean;
  onToggleHold: (project: RetentionArchivedProject) => void;
  onPreviewPurge: (project: RetentionArchivedProject) => void;
}) {
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.orgName.toLowerCase().includes(q),
    );
  }, [projects, query]);

  return (
    <section
      className="eflow-ret-card eflow-ret-span-12"
      aria-label="Archived projects retention queue"
    >
      <div className="eflow-ret-card__head">
        <div className="flex items-center gap-2">
          <h3 className="eflow-ret-card__title">
            <Archive size={15} aria-hidden="true" />
            Archived Projects Queue
          </h3>
          <span className="eflow-ret-pill">{filtered.length}</span>
        </div>

        {projects.length > 0 && (
          <div className="eflow-ret-search">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              maxLength={120}
              aria-label="Search archived projects"
              placeholder="Search project or office…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        )}
      </div>

      {!filtered.length ? (
        <div className="eflow-ret-empty">
          {projects.length === 0
            ? "No archived projects in retention."
            : "No matching archived projects."}
        </div>
      ) : (
        <div
          className="eflow-retention-table-wrap"
          role="region"
          aria-label="Archived projects retention records"
          tabIndex={0}
        >
          <table className="eflow-retention-table">
            <thead>
              <tr>
                <th scope="col">Project</th>
                <th scope="col">Seal</th>
                <th scope="col">Schedule (PH)</th>
                <th scope="col">Status</th>
                <th scope="col">Footprint</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((project) => {
                const meta = STATUS_META[project.status] ?? STATUS_META.retained;
                const canOpenPurge =
                  project.status !== "on_hold" && project.status !== "blocked_unsealed";
                return (
                  <tr key={project.id}>
                    <td>
                      <strong className="text-[var(--eflow-text)]">{project.title}</strong>
                      <span className="eflow-retention-sub">
                        {project.orgName} · {formatDate(project.archivedAt)}
                      </span>
                      {project.legalHold.active && project.legalHold.reason && (
                        <span className="eflow-retention-sub">
                          Hold: {project.legalHold.reason}
                        </span>
                      )}
                    </td>
                    <td>
                      {project.isSealed ? (
                        <>
                          <StatusPill
                            label={`v${project.latestSealVersion ?? 1}`}
                            tone="positive"
                          />
                          <span className="eflow-retention-sub tabular-nums">
                            {formatDate(project.sealedAt)}
                            {project.blockNumber
                              ? ` · #${project.blockNumber.toLocaleString()}`
                              : ""}
                          </span>
                        </>
                      ) : (
                        <>
                          <StatusPill label="Not sealed" tone="negative" />
                          <span className="eflow-retention-sub">
                            <ShieldAlert size={11} className="inline mr-1" aria-hidden="true" />
                            Seal first
                          </span>
                        </>
                      )}
                    </td>
                    <td className="tabular-nums">
                      {project.expiresAt ? (
                        <>
                          <strong>{formatDate(project.expiresAt)}</strong>
                          <span className="eflow-retention-sub">
                            {project.isExpired
                              ? `${Math.abs(project.daysRemaining ?? 0)}d past due`
                              : `${project.daysRemaining ?? 0}d left`}
                          </span>
                        </>
                      ) : (
                        <span className="eflow-retention-sub">Awaiting seal</span>
                      )}
                    </td>
                    <td>
                      <StatusPill label={meta.label} tone={meta.tone} />
                    </td>
                    <td className="tabular-nums">
                      <span>
                        {project.taskCount}t · {project.receiptCount}r
                      </span>
                      <span className="eflow-retention-sub">
                        {project.storageObjectCount} files ·{" "}
                        {formatStorageBytes(project.storageBytes)}
                      </span>
                    </td>
                    <td>
                      <div className="eflow-retention-actions">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => onToggleHold(project)}
                        >
                          {project.legalHold.active ? (
                            <>
                              <Unlock size={13} aria-hidden="true" />
                              Release Hold
                            </>
                          ) : (
                            <>
                              <Lock size={13} aria-hidden="true" />
                              Legal Hold
                            </>
                          )}
                        </Button>
                        <Button
                          type="button"
                          variant={project.isExpired && canOpenPurge ? "destructive" : "outline"}
                          size="sm"
                          disabled={busy || !canOpenPurge}
                          onClick={() => onPreviewPurge(project)}
                        >
                          {project.isExpired ? (
                            <>
                              <Trash2 size={13} aria-hidden="true" />
                              Review &amp; Purge
                            </>
                          ) : (
                            <>
                              <Eye size={13} aria-hidden="true" />
                              Preview Purge
                            </>
                          )}
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
