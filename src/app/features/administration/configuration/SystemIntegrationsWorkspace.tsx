import { useEffect, useState } from "react";
import { useAuth } from "../../../contexts/AuthContext";
import { isAdminRole } from "../../../shared/roles";
import { requestNavigation } from "../../../shared/navigationGuard";
import { WorkspaceHeader, WorkspaceTabs, type WorkspaceTab } from "../../../components/ui/workspace";
import { ApplicationSettings } from "./ApplicationSettings";
import { SkillTagMaintenance } from "./SkillTagMaintenance";
import { StatusMaintenance } from "./StatusMaintenance";
import { WorkloadMaintenance } from "./WorkloadMaintenance";
import { ArchiveRetentionMaintenance } from "../retention/ArchiveRetentionMaintenance";
import { BlockchainProcessMiningMaintenance } from "../blockchain-telemetry";

export type SystemIntegrationsTab =
  | "general"
  | "statuses"
  | "skills"
  | "workload"
  | "retention"
  | "blockchain_telemetry";

function isAdminOnlySystemTab(tab: SystemIntegrationsTab): boolean {
  return (
    tab === "statuses" ||
    tab === "skills" ||
    tab === "workload" ||
    tab === "retention" ||
    tab === "blockchain_telemetry"
  );
}

export function SystemIntegrationsWorkspace({
  initialTab = "general",
}: {
  initialTab?: SystemIntegrationsTab;
}) {
  const { userProfile } = useAuth();
  const isAdmin = isAdminRole(userProfile?.role);
  const [tab, setTab] = useState<SystemIntegrationsTab>(initialTab);

  useEffect(() => {
    if (isAdminOnlySystemTab(initialTab) && !isAdmin) setTab("general");
    else setTab(initialTab);
  }, [initialTab, isAdmin]);

  const activeTab: SystemIntegrationsTab =
    isAdminOnlySystemTab(tab) && !isAdmin ? "general" : tab;

  const tabs: WorkspaceTab[] = [
    {
      id: "general",
      label: "General",
      content: <ApplicationSettings embedded />,
    },
    ...(isAdmin
      ? [
          {
            id: "statuses",
            label: "Work Statuses",
            content: <StatusMaintenance embedded />,
          },
          {
            id: "skills",
            label: "Skill Tags",
            content: <SkillTagMaintenance embedded />,
          },
          {
            id: "workload",
            label: "Workload & Overload",
            content: <WorkloadMaintenance embedded />,
          },
          {
            id: "retention",
            label: "Archive & Retention",
            content: <ArchiveRetentionMaintenance embedded />,
          },
          {
            id: "blockchain_telemetry",
            label: "Blockchain & Process Mining",
            content: <BlockchainProcessMiningMaintenance embedded />,
          },
        ]
      : []),
  ];

  return (
    <div className="min-h-full space-y-6">
      <WorkspaceHeader
        title="System & Maintenance"
        description="Configure branding, invitation defaults, deadline rules, maintenance notices, work statuses, skill tags, workload overload thresholds, archive retention, and blockchain & process mining maintenance."
      />
      <WorkspaceTabs
        label="System & Maintenance sections"
        value={activeTab}
        onValueChange={(next) =>
          void requestNavigation(() => setTab(next as SystemIntegrationsTab))
        }
        tabs={tabs}
      />
    </div>
  );
}
