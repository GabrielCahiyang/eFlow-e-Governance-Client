import { useEffect, useState } from "react";
import { useAuth } from "../../../contexts/AuthContext";
import { isAdminRole } from "../../../shared/roles";
import { requestNavigation } from "../../../shared/navigationGuard";
import { WorkspaceHeader, WorkspaceTabs, type WorkspaceTab } from "../../../components/ui/workspace";
import { WorkflowFlowBuilder } from "../../workflows";
import { BlockchainMaintenance } from "../blockchain-telemetry";
import { ArchiveRetentionMaintenance } from "../retention/ArchiveRetentionMaintenance";
import { ApplicationSettings } from "./ApplicationSettings";
import { AiEngineMaintenance } from "./AiEngineMaintenance";
import { SkillTagMaintenance } from "./SkillTagMaintenance";
import { StatusMaintenance } from "./StatusMaintenance";
import { WorkloadMaintenance } from "./WorkloadMaintenance";

export type SystemIntegrationsTab =
  | "general"
  | "ai-engine"
  | "statuses"
  | "skills"
  | "workload"
  | "approval-flows"
  | "retention"
  | "blockchain";

function isAdminOnlySystemTab(tab: SystemIntegrationsTab): boolean {
  return (
    tab === "ai-engine" ||
    tab === "statuses" ||
    tab === "skills" ||
    tab === "workload" ||
    tab === "approval-flows" ||
    tab === "retention" ||
    tab === "blockchain"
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
            id: "ai-engine",
            label: "AI Engine",
            content: <AiEngineMaintenance embedded />,
          },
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
            label: "Workload & Process Mining",
            content: <WorkloadMaintenance embedded />,
          },
          {
            id: "approval-flows",
            label: "Approval Flows",
            content: <WorkflowFlowBuilder />,
          },
          {
            id: "retention",
            label: "Archive & Retention",
            content: <ArchiveRetentionMaintenance embedded />,
          },
          {
            id: "blockchain",
            label: "Blockchain",
            content: <BlockchainMaintenance embedded />,
          },
        ]
      : []),
  ];

  return (
    <div className="min-h-full space-y-6">
      <WorkspaceHeader
        title="System & Maintenance"
        description="Manage workspace defaults, AI engine provider, work statuses, skill tags, workload & process mining, approval flows, archive retention, and blockchain sealing."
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
