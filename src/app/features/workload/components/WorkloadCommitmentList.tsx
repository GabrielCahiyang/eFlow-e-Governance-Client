import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { formatManilaDate } from '../../../shared/calendarDisplay';
import { INPUT_LIMITS } from '../../../shared/inputLimits';
import {
  DEFAULT_WORKLOAD_THRESHOLDS,
  type MemberWorkloadHiddenCounts,
  type WorkloadCommitmentItem,
  type WorkloadItemKind,
} from '../types';
import { formatCapacityPercent, toCapacityPercent } from '../selectors/workloadProjection';
import '../workload.css';

type FilterTab = 'all' | 'projects' | 'task_leads' | 'contributors' | 'subtasks' | 'reviews';

const ROLE_LABELS: Record<WorkloadItemKind, string> = {
  project_lead: 'Project Lead',
  project_member: 'Project Member',
  task_lead: 'Task Lead',
  task_contributor: 'Task Member',
  subtask_lead: 'Subtask Lead',
  subtask_contributor: 'Subtask Member',
  pending_review: 'Review',
};

const STATUS_LABELS: Record<string, string> = {
  active: 'Active',
  planning: 'Planning',
  on_hold: 'On hold',
  pending_assignment: 'Unassigned',
  todo: 'To do',
  in_progress: 'In progress',
  changes_requested: 'Changes requested',
  for_review: 'In review',
  completion_review: 'Completion review',
};

function formatStatus(status: string): string {
  return STATUS_LABELS[status] || status.replace(/_/g, ' ');
}

function cleanModifierTags(item: WorkloadCommitmentItem): string[] {
  const tags: string[] = [];
  const prio = (item.priority || '').toLowerCase();
  if (prio === 'urgent' || prio === 'critical') tags.push('Urgent');
  else if (prio === 'high') tags.push('High priority');
  if (item.kind === 'project_member' && item.scoringNote?.toLowerCase().includes('editing access')) {
    tags.push('Can edit');
  }
  return tags;
}

function matchesTab(item: WorkloadCommitmentItem, tab: FilterTab): boolean {
  if (tab === 'all') return true;
  if (tab === 'projects') return item.kind === 'project_lead' || item.kind === 'project_member';
  if (tab === 'task_leads') return item.kind === 'task_lead';
  if (tab === 'contributors') return item.kind === 'task_contributor';
  if (tab === 'subtasks') return item.kind === 'subtask_lead' || item.kind === 'subtask_contributor';
  if (tab === 'reviews') return item.kind === 'pending_review';
  return true;
}

export function WorkloadCommitmentList({
  items,
  hiddenCounts,
  overloadPoints = DEFAULT_WORKLOAD_THRESHOLDS.overloadPoints,
  loading = false,
  error = '',
}: {
  items: WorkloadCommitmentItem[];
  hiddenCounts?: MemberWorkloadHiddenCounts;
  overloadPoints?: number;
  loading?: boolean;
  error?: string;
}) {
  const [tab, setTab] = useState<FilterTab>('all');
  const [query, setQuery] = useState('');

  const counts = useMemo(
    () => ({
      all: items.length,
      projects: items.filter((item) => item.kind === 'project_lead' || item.kind === 'project_member').length,
      task_leads: items.filter((item) => item.kind === 'task_lead').length,
      contributors: items.filter((item) => item.kind === 'task_contributor').length,
      subtasks: items.filter(
        (item) => item.kind === 'subtask_lead' || item.kind === 'subtask_contributor',
      ).length,
      reviews: items.filter((item) => item.kind === 'pending_review').length,
    }),
    [items],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (!matchesTab(item, tab)) return false;
      if (!q) return true;
      return `${item.title} ${item.projectTitle} ${ROLE_LABELS[item.kind]} ${item.status}`
        .toLowerCase()
        .includes(q);
    });
  }, [items, tab, query]);

  const hiddenTotal =
    (hiddenCounts?.projects || 0) +
    (hiddenCounts?.tasks || 0) +
    (hiddenCounts?.subtasks || 0) +
    (hiddenCounts?.reviews || 0);

  const tabs: { id: FilterTab; label: string; count: number }[] = [
    { id: 'all', label: 'All', count: counts.all },
    { id: 'projects', label: 'Projects', count: counts.projects },
    { id: 'task_leads', label: 'Task Leads', count: counts.task_leads },
    { id: 'contributors', label: 'Task Members', count: counts.contributors },
    { id: 'subtasks', label: 'Subtasks', count: counts.subtasks },
    { id: 'reviews', label: 'Reviews', count: counts.reviews },
  ];

  return (
    <div className="wl-breakdown" aria-label="Current active commitments">
      <div className="wl-breakdown__controls">
        <div className="wl-tabs" role="tablist" aria-label="Filter commitments by role">
          {tabs
            .filter((t) => t.id === 'all' || t.count > 0)
            .map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className="wl-tab"
                onClick={() => setTab(t.id)}
              >
                {t.label} ({t.count})
              </button>
            ))}
        </div>
        {items.length > 0 && (
          <div className="wl-search">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              maxLength={INPUT_LIMITS.SEARCH}
              aria-label="Filter commitments"
              placeholder="Search work…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        )}
      </div>

      {loading && items.length === 0 ? (
        <p role="status" className="wl-item__meta">
          Loading active work…
        </p>
      ) : error ? (
        <p role="alert" className="wl-override__error">
          {error}
        </p>
      ) : filtered.length === 0 ? (
        <p className="wl-item__meta">
          {items.length === 0
            ? 'No active projects, tasks, or subtasks.'
            : 'No work items match this filter.'}
        </p>
      ) : (
        <ul className="wl-item-list">
          {filtered.map((item) => {
            const pct = toCapacityPercent(item.points, overloadPoints);
            const modifiers = cleanModifierTags(item);
            const metaParts = [
              item.kind === 'project_lead' || item.kind === 'project_member'
                ? formatStatus(item.status)
                : `${item.projectTitle} · ${formatStatus(item.status)}`,
              ...modifiers,
            ];
            return (
              <li
                key={`${item.kind}-${item.id}`}
                className={`wl-item${item.isOverdue ? ' wl-item--overdue' : ''}`}
              >
                <div className="wl-item__main">
                  <div className="wl-item__title-row">
                    <span className="wl-role-chip">{ROLE_LABELS[item.kind]}</span>
                    <span className="wl-item__title">{item.title}</span>
                    {item.isOverdue && (
                      <span className="wl-tag wl-tag--overloaded">Overdue</span>
                    )}
                    {!item.isOverdue && item.isDueSoon && (
                      <span className="wl-tag wl-tag--heavy">Due soon</span>
                    )}
                  </div>
                  <span className="wl-item__meta">{metaParts.join(' · ')}</span>
                </div>
                <div className="wl-item__right">
                  <strong>+{formatCapacityPercent(pct)}</strong>
                  <span className="wl-item__meta">
                    {item.dueDate ? `Due ${formatManilaDate(item.dueDate)}` : 'No due date'}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {hiddenTotal > 0 && (
        <p className="wl-hidden-note" role="note">
          Includes{' '}
          {[
            hiddenCounts?.projects ? `${hiddenCounts.projects} other-office project(s)` : '',
            hiddenCounts?.tasks ? `${hiddenCounts.tasks} other-office task(s)` : '',
            hiddenCounts?.subtasks ? `${hiddenCounts.subtasks} subtask(s)` : '',
            hiddenCounts?.reviews ? `${hiddenCounts.reviews} review(s)` : '',
          ]
            .filter(Boolean)
            .join(', ')}{' '}
          in total capacity.
        </p>
      )}
    </div>
  );
}
