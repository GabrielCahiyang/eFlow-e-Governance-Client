import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  ShieldAlert,
  Sparkles,
  XCircle,
} from "lucide-react";
import { MoneyInput } from "../../../components/ui/MoneyInput";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import { formatSlaCompact } from "../engine/graphValidator";
import {
  WORKFLOW_PROJECT_SUBROLES,
  type RouteSimulationResult,
  type WorkflowProjectSubRoleKey,
} from "../types";
import { EligibleApproversPopover } from "./EligibleApproversPopover";

export interface WorkflowRouteSimulatorProps {
  assignableRoles: ReadonlyArray<{ key: string; label: string }>;
  allowAmountCheck?: boolean;
  allowedSubRoles?: readonly WorkflowProjectSubRoleKey[];
  amountRaw: string;
  onAmountChange: (raw: string) => void;
  requesterRoleKey: string;
  onRequesterRoleChange: (roleKey: string) => void;
  simulation: RouteSimulationResult;
  onFocusNode: (nodeId: string) => void;
}

/**
 * LEDIPO-native Route Simulator panel.
 * Only renders Request Amount (₱) on financial flows and filters SoD sub-roles per flow capability.
 */
export function WorkflowRouteSimulator({
  assignableRoles,
  allowAmountCheck = true,
  allowedSubRoles,
  amountRaw,
  onAmountChange,
  requesterRoleKey,
  onRequesterRoleChange,
  simulation,
  onFocusNode,
}: WorkflowRouteSimulatorProps) {
  const slaLabel = formatSlaCompact(simulation.totalSlaHours);
  const approvalStageCount = simulation.steps.filter((s) => s.nodeType === "role_step").length;
  const subRoleOptions = WORKFLOW_PROJECT_SUBROLES.filter(
    (sr) =>
      sr.key !== "nearest_lead" &&
      (!allowedSubRoles || allowedSubRoles.includes(sr.key)),
  );

  return (
    <section className="eflow-wf-sim-panel" aria-label="Route simulator">
      <div className="eflow-wf-sim-panel__controls">
        {allowAmountCheck && (
          <div className="eflow-wf-sim__field">
            <label htmlFor="wf-sim-amount">Request Amount (₱)</label>
            <div style={{ width: 164 }}>
              <MoneyInput
                id="wf-sim-amount"
                value={amountRaw}
                onValueChange={onAmountChange}
                min={0}
                max={INPUT_LIMITS.MONEY_MAX_LINE}
                placeholder="50,000.00"
              />
            </div>
          </div>
        )}

        <div className="eflow-wf-sim__field">
          <label htmlFor="wf-sim-role">Submitted By (SoD Check)</label>
          <select
            id="wf-sim-role"
            value={requesterRoleKey}
            onChange={(e) => onRequesterRoleChange(e.target.value)}
          >
            <option value="">Standard LEDIPO Staff (no clash)</option>
            {subRoleOptions.length > 0 && (
              <optgroup label="Project & Work Sub-Roles">
                {subRoleOptions.map((sr) => (
                  <option key={sr.key} value={sr.key}>
                    {sr.label}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="LEDIPO Office Roles">
              {assignableRoles.map((role) => (
                <option key={role.key} value={role.key}>
                  {role.label}
                </option>
              ))}
            </optgroup>
          </select>
        </div>

        <div className="eflow-wf-sim-panel__summary">
          <span
            className={`eflow-wf-pill ${
              simulation.outcome === "approved"
                ? "eflow-wf-pill--positive"
                : simulation.outcome === "rejected"
                  ? "eflow-wf-pill--negative"
                  : "eflow-wf-pill--warning"
            }`}
          >
            {simulation.outcome === "approved" ? (
              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
            ) : simulation.outcome === "rejected" ? (
              <XCircle className="h-3 w-3" aria-hidden="true" />
            ) : (
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            )}
            {simulation.outcome === "approved"
              ? "Approved"
              : simulation.outcome === "rejected"
                ? "Rejected"
                : "Incomplete"}
          </span>

          <span className="eflow-wf-pill eflow-wf-pill--neutral tabular-nums">
            {approvalStageCount} {approvalStageCount === 1 ? "stage" : "stages"}
          </span>

          {slaLabel && (
            <span className="eflow-wf-pill eflow-wf-pill--info tabular-nums" title="Combined Target SLA">
              <Clock3 className="h-3 w-3" aria-hidden="true" />
              {slaLabel} SLA
            </span>
          )}
        </div>
      </div>

      {simulation.sodBlockedNodeIds.length > 0 && (
        <div className="eflow-wf-alert eflow-wf-alert--error" role="alert">
          <span className="inline-flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
            Separation of Duties leaves 0 eligible approvers on{" "}
            {simulation.sodBlockedNodeIds.length}{" "}
            {simulation.sodBlockedNodeIds.length === 1 ? "stage" : "stages"} when submitted by this
            role. Set Self-Submission Escalation to Auto or Manual on that stage, or assign a backup officer.
          </span>
        </div>
      )}

      <div className="eflow-wf-sim-stepper" role="list" aria-label="Simulated approval path">
        {simulation.steps.map((step, idx) => {
          const isSodBlocked = simulation.sodBlockedNodeIds.includes(step.nodeId);
          return (
            <div key={step.nodeId} className="eflow-wf-sim-step" role="listitem">
              {idx > 0 && (
                <span className="eflow-wf-sim-arrow" aria-hidden="true">
                  →
                </span>
              )}
              <div
                className={`eflow-wf-sim-card ${
                  isSodBlocked
                    ? "eflow-wf-sim-card--error"
                    : step.nodeType === "terminal_approved"
                      ? "eflow-wf-sim-card--positive"
                      : step.nodeType === "role_step" &&
                          !step.isDynamicSubRole &&
                          step.assignees.length === 0
                        ? "eflow-wf-sim-card--warning"
                        : ""
                }`}
              >
                <button
                  type="button"
                  className="eflow-wf-sim-card__main"
                  onClick={() => onFocusNode(step.nodeId)}
                  title={step.note || `Focus ${step.label}`}
                >
                  <span className="eflow-wf-sim-num">{idx + 1}</span>
                  <span className="eflow-wf-sim-card__label">{step.label}</span>
                  {step.nodeType === "condition_gateway" && step.matchedBranchLabel && (
                    <span className="eflow-wf-pill eflow-wf-pill--warning">
                      {step.matchedBranchLabel}
                    </span>
                  )}
                  {step.nodeType === "role_step" && step.roleLabel && (
                    <span className="eflow-wf-pill eflow-wf-pill--info">{step.roleLabel}</span>
                  )}
                </button>

                {step.nodeType === "role_step" &&
                  (step.isDynamicSubRole ? (
                    <span
                      className={`eflow-wf-pill ${
                        isSodBlocked ? "eflow-wf-pill--negative" : "eflow-wf-pill--neutral"
                      }`}
                      title={step.note}
                    >
                      {isSodBlocked ? (
                        <>
                          <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                          SoD clash
                        </>
                      ) : (
                        <>
                          <Sparkles className="h-3 w-3" aria-hidden="true" />
                          {step.escalatedToLabel || step.dynamicBadge || "Dynamic"}
                        </>
                      )}
                    </span>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {step.escalatedToLabel && (
                        <span
                          className="eflow-wf-pill eflow-wf-pill--positive"
                          title={step.note}
                        >
                          ↗ {step.escalatedToLabel}
                        </span>
                      )}
                      <EligibleApproversPopover
                        roleLabel={step.roleLabel || step.roleKey || "Approver"}
                        assignees={step.assignees}
                        approvalPolicy={step.approvalPolicy}
                        excludedRequesterCount={step.escalatedToLabel ? 0 : step.excludedRequesterCount}
                      />
                    </div>
                  ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
