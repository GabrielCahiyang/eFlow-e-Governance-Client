import { supabase } from "../../../../lib/supabase";
import { edgeRequest } from "../../../shared/edgeRequest";

export interface StorageBucketHealth {
  id: string;
  public: boolean;
  fileSizeLimitBytes: number | null;
  fileCount: number;
  totalBytes: number;
}

export interface CloudBackupRunRecord {
  id: string;
  snapshotId: string;
  triggerSource: "schedule" | "manual";
  status: "completed" | "failed";
  destination: string;
  dbPlainBytes: number;
  dbEncryptedBytes: number;
  dbSha256: string | null;
  tocEntries: number;
  storageTotalObjects: number;
  storageDeltaObjects: number;
  storageTotalBytes: number;
  errorMessage: string | null;
  workflowRunUrl: string | null;
  startedAt: string;
  completedAt: string | null;
  createdAt: string;
}

export interface CloudBackupHealth {
  checkedAt: string;
  database: {
    sizeBytes: number;
    limitBytes: number;
    cronLogBytes: number;
    cronLogRows: number;
    activeUsers: number;
    projects: number;
    tasks: number;
  };
  storage: {
    totalBytes: number;
    limitBytes: number;
    totalFiles: number;
    buckets: StorageBucketHealth[];
  };
  schedule: {
    cronUtc: string;
    labelPht: string;
    destination: string;
    encryption: string;
    retentionSnapshots: number;
  };
  recentRuns: CloudBackupRunRecord[];
}

export interface CloudBackupTriggerStatus {
  configured: boolean;
  repo: string;
  workflow: string;
  ref: string;
  workflowUrl: string;
}

export interface CloudBackupTriggerReceipt {
  dispatched: boolean;
  repo: string;
  workflow: string;
  ref: string;
  include_storage: boolean;
  workflowUrl: string;
}

const DEFAULT_TRIGGER_STATUS: CloudBackupTriggerStatus = {
  configured: false,
  repo: "Rivaly-Kun/eFlow-e-Governance-Project",
  workflow: "weekly-backup.yml",
  ref: "main",
  workflowUrl:
    "https://github.com/Rivaly-Kun/eFlow-e-Governance-Project/actions/workflows/weekly-backup.yml",
};

export async function fetchCloudBackupHealth(): Promise<CloudBackupHealth> {
  const { data, error } = await supabase.rpc("eflow_admin_storage_and_backup_health");
  if (error) {
    throw new Error(error.message || "Could not load backup and storage health.");
  }
  if (!data || typeof data !== "object" || !("database" in data) || !("storage" in data)) {
    throw new Error("Backup and storage telemetry returned an unexpected shape.");
  }
  return data as CloudBackupHealth;
}

export async function fetchCloudBackupTriggerStatus(): Promise<CloudBackupTriggerStatus> {
  try {
    return await edgeRequest<CloudBackupTriggerStatus>("admin/backups/trigger-status", {
      method: "GET",
    });
  } catch {
    return DEFAULT_TRIGGER_STATUS;
  }
}

export async function triggerCloudBackupNow(
  includeStorage = true,
): Promise<CloudBackupTriggerReceipt> {
  return edgeRequest<CloudBackupTriggerReceipt>("admin/backups/trigger", {
    method: "POST",
    body: JSON.stringify({ include_storage: includeStorage }),
  });
}
