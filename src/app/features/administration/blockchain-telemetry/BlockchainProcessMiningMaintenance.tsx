import { BlockchainMaintenance } from "./BlockchainMaintenance";
import { ProcessMiningMaintenanceSection } from "./ProcessMiningMaintenanceSection";

/** Backward-compatible composite export; standalone tabs use BlockchainMaintenance and ProcessMiningMaintenanceSection. */
export function BlockchainProcessMiningMaintenance({
  embedded = false,
}: {
  embedded?: boolean;
}) {
  return (
    <div className="eflow-bt">
      <BlockchainMaintenance embedded={embedded} />
      <ProcessMiningMaintenanceSection />
    </div>
  );
}
