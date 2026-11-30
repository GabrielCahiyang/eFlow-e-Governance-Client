import { useState } from "react";
import { Download, FileCheck2 } from "lucide-react";
import { Button } from "../../../components/ui/button";
import { useToast } from "../../../components/ui/Toast";
import { StatusPill } from "../../../components/ui/workspace/StatusPill";
import { formatManilaDate } from "../../../shared/calendarDisplay";
import { fetchDispositionCertificate, formatStorageBytes } from "./retentionService";
import type { RetentionDisposition } from "./types";

const MODE_LABELS: Record<string, string> = {
  keep_manifest_purge_files: "Manifest kept",
  purge_all_public: "On-chain hash only",
  keep_full_public: "Full public kept",
};

const TRIGGER_LABELS: Record<string, string> = {
  scheduled: "Scheduled",
  admin_manual: "Admin manual",
  admin_early_override: "Early override",
};

export function DispositionHistoryPanel({
  dispositions,
  onError,
}: {
  dispositions: RetentionDisposition[];
  onError: (message: string) => void;
}) {
  const { toast } = useToast();
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const downloadCertificate = async (item: RetentionDisposition) => {
    if (downloadingId) return;
    setDownloadingId(item.id);
    try {
      const detail = await fetchDispositionCertificate(item.id);
      const blob = new Blob([JSON.stringify(detail, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `eflow-disposition-${item.projectId.slice(0, 8)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      toast("Disposition certificate downloaded.", "success");
    } catch (caught) {
      const message =
        caught instanceof Error ? caught.message : "Could not download disposition certificate.";
      onError(message);
      toast(message, "error");
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <section
      className="eflow-ret-card eflow-ret-span-12"
      aria-label="Purged project disposition ledger"
    >
      <div className="eflow-ret-card__head">
        <div className="flex items-center gap-2">
          <h3 className="eflow-ret-card__title">
            <FileCheck2 size={15} aria-hidden="true" />
            Disposition Ledger
          </h3>
          <span className="eflow-ret-pill">{dispositions.length}</span>
        </div>
      </div>

      {!dispositions.length ? (
        <div className="eflow-ret-empty">No purged projects recorded yet.</div>
      ) : (
        <div
          className="eflow-retention-table-wrap"
          role="region"
          aria-label="Disposition ledger table"
          tabIndex={0}
        >
          <table className="eflow-retention-table">
            <thead>
              <tr>
                <th scope="col">Project</th>
                <th scope="col">Blockchain Proof</th>
                <th scope="col">Storage</th>
                <th scope="col">Executed (PH)</th>
                <th scope="col">Cert</th>
              </tr>
            </thead>
            <tbody>
              {dispositions.map((item) => (
                <tr key={item.id}>
                  <td>
                    <strong className="text-[var(--eflow-text)]">{item.projectTitle}</strong>
                    <span className="eflow-retention-sub">
                      {item.orgName} · {MODE_LABELS[item.publicArchiveMode] ?? item.publicArchiveMode}
                    </span>
                    <span className="eflow-retention-sub">{item.reason}</span>
                  </td>
                  <td className="tabular-nums">
                    {item.txHash ? (
                      <>
                        <code className="text-[11.5px]">
                          {item.txHash.slice(0, 10)}…{item.txHash.slice(-6)}
                        </code>
                        <span className="eflow-retention-sub">
                          {item.blockNumber ? `#${item.blockNumber.toLocaleString()}` : "Confirmed"}
                        </span>
                      </>
                    ) : (
                      <span className="eflow-retention-sub">Unsealed override</span>
                    )}
                  </td>
                  <td className="tabular-nums">
                    <StatusPill
                      label={
                        item.storageFailed > 0
                          ? `${item.storageFailed} failed`
                          : item.storagePending > 0
                            ? `${item.storagePending} pending`
                            : `${item.storageDeleted} cleaned`
                      }
                      tone={
                        item.storageFailed > 0
                          ? "negative"
                          : item.storagePending > 0
                            ? "warning"
                            : "positive"
                      }
                    />
                    <span className="eflow-retention-sub">
                      {formatStorageBytes(item.storageBytesQueued)} · {item.storageObjectsQueued} files
                    </span>
                  </td>
                  <td className="tabular-nums">
                    <span>{item.purgedByName}</span>
                    <span className="eflow-retention-sub">
                      {TRIGGER_LABELS[item.purgeTrigger] ?? item.purgeTrigger} ·{" "}
                      {formatManilaDate(item.purgedAt, "—")}
                    </span>
                  </td>
                  <td>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      pending={downloadingId === item.id}
                      disabled={Boolean(downloadingId)}
                      onClick={() => void downloadCertificate(item)}
                    >
                      <Download size={13} aria-hidden="true" />
                      {downloadingId === item.id ? "…" : "JSON"}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
