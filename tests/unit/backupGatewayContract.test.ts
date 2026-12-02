import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { IMPORTANT_DATA_PRESETS } from "../../src/app/features/administration/selectors/backupSelectors";

const client = readFileSync(new URL("../../src/app/features/administration/services/backupService.ts", import.meta.url), "utf8");
const router = readFileSync(new URL("../../server/routers/backups.py", import.meta.url), "utf8");
const main = readFileSync(new URL("../../server/main.py", import.meta.url), "utf8");
const backupSecurity = readFileSync(new URL("../../server/services/backup_security.py", import.meta.url), "utf8");
const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };

const REQUIRED_LIVE_TABLES = [
  "workflow_blueprints",
  "workflow_versions",
  "workflow_nodes",
  "workflow_edges",
  "workflow_instances",
  "workflow_active_tokens",
  "workflow_action_logs",
  "role_hierarchy",
  "workload_threshold_settings",
  "process_mining_snapshots",
  "process_mining_runs",
  "ai_provider_usage",
] as const;

describe("Backup & Export gateway contract", () => {
  it("keeps the frontend and FastAPI route prefixes aligned", () => {
    expect(client).toContain('controlPanelFetch("admin/backups"');
    expect(router).toContain('prefix="/controlpanelEflow/api/admin/backups"');
    expect(main).toContain("app.include_router(backups_router)");
  });

  it("reloads Python gateway routes during npm development", () => {
    expect(packageJson.scripts["dev:gateway"]).toContain("--reload");
    expect(packageJson.scripts["restart:gateway"]).toContain("server/start.py --reload");
  });

  it("includes all workflow, hierarchy, workload, process mining, and AI tables in backup presets and Python allowlists", () => {
    const presetIds = IMPORTANT_DATA_PRESETS.map((preset) => preset.id);
    for (const legacyId of [
      "projects_work",
      "finance_budget",
      "people_offices",
      "proposals_governance",
      "audit_comms",
    ]) {
      expect(presetIds).toContain(legacyId);
    }

    const presetTables = new Set(IMPORTANT_DATA_PRESETS.flatMap((preset) => preset.tables));
    const importantBlock = backupSecurity.slice(
      backupSecurity.indexOf("IMPORTANT_EFLOW_TABLES"),
      backupSecurity.indexOf("_EXPLICIT_TABLE_DOMAINS"),
    );
    const domainBlock = backupSecurity.slice(
      backupSecurity.indexOf("_EXPLICIT_TABLE_DOMAINS"),
      backupSecurity.indexOf("def resolve_table_domain"),
    );

    for (const table of REQUIRED_LIVE_TABLES) {
      expect(presetTables.has(table), `Missing ${table} in IMPORTANT_DATA_PRESETS`).toBe(true);
      expect(importantBlock, `Missing ${table} in IMPORTANT_EFLOW_TABLES`).toContain(`"${table}"`);
      expect(domainBlock, `Missing ${table} in _EXPLICIT_TABLE_DOMAINS`).toContain(`"${table}":`);
    }
  });
});
