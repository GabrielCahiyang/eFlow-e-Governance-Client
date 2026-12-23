import { Building2, Calendar as CalendarIcon, FolderKanban, Tag, UserCheck } from 'lucide-react';
import { WorkspaceFilterBar, type WorkspaceFilterFacet } from '../../../components/ui/filters';
import { dateFilters, type WorkDestination } from '../types';
import type { WorkFilters as Filters } from '../workLocation';

export function WorkFilters({
  filters,
  destination,
  workspaces,
  projects = [],
  statuses = [],
  relations = [],
  onChange,
}: {
  filters: Filters;
  destination: WorkDestination;
  workspaces: { id: string; name: string }[];
  projects?: string[];
  statuses?: { value: string; label: string }[];
  relations?: string[];
  onChange: (next: Partial<Filters>) => void;
}) {
  const isHistory = destination === 'History';
  const clear = () =>
    onChange({
      query: '',
      date: 'All my work',
      workspace: '',
      project: '',
      status: '',
      relation: '',
      recent: false,
    });

  const workspaceOptions = workspaces.map((item) => ({ value: item.id, label: item.name }));
  if (filters.workspace && !workspaces.some((item) => item.id === filters.workspace)) {
    workspaceOptions.push({ value: filters.workspace, label: 'Unavailable workspace' });
  }

  const statusOptions = [...statuses];
  if (filters.status && !statuses.some((item) => item.value === filters.status)) {
    statusOptions.push({ value: filters.status, label: filters.status });
  }

  const projectOptions = projects.map((project) => ({ value: project, label: project }));
  if (filters.project && !projects.includes(filters.project)) {
    projectOptions.push({ value: filters.project, label: filters.project });
  }

  const relationOptions = relations.map((role) => ({ value: role, label: role }));
  if (filters.relation && !relations.includes(filters.relation)) {
    relationOptions.push({ value: filters.relation, label: filters.relation });
  }

  const dueOptions = (
    isHistory ? dateFilters.filter((d) => d !== 'All my work') : dateFilters.filter((d) => d !== 'All my work' && d !== 'Overdue')
  ).map((d) => ({ value: d, label: d }));

  const facets: WorkspaceFilterFacet[] = [
    ...(isHistory
      ? [
          {
            id: 'recent',
            kind: 'toggle' as const,
            label: 'Recently completed',
            description: 'Last 7 days by last update',
            checked: Boolean(filters.recent),
            pinned: true,
            onChange: (recent: boolean) => onChange({ recent }),
          },
        ]
      : [
          {
            id: 'overdue',
            kind: 'toggle' as const,
            label: 'Overdue',
            activeLabel: 'Overdue',
            checked: filters.date === 'Overdue',
            tone: 'danger' as const,
            pinned: true,
            onChange: (checked: boolean) => onChange({ date: checked ? 'Overdue' : 'All my work' }),
          },
        ]),
    {
      id: 'due',
      kind: 'select',
      label: 'Due date',
      icon: <CalendarIcon size={14} aria-hidden="true" />,
      value: !isHistory && filters.date === 'Overdue' ? 'All my work' : filters.date,
      defaultValue: 'All my work',
      allLabel: 'All due dates',
      options: dueOptions,
      onChange: (date) => onChange({ date: date as Filters['date'] }),
    },
    {
      id: 'workspace',
      kind: 'select',
      label: 'Workspace',
      icon: <Building2 size={14} aria-hidden="true" />,
      value: filters.workspace,
      allLabel: 'All workspaces',
      options: workspaceOptions,
      hidden: workspaces.length <= 1 && !filters.workspace,
      onChange: (workspace) => onChange({ workspace }),
    },
    {
      id: 'status',
      kind: 'select',
      label: 'Status',
      icon: <Tag size={14} aria-hidden="true" />,
      value: filters.status,
      allLabel: 'All statuses',
      options: statusOptions,
      hidden: statusOptions.length === 0,
      onChange: (status) => onChange({ status }),
    },
    {
      id: 'project',
      kind: 'select',
      label: 'Project',
      icon: <FolderKanban size={14} aria-hidden="true" />,
      value: filters.project,
      allLabel: 'All projects',
      options: projectOptions,
      hidden: projectOptions.length === 0,
      onChange: (project) => onChange({ project }),
    },
    {
      id: 'role',
      kind: 'select',
      label: 'Your role',
      icon: <UserCheck size={14} aria-hidden="true" />,
      value: filters.relation,
      allLabel: 'All roles',
      options: relationOptions,
      hidden: relationOptions.length === 0,
      onChange: (relation) => onChange({ relation }),
    },
  ];

  return (
    <WorkspaceFilterBar
      ariaLabel="Work filters"
      mobileTitle="Filter work"
      search={{
        id: 'personal-work-search',
        value: filters.query,
        onChange: (query) => onChange({ query }),
        placeholder: 'Search tasks, subtasks, or projects…',
        ariaLabel: 'Search personal work',
        maxLength: 120,
      }}
      facets={facets}
      onReset={clear}
      resetLabel="Clear filters"
    />
  );
}
