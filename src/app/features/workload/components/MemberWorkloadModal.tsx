import { Users } from 'lucide-react';
import { Modal } from '../../../components/ui/Modal';
import { Button } from '../../../components/ui/button';
import { useMemberWorkloadDetail } from '../hooks/useMemberWorkloadDetail';
import { formatCapacityPercent, formatWorkloadReason } from '../selectors/workloadProjection';
import { WorkloadCommitmentList } from './WorkloadCommitmentList';
import { WorkloadStatusTag } from './WorkloadStatusTag';
import '../workload.css';

function formatSubParts(entries: Array<[number, string]>): string {
  return entries
    .filter(([count]) => count > 0)
    .map(([count, label]) => `${count} ${label}`)
    .join(', ');
}

export function MemberWorkloadModal({
  userId,
  userName,
  orgId,
  open,
  onClose,
  onSelectAlternative,
}: {
  userId: string;
  userName?: string;
  orgId?: string | null;
  open: boolean;
  onClose: () => void;
  onSelectAlternative?: (alternativeUserId: string) => void;
}) {
  const detail = useMemberWorkloadDetail(userId, orgId, open);
  const summary = detail.data?.summary;
  const thresholds = detail.data?.thresholds;
  const member = detail.data?.member;
  const displayName = member?.fullName || userName || 'Team member';
  const tier = summary?.tier ?? 'balanced';
  const pct = summary?.utilizationPercent ?? 0;

  const totalProjects = summary
    ? summary.activeProjectsLed + summary.planningProjectsLed + (summary.projectMemberships ?? 0)
    : 0;
  const totalTasks = summary ? summary.taskLeads + summary.taskContributions : 0;
  const totalSubtasks = summary ? summary.subtaskLeads + summary.subtaskContributions : 0;

  const projectSub = summary
    ? formatSubParts([
        [summary.activeProjectsLed, 'active lead'],
        [summary.planningProjectsLed, 'planning'],
        [summary.projectMemberships ?? 0, 'member'],
      ])
    : '';
  const taskSub = summary
    ? formatSubParts([
        [summary.taskLeads, 'lead'],
        [summary.taskContributions, 'member'],
      ])
    : '';
  const deadlineValue = !summary
    ? '—'
    : summary.overdueCount > 0
      ? `${summary.overdueCount} overdue`
      : summary.dueSoonCount > 0
        ? `${summary.dueSoonCount} due soon`
        : 'On track';
  const deadlineSub =
    summary && summary.overdueCount > 0 && summary.dueSoonCount > 0
      ? `${summary.dueSoonCount} due soon`
      : '';

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      title={`${displayName} — Workload`}
      description={
        member?.orgName
          ? `${member.orgName}${member.isOfficeHead ? ' · Office Head' : ''}`
          : undefined
      }
      width="max-w-2xl"
      footer={
        <div className="flex w-full justify-end">
          <Button type="button" variant="outline" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {summary && (
          <div className="wl-modal-summary">
            <div className="wl-modal-summary__top">
              <WorkloadStatusTag tier={tier} utilizationPercent={pct} compact />
              <span className="wl-modal-summary__pct">
                <strong>{formatCapacityPercent(pct)}</strong> capacity
              </span>
            </div>

            <div className="wl-meter__track" aria-hidden="true">
              <div
                className={`wl-meter__fill wl-meter__fill--${summary.tier}`}
                style={{ width: `${Math.min(100, pct)}%` }}
              />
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
                <strong className="wl-stat-cell__value">{deadlineValue}</strong>
                {deadlineSub && <span className="wl-stat-cell__sub">{deadlineSub}</span>}
              </div>
            </div>
          </div>
        )}

        {summary?.reasons && summary.reasons.length > 0 && (
          <ul className="wl-reasons" aria-label="Overload reasons">
            {summary.reasons.map((reason) => (
              <li key={reason}>{formatWorkloadReason(reason, pct)}</li>
            ))}
          </ul>
        )}

        <WorkloadCommitmentList
          items={detail.data?.items ?? []}
          hiddenCounts={detail.data?.hiddenCounts}
          overloadPoints={thresholds?.overloadPoints}
          loading={detail.loading}
          error={detail.error}
        />

        {detail.data?.alternatives && detail.data.alternatives.length > 0 && (
          <div className="wl-alternatives">
            <h4 className="wl-alternatives__title flex items-center gap-1.5">
              <Users size={13} aria-hidden="true" />
              Available teammates
            </h4>
            <div className="wl-alternatives__grid">
              {detail.data.alternatives.map((alt) => {
                const altProjects =
                  alt.activeProjectsLed + alt.planningProjectsLed + (alt.projectMemberships ?? 0);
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
                    {onSelectAlternative && (
                      <button
                        type="button"
                        className="wl-alt-card__btn"
                        onClick={() => {
                          onSelectAlternative(alt.userId);
                          onClose();
                        }}
                      >
                        Select
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
