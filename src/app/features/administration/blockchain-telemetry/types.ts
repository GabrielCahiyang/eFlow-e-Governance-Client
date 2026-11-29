export interface AdminSealWalletHealth {
  publisher_address: string | null;
  balance_wei: string | null;
  balance_pol: string | null;
  gas_price_gwei: string | null;
  estimated_gas_units: number;
  estimated_fee_wei: string | null;
  estimated_fee_pol: string | null;
  max_fee_pol: string;
  estimated_seals_remaining: number | null;
  can_seal: boolean;
  insufficient_balance: boolean;
  fee_exceeds_cap: boolean;
  low_balance: boolean;
  block_reason: string | null;
  contract_address: string | null;
  contract_verified: boolean;
  rpc_connected: boolean;
  rpc_host: string | null;
  block_number: number | null;
  checked_at: string;
}

export interface AdminSealSnapshotRow {
  id: string;
  project_id: string;
  project_title: string | null;
  version: number;
  state: string;
  manifest_hash: string | null;
  archive_uri: string | null;
  tx_hash: string | null;
  block_number: number | null;
  publisher: string | null;
  error: string | null;
  attempts: number;
  created_at: string;
  approved_at: string | null;
  confirmed_at: string | null;
}

export interface AdminSealOverview {
  configuration: {
    mode: "simulation" | "live";
    chain_id: number;
    configured: boolean;
    worker_enabled: boolean;
    message: string;
    wallet?: AdminSealWalletHealth;
  };
  counts: {
    confirmed: number;
    pending: number;
    review_ready: number;
    failed: number;
    total: number;
  };
  last_sealed_at: string | null;
  snapshots: AdminSealSnapshotRow[];
}

export interface ProcessMiningMaintenanceConfig {
  enabled: boolean;
  bottleneckMedianHours: number;
  bottleneckP90Hours: number;
  snapshotRetentionDays: number;
}

export interface ProcessMiningMaintenanceSummary {
  snapshot_count: number;
  stale_snapshot_count: number;
  oldest_snapshot_at: string | null;
  newest_snapshot_at: string | null;
  run_count: number;
  retention_days: number;
}

export interface ProcessMiningRunRow {
  id: string;
  org_id: string | null;
  org_name: string | null;
  actor_id: string;
  actor_name: string;
  actor_role: string;
  scope_key: string;
  project_id: string | null;
  project_title: string | null;
  include_completed: boolean;
  from_date: string | null;
  to_date: string | null;
  projects_analyzed: number;
  total_events: number;
  total_tasks: number;
  bottleneck_count: number;
  rework_loops: number;
  conformance_rate: number | null;
  duration_ms: number | null;
  status: "completed" | "failed";
  error_message: string | null;
  created_at: string;
}

export interface ProcessMiningMaintenanceData {
  config: ProcessMiningMaintenanceConfig;
  summary: ProcessMiningMaintenanceSummary;
  runs: ProcessMiningRunRow[];
}
