import { Building2, Calendar as CalendarIcon, Filter, Users } from 'lucide-react';
import { WorkspaceFilterBar, type WorkspaceFilterFacet } from '../../../components/ui/filters';
import type { Organization, UserProfile } from '../../../types';
import { orderedStatusLabels, useWorkStatuses } from '../../work-status';
import { TASK_STATUS_LABELS } from '../../tasks';
import { EMPTY_PROJECT_FILTERS, type ProjectViewFilters as Filters } from '../types';
import '../projectViews.css';
import '../filterChips.css';

export function ProjectViewFilters({
  value,
  onChange,
  profiles,
  offices,
  count,
}: {
  value: Filters;
  onChange: (value: Filters) => void;
  profiles: UserProfile[];
  offices: Organization[];
  count: number;
}) {
  const { definitions } = useWorkStatuses();
  const set = (patch: Partial<Filters>) => onChange({ ...value, ...patch });

  const ownerOptions = profiles.map((p) => ({
    value: p.id,
    label: p.full_name || p.fullName || p.email || 'Unavailable person',
  }));
  const statusOptions = orderedStatusLabels(definitions, TASK_STATUS_LABELS).map(({ id, label }) => ({
    value: id,
    label,
  }));
  const officeOptions = offices.map((o) => ({ value: o.id, label: o.name }));

  const facets: WorkspaceFilterFacet[] = [
    {
      id: 'owner',
      kind: 'select',
      label: 'Owner',
      icon: <Users size={14} aria-hidden="true" />,
      value: value.owner,
      allLabel: 'All task owners',
      options: ownerOptions,
      hidden: ownerOptions.length === 0,
      onChange: (owner) => set({ owner }),
    },
    {
      id: 'status',
      kind: 'select',
      label: 'Status',
      icon: <Filter size={14} aria-hidden="true" />,
      value: value.status,
      allLabel: 'All statuses',
      options: statusOptions,
      onChange: (status) => set({ status }),
    },
    {
      id: 'office',
      kind: 'select',
      label: 'Office',
      icon: <Building2 size={14} aria-hidden="true" />,
      value: value.office,
      allLabel: 'All offices',
      options: officeOptions,
      hidden: officeOptions.length <= 1 && !value.office,
      onChange: (office) => set({ office }),
    },
    {
      id: 'dates',
      kind: 'date-range',
      label: 'Due date',
      icon: <CalendarIcon size={14} aria-hidden="true" />,
      from: value.dateFrom || '',
      to: value.dateTo || '',
      fromLabel: 'From',
      toLabel: 'To',
      presetMode: 'upcoming',
      onChange: ({ from, to }) => set({ dateFrom: from, dateTo: to }),
    },
  ];

  return (
    <div className="space-y-1.5">
      <WorkspaceFilterBar
        ariaLabel="Shared project filters"
        mobileTitle="Project task filters"
        search={{
          value: value.query,
          onChange: (query) => set({ query }),
          placeholder: 'Search tasks…',
          ariaLabel: 'Search project tasks',
          maxLength: 120,
        }}
        facets={facets}
        sort={{
          label: 'Sort tasks',
          ariaLabel: 'Sort tasks',
          value: value.sort,
          defaultValue: 'manual',
          options: [
            { value: 'manual', label: 'Manual order' },
            { value: 'title', label: 'Task name' },
            { value: 'deadline', label: 'Due date' },
            { value: 'priority', label: 'Priority' },
          ],
          onChange: (sort) => set({ sort: sort as Filters['sort'] }),
        }}
        resultCount={count}
        resultLabel="tasks"
        resultText={count === 1 ? '1 visible task' : `${count} visible tasks`}
        onReset={() => onChange({ ...EMPTY_PROJECT_FILTERS, sort: value.sort })}
        resetLabel="Clear filters"
      />
      {value.owner && (
        <p className="m-0 px-1 text-[11.5px] text-[var(--eflow-text-muted)]">
          The owner filter matches the appointed task lead, not all contributors.
        </p>
      )}
    </div>
  );
}
