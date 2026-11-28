// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rememberWorkCapabilityContext } from '../../src/app/features/nested-work/selectors/capabilities';
import type { WorkCapabilityEntry, WorkNode, WorkTreeController, WorkTreeSnapshot } from '../../src/app/features/nested-work';
import type { Task } from '../../src/app/features/tasks';

const allow: WorkCapabilityEntry = { allowed: true, reason_code: null };
const deny: WorkCapabilityEntry = { allowed: false, reason_code: 'branch_denied' };

const state = vi.hoisted(() => ({
  start: vi.fn(),
  projectStatus: 'active' as 'planning' | 'active' | 'on_hold',
  publicationState: 'published' as 'draft' | 'published',
  subtasks: [] as Array<{ id: string; taskId: string; title: string; status: string; parentSubtaskId?: string }>,
  nodes: [] as WorkNode[],
  task: {
    id: 'task-1',
    title: 'heyhey test',
    orgId: 'office-1',
    linkedProjectId: 'project-1',
    assigneeId: 'lead-1',
    assigneeName: 'Gabriel Cahiyang',
    status: 'todo',
    priority: 'medium',
    deadline: '2027-01-07',
    createdAt: 1,
    updatedAt: 1,
  } as Task,
  controller: undefined as WorkTreeController | undefined,
}));

function buildSnapshot(nodes: WorkNode[], taskStatus: string, projectStatus: string): WorkTreeSnapshot {
  const data: WorkTreeSnapshot = {
    root: {
      id: state.task.id,
      project: 'project-1',
      office: 'office-1',
      kind: 'office',
      open: true,
      status: taskStatus,
      project_status: projectStatus,
      lead: 'lead-1',
      people: ['lead-1'],
      due: '2027-01-07',
      capabilities: {
        manage_contributors: allow,
        appoint_lead: deny,
        create_child: allow,
        order_children: allow,
      },
    },
    revision: 3,
    can_manage: true,
    can_transfer: false,
    nodes,
    people: [{ id: 'lead-1', name: 'Gabriel Cahiyang', eligible: true }],
    leaf_total: nodes.length,
    leaf_completed: nodes.filter((n) => n.status === 'completed').length,
  };
  rememberWorkCapabilityContext(data, 'lead-1');
  return data;
}

function makeNode(id: string, title: string): WorkNode {
  return {
    id,
    task_id: state.task.id,
    parent_subtask_id: null,
    title,
    lead_id: 'lead-1',
    assigned_to_ids: ['lead-1'],
    depth: 1,
    sibling_order: 0,
    due_date: '2027-01-07',
    is_standalone: false,
    status: 'todo',
    percent_complete: 0,
    can_manage: true,
    can_appoint: true,
    can_order: true,
    can_work: true,
    can_review: false,
    capabilities: {
      manage_contributors: allow,
      appoint_lead: allow,
      create_child: deny,
      order_children: deny,
      edit_details: allow,
      move: deny,
      delete: allow,
      execute: deny,
      submit: deny,
      review: deny,
    },
  };
}

vi.mock('../../src/app/contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'lead-1' },
    userProfile: { id: 'lead-1', role: 'member', org_id: 'office-1', is_active: true, full_name: 'Gabriel Cahiyang' },
  }),
}));
vi.mock('../../src/app/hooks/useFirebaseData', () => ({
  useTasks: () => ({ tasks: [state.task], loading: false }),
}));
vi.mock('../../src/app/hooks/useSupabaseData', () => ({
  useOrgs: () => ({ orgs: [{ id: 'office-1', name: 'LEDIPO' }] }),
  useProfiles: () => ({ profiles: [{ id: 'lead-1', full_name: 'Gabriel Cahiyang' }] }),
  useProjectsData: () => ({
    projects: [{ id: 'project-1', title: 'sds', status: state.projectStatus, publicationState: state.publicationState, projectLeadId: 'head-1' }],
  }),
}));
vi.mock('../../src/app/services/taskDiscussionService', () => ({
  subscribeToProgressUpdates: (_id: string, onData: (items: unknown[]) => void) => {
    onData([]);
    return () => {};
  },
  submitProgressUpdate: vi.fn(),
}));
vi.mock('../../src/app/features/project-offices', async () => {
  const { createContext } = await import('react');
  const data = () => ({ projectId: 'project-1', offices: [], members: [], loading: false, error: null });
  return { ProjectOfficeContext: createContext(data()), useProjectOfficeContext: () => data(), useProjectOffices: () => data() };
});
vi.mock('../../src/app/features/staffing', () => ({
  StaffingDialog: () => null,
  staffingEntryReason: () => 'Keep existing staffing scope.',
}));
vi.mock('../../src/app/features/budget', () => ({
  WorkBudgetCard: () => <div>Budget card</div>,
  WorkFinancialClearancePanel: () => null,
  assertWorkAcceptanceAvailable: vi.fn(),
}));
vi.mock('../../src/app/features/subtasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/app/features/subtasks')>();
  return {
    ...actual,
    useTaskSubtasks: () => ({ subtasks: state.subtasks }),
    SubitemLeadReview: () => null,
  };
});
vi.mock('../../src/app/features/nested-work', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/app/features/nested-work')>();
  return {
    ...actual,
    useWorkTree: () => state.controller,
  };
});
vi.mock('../../src/app/features/task-inspector/hooks/useInspectorLifecycle', () => ({
  useInspectorLifecycle: () => ({ busy: false, error: '', start: state.start, dialog: null }),
}));

