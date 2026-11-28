import { useEffect, useId, useState } from 'react';
import { ChevronDown, ChevronUp, Users } from 'lucide-react';
import { BoundedTextarea } from '../../../components/ui/BoundedInput';
import { useMemberWorkloadDetail } from '../hooks/useMemberWorkloadDetail';
import {
  formatCapacityPercent,
  OVERLOAD_OVERRIDE_MAX_CHARS,
  overloadOverrideValidationError,
  projectMemberWorkload,
  toCapacityPercent,
} from '../selectors/workloadProjection';
import type {
  MemberWorkloadSummary,
  OverloadOverrideState,
  ProposedAssignmentRole,
  WorkloadThresholds,
} from '../types';
import { WorkloadCommitmentList } from './WorkloadCommitmentList';
import { WorkloadStatusTag } from './WorkloadStatusTag';
import '../workload.css';

function formatProjectSub(active: number, planning: number, member: number): string {
  const parts: string[] = [];
  if (active > 0) parts.push(`${active} active`);
  if (planning > 0) parts.push(`${planning} planning`);
  if (member > 0) parts.push(`${member} member`);
  return parts.join(', ');
}

function formatTaskSub(lead: number, member: number): string {
  const parts: string[] = [];
  if (lead > 0) parts.push(`${lead} lead`);
  if (member > 0) parts.push(`${member} member`);
  return parts.join(', ');
}

