// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UserProfile } from '../../src/app/types';
import { buildRoleCatalog } from '../../src/app/features/permissions/hooks/useRoleCatalog';

const catalog = buildRoleCatalog([
  {
    key: 'bagong_role',
    label: 'Bagong Role',
    description: 'Custom office role',
    baseRole: 'member',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
]);

vi.mock('../../src/app/features/permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/app/features/permissions')>();
  return {
    ...actual,
    useRoleCatalog: () => ({ roleCatalog: catalog, customRoles: [], loading: false, reload: vi.fn() }),
  };
});

vi.mock('../../src/app/features/workload', () => ({
  MemberWorkloadModal: () => null,
  WorkloadStatusTag: () => <span>Available</span>,
  useOfficeWorkload: () => ({ byUserId: new Map(), loading: false }),
}));

vi.mock('../../src/app/features/project-access', () => ({
  previewSelection: vi.fn().mockResolvedValue({ allowed: true }),
  saveSelection: vi.fn(),
  saveSelectionWithEditors: vi.fn(),
}));

vi.mock('../../src/app/components/ui/Toast', () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { DraftPeopleStep } from '../../src/app/features/project-setup/components/DraftPeopleStep';
import { OfficeMembersEditor } from '../../src/app/features/project-offices/components/OfficeMembersEditor';

const profiles: UserProfile[] = [
  {
    id: 'u-andres',
    full_name: 'Andres Manili',
    email: 'gabzcah@gmail.com',
    role: 'member',
    custom_role_key: 'bagong_role',
    org_id: 'org-ledipo',
    is_active: true,
    created_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'u-gabriel',
    full_name: 'Gabriel Cahiyang',
    email: 'gabzcahv2@gmail.com',
    role: 'member',
    custom_role_key: null,
    org_id: 'org-ledipo',
    is_active: true,
    created_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'u-james',
    full_name: 'James Adrian Denoy',
    email: 'jamessdrian12@gmail.com',
    role: 'head',
    custom_role_key: null,
    org_id: 'org-ledipo',
    is_active: true,
    created_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'u-kurt',
    full_name: 'Kurt Dichosa',
    email: 'kurtditch@gmail.com',
    role: 'accounting_staff',
    custom_role_key: null,
    org_id: 'org-ledipo',
    is_active: true,
    created_at: '2026-12-01T00:00:00Z',
  },
];

afterEach(cleanup);

describe('Project setup Add people custom role labels', () => {
  it('renders custom role labels and supports searching by custom role in DraftPeopleStep', () => {
    render(
      <DraftPeopleStep
        profiles={profiles}
        orgId="org-ledipo"
        projectLeadId="u-james"
        officeHeadId="u-james"
        selectedIds={['u-andres', 'u-gabriel', 'u-kurt']}
        workloadByUser={new Map()}
        onToggle={vi.fn()}
        onToggleEditor={vi.fn()}
      />,
    );

    expect(screen.getByText('Bagong Role')).toBeTruthy();
    expect(screen.getByText('Member')).toBeTruthy();
    expect(screen.getByText('Head')).toBeTruthy();
    expect(screen.getByText('Accounting Staff')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Search Office members'), { target: { value: 'Bagong' } });
    expect(screen.getByText('Andres Manili')).toBeTruthy();
    expect(screen.queryByText('Gabriel Cahiyang')).toBeNull();
  });

  it('renders custom role labels and supports searching by custom role in OfficeMembersEditor', () => {
    render(
      <OfficeMembersEditor
        office={{ id: 'po-1', project_id: 'proj-1', office_id: 'org-ledipo' }}
        projectLeadId="u-james"
        profiles={profiles}
        members={[]}
        tasks={[]}
        actorId="u-james"
        disabledReason=""
        onCancel={vi.fn()}
        onSaved={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByText('Bagong Role')).toBeTruthy();
    expect(screen.getByText('Member')).toBeTruthy();
    expect(screen.getByText('Head')).toBeTruthy();
    expect(screen.getByText('Accounting Staff')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Search Office members'), { target: { value: 'Bagong' } });
    expect(screen.getByText('Andres Manili')).toBeTruthy();
    expect(screen.queryByText('Kurt Dichosa')).toBeNull();
  });
});