import { TaskInspector } from '../../src/app/features/task-inspector/components/TaskInspector';

function setupController() {
  state.controller = {
    rootId: state.task.id,
    actorId: 'lead-1',
    data: buildSnapshot(state.nodes, state.task.status, state.projectStatus),
    loading: false,
    error: '',
    unavailable: false,
    authorityFresh: true,
    refreshPending: false,
    pending: false,
    reload: vi.fn(),
    save: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.projectStatus = 'active';
  state.publicationState = 'published';
  state.subtasks = [];
  state.nodes = [];
  state.task = {
    id: 'task-1',
    title: 'heyhey test',
    orgId: 'office-1',
    linkedProjectId: 'project-1',
    assigneeId: 'lead-1',
    assigneeName: 'Gabriel Cahiyang',
    status: 'todo',
    priority: 'medium',
    deadline: '2027-01-07',
    createdAt: 1,
    updatedAt: 1,
  } as Task;
  setupController();
});

afterEach(cleanup);

describe('TaskInspector Start work UX & Add subtask gating', () => {
  it('shows the Start work kickoff banner on Overview and unifies Work empty state while hiding Add subtask for an active todo task with no subtasks', () => {
    render(
      <TaskInspector
        presentation="dialog"
        task={state.task}
        origin={{ view: 'My Work', section: 'overview' }}
        onClose={vi.fn()}
        canPostProgress
        canSubmitForReview
      />,
    );

    expect(screen.getByText('Ready to start work')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    expect(state.start).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('tab', { name: 'Work' }));
    expect(screen.queryByRole('button', { name: 'Add subtask' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Update task work' })).toBeNull();
    expect(screen.getByText('Start work to add subtasks')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
    expect(state.start).toHaveBeenCalledTimes(2);
  });

  it('keeps Start work visible (never auto-started) and hides Add subtask when pre-planned subtasks already exist on a todo task', () => {
    const prePlanned = makeNode('sub-1', 'Draft venue brief');
    state.nodes = [prePlanned];
    state.subtasks = [{ id: 'sub-1', taskId: state.task.id, title: 'Draft venue brief', status: 'todo' }];
    setupController();

    render(
      <TaskInspector
        presentation="dialog"
        task={state.task}
        origin={{ view: 'My Work', section: 'work' }}
        onClose={vi.fn()}
        canPostProgress
        canSubmitForReview
      />,
    );

    expect(screen.queryByRole('button', { name: 'Add subtask' })).toBeNull();
    expect(screen.getByText('Ready to start work')).toBeTruthy();
    expect(screen.getByText(/1 subtask already prepared/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start work' })).toBeTruthy();
    expect(screen.getByText('Draft venue brief')).toBeTruthy();
  });

  it('reveals Add subtask and removes the Start work kickoff banner once the task is in progress', () => {
    state.task = { ...state.task, status: 'in_progress' };
    setupController();

    render(
      <TaskInspector
        presentation="dialog"
        task={state.task}
        origin={{ view: 'My Work', section: 'work' }}
        onClose={vi.fn()}
        canPostProgress
        canSubmitForReview
      />,
    );

    expect(screen.queryByText('Ready to start work')).toBeNull();
    expect(screen.queryByText('Start work to add subtasks')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add subtask' })).toBeTruthy();
  });

  it('keeps Add subtask available during project planning before activation', () => {
    state.projectStatus = 'planning';
    state.publicationState = 'draft';
    setupController();

    render(
      <TaskInspector
        presentation="dialog"
        task={state.task}
        origin={{ view: 'Table', section: 'work' }}
        onClose={vi.fn()}
        canPostProgress
        canSubmitForReview
      />,
    );

    expect(screen.getByRole('button', { name: 'Add subtask' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start work' })).toBeNull();
  });

  it('shows the rework Resume work banner and keeps Add subtask available on changes_requested', () => {
    state.task = { ...state.task, status: 'changes_requested', rejectionNote: 'Attach signed attendance sheet.' };
    setupController();

    render(
      <TaskInspector
        presentation="dialog"
        task={state.task}
        origin={{ view: 'My Work', section: 'work' }}
        onClose={vi.fn()}
        canPostProgress
        canSubmitForReview
      />,
    );

    expect(screen.getByText('Changes requested')).toBeTruthy();
    expect(screen.getByText('Attach signed attendance sheet.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume work' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add subtask' })).toBeTruthy();
  });
});
