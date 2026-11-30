import { AlertTriangle, CheckCircle2, Clock3, ShieldAlert, XCircle } from "lucide-react";
import { MoneyInput } from "../../../components/ui/MoneyInput";
import { INPUT_LIMITS } from "../../../shared/inputLimits";
import { formatSlaCompact } from "../engine/graphValidator";
import type { RouteSimulationResult, WorkflowOfficeOption } from "../types";
import { EligibleApproversPopover } from "./EligibleApproversPopover";

export interface WorkflowRouteSimulatorProps {
  offices: readonly WorkflowOfficeOption[];
  assignableRoles: ReadonlyArray<{ key: string; label: string }>;
  officeId: string;
  onOfficeChange: (officeId: string) => void;
  amountRaw: string;
  onAmountChange: (raw: string) => void;
  requesterRoleKey: string;
  onRequesterRoleChange: (roleKey: string) => void;
  simulation: RouteSimulationResult;
  onFocusNode: (nodeId: string) => void;
}

/**
 * Production-grade Route Simulator panel.
 * Displays compact numbered stages with scalable "N eligible" approver popovers
 * and live Separation-of-Duties (SoD) & total SLA diagnostics.
 */
export function WorkflowRouteSimulator({
  offices,
  assignableRoles,
  officeId,
  onOfficeChange,
  amountRaw,
  onAmountChange,
  requesterRoleKey,
  onRequesterRoleChange,
  simulation,
  onFocusNode,
}: WorkflowRouteSimulatorProps) {
  const slaLabel = formatSlaCompact(simulation.totalSlaHours);
  const approvalStageCount = simulation.steps.filter((s) => s.nodeType === "role_step").length;

  return (
    <section className="eflow-wf-sim-panel" aria-label="Route simulator">
      <div className="eflow-wf-sim-panel__controls">
        <div className="eflow-wf-sim__field">
          <label htmlFor="wf-sim-office">Submitting Office</label>
          <select
            id="wf-sim-office"
            value={officeId}
            onChange={(e) => onOfficeChange(e.target.value)}
          >
            <option value="">All Offices</option>
            {offices.map((office) => (
              <option key={office.id} value={office.id}>
                {office.name}
              </option>
            ))}
          </select>
        </div>

        <div className="eflow-wf-sim__field">
          <label htmlFor="wf-sim-amount">Request Amount (₱)</label>
          <div style={{ width: 156 }}>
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

        <div className="eflow-wf-sim__field">
          <label htmlFor="wf-sim-role">Submitting Role (SoD Check)</label>
          <select
            id="wf-sim-role"
            value={requesterRoleKey}
            onChange={(e) => onRequesterRoleChange(e.target.value)}
          >
            <option value="">Standard Staff (no clash)</option>
            {assignableRoles.map((role) => (
              <option key={role.key} value={role.key}>
                {role.label}
              </option>
            ))}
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
            role. Assign a backup officer or adjust scope.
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
                      : step.nodeType === "role_step" && step.assignees.length === 0
                        ? "eflow-wf-sim-card--warning"
                        : ""
                }`}
              >
                <button
                  type="button"
                  className="eflow-wf-sim-card__main"
                  onClick={() => onFocusNode(step.nodeId)}
                  title={`Focus ${step.label}`}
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

                {step.nodeType === "role_step" && (
                  <EligibleApproversPopover
                    roleLabel={step.roleLabel || step.roleKey || "Approver"}
                    assignees={step.assignees}
                    approvalPolicy={step.approvalPolicy}
                    excludedRequesterCount={step.excludedRequesterCount}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