export function OverloadMitigationPanel({
  userId,
  orgId,
  summary,
  thresholds,
  proposedRole,
  alreadyAssignedInRole = false,
  excludedAlternativeIds = [],
  override,
  onOverrideChange,
  onSwitchMember,
  showValidation = false,
}: {
  userId?: string | null;
  orgId?: string | null;
  summary?: MemberWorkloadSummary;
  thresholds: WorkloadThresholds;
  proposedRole: ProposedAssignmentRole;
  alreadyAssignedInRole?: boolean;
  excludedAlternativeIds?: readonly string[];
  override: OverloadOverrideState;
  onOverrideChange: (next: OverloadOverrideState) => void;
  onSwitchMember?: (userId: string) => void;
  showValidation?: boolean;
}) {
  const projection = projectMemberWorkload(summary, proposedRole, thresholds, {
    alreadyAssignedInRole,
  });

  const isOverloaded = projection?.projectedTier === 'overloaded';
  const isHeavy = projection?.projectedTier === 'heavy';
  const shouldDisplay = Boolean(userId && summary && projection && (isOverloaded || isHeavy));

  const [expanded, setExpanded] = useState(Boolean(isOverloaded));
  const detail = useMemberWorkloadDetail(userId, orgId, shouldDisplay && expanded);
  const reasonId = useId();
  const checkId = useId();

  useEffect(() => {
    setExpanded(Boolean(isOverloaded));
  }, [userId, isOverloaded]);

  if (!shouldDisplay || !summary || !projection) return null;

  const excludedSet = new Set(excludedAlternativeIds);
  const alternatives = (detail.data?.alternatives ?? []).filter(
    (alt) => alt.userId !== userId && !excludedSet.has(alt.userId),
  );
  const overrideError = showValidation
    ? overloadOverrideValidationError(projection, override)
    : '';

  const currentPct = toCapacityPercent(projection.currentPoints, thresholds.overloadPoints);
  const projectedPct = projection.projectedUtilizationPercent;
  const addedPct = Math.max(0, projectedPct - currentPct);

  const totalProjects =
    summary.activeProjectsLed + summary.planningProjectsLed + (summary.projectMemberships ?? 0);
  const totalTasks = summary.taskLeads + summary.taskContributions;
  const totalSubtasks = summary.subtaskLeads + summary.subtaskContributions;

  const projectSub = formatProjectSub(
    summary.activeProjectsLed,
    summary.planningProjectsLed,
    summary.projectMemberships ?? 0,
  );
  const taskSub = formatTaskSub(summary.taskLeads, summary.taskContributions);
  const deadlineLabel =
    summary.overdueCount > 0
      ? `${summary.overdueCount} overdue`
      : summary.dueSoonCount > 0
        ? `${summary.dueSoonCount} due soon`
        : 'On track';
  const deadlineSub =
    summary.overdueCount > 0 && summary.dueSoonCount > 0
      ? `${summary.dueSoonCount} due soon`
      : '';

  return (
    <section
      className={`wl-panel wl-panel--${isOverloaded ? 'overloaded' : 'heavy'}`}
      role={isOverloaded ? 'alert' : 'status'}
      aria-label={`Workload notice for ${summary.fullName}`}
    >
      <div className="wl-panel__head">
        <div className="wl-panel__identity">
          <div className="wl-panel__headline">
            <h4 className="wl-panel__title">{summary.fullName}</h4>
            <WorkloadStatusTag tier={projection.projectedTier} compact />
          </div>
          <p className="wl-panel__subtitle">
            {addedPct > 0 ? (
              <>
                <strong>{formatCapacityPercent(currentPct)}</strong> →{' '}
                <strong>{formatCapacityPercent(projectedPct)}</strong> capacity{' '}
                <span className="wl-panel__delta">(+{formatCapacityPercent(addedPct)} as {projection.roleLabel})</span>
              </>
            ) : (
              <>
                <strong>{formatCapacityPercent(currentPct)}</strong> capacity across active work
              </>
            )}
          </p>
        </div>
        <button
          type="button"
          className="wl-panel__toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? 'Hide details' : 'Details'}
          {expanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
        </button>
      </div>

      <div className="wl-meter" aria-label={`Capacity ${formatCapacityPercent(projectedPct)}`}>
        <div className="wl-meter__track" aria-hidden="true">
          <div
            className={`wl-meter__fill wl-meter__fill--${projection.projectedTier}`}
            style={{ width: `${Math.min(100, currentPct)}%` }}
          />
          {addedPct > 0 && currentPct < 100 && (
            <div
              className={`wl-meter__fill wl-meter__fill--projected wl-meter__fill--${projection.projectedTier}`}
              style={{
                left: `${Math.min(100, currentPct)}%`,
                width: `${Math.min(100 - Math.min(100, currentPct), addedPct)}%`,
              }}
            />
          )}
        </div>
      </div>

      <div className="wl-stat-strip">
        <div className="wl-stat-cell">
          <span className="wl-stat-cell__label">Projects</span>
          <strong className="wl-stat-cell__value">{totalProjects}</strong>
          {projectSub && <span className="wl-stat-cell__sub">{projectSub}</span>}
        </div>
        <div className="wl-stat-cell">
          <span className="wl-stat-cell__label">Tasks</span>
          <strong className="wl-stat-cell__value">{totalTasks}</strong>
          {taskSub && <span className="wl-stat-cell__sub">{taskSub}</span>}
        </div>
        <div className="wl-stat-cell">
          <span className="wl-stat-cell__label">Subtasks</span>
          <strong className="wl-stat-cell__value">{totalSubtasks}</strong>
          {summary.pendingReviews > 0 && (
            <span className="wl-stat-cell__sub">
              {summary.pendingReviews} {summary.pendingReviews === 1 ? 'review' : 'reviews'}
            </span>
          )}
        </div>
        <div className={`wl-stat-cell${summary.overdueCount > 0 ? ' wl-stat-cell--danger' : ''}`}>
          <span className="wl-stat-cell__label">Deadlines</span>
          <strong className="wl-stat-cell__value">{deadlineLabel}</strong>
          {deadlineSub && <span className="wl-stat-cell__sub">{deadlineSub}</span>}
        </div>
      </div>

      {projection.reasons.length > 0 && (
        <ul className="wl-reasons" aria-label="Overload reasons">
          {projection.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}

      {expanded && (
        <WorkloadCommitmentList
          items={detail.data?.items ?? []}
          hiddenCounts={detail.data?.hiddenCounts}
          overloadPoints={thresholds.overloadPoints}
          loading={detail.loading}
          error={detail.error}
        />
      )}

      {onSwitchMember && expanded && alternatives.length > 0 && (
        <div className="wl-alternatives">
          <h5 className="wl-alternatives__title flex items-center gap-1.5">
            <Users size={13} aria-hidden="true" />
            Available teammates
          </h5>
          <div className="wl-alternatives__grid">
            {alternatives.map((alt) => {
              const altProjects = alt.activeProjectsLed + alt.planningProjectsLed + (alt.projectMemberships ?? 0);
              const altTasks = alt.taskLeads + alt.taskContributions;
              return (
                <div key={alt.userId} className="wl-alt-card">
                  <div className="wl-alt-card__info">
                    <div className="wl-alt-card__top">
                      <strong title={alt.fullName}>{alt.fullName}</strong>
                      <WorkloadStatusTag
                        tier={alt.tier}
                        utilizationPercent={alt.utilizationPercent}
                        compact
                        showPercent
                      />
                    </div>
                    <small>
                      {altProjects} {altProjects === 1 ? 'project' : 'projects'} · {altTasks}{' '}
                      {altTasks === 1 ? 'task' : 'tasks'}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="wl-alt-card__btn"
                    onClick={() => onSwitchMember(alt.userId)}
                  >
                    Assign
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {projection.requiresOverride && (
        <div className="wl-override">
          <label htmlFor={checkId} className="wl-override__check">
            <input
              id={checkId}
              type="checkbox"
              checked={override.acknowledged}
              onChange={(event) =>
                onOverrideChange({ ...override, acknowledged: event.target.checked })
              }
            />
            <span>
              I reviewed {summary.fullName}’s workload and still need to assign them as {projection.roleLabel}.
            </span>
          </label>
          <div>
            <label htmlFor={reasonId} className="wl-override__label">
              Reason for override *
            </label>
            <BoundedTextarea
              id={reasonId}
              rows={2}
              maxLength={OVERLOAD_OVERRIDE_MAX_CHARS}
              value={override.reason}
              error={overrideError || undefined}
              placeholder="Briefly explain why this assignment is necessary (min. 10 characters)…"
              onChange={(event) =>
                onOverrideChange({ ...override, reason: event.target.value })
              }
            />
          </div>
        </div>
      )}
    </section>
  );
}
