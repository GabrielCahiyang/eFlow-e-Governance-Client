import { useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { WorkspaceHeader, WorkspaceTabs } from '../../../components/ui/workspace';
import { WorkspaceFilterBar, type WorkspaceFilterFacet } from '../../../components/ui/filters';
import { FeedbackState } from '../../../components/ui/FeedbackState';
import { EmptyState } from '../../../components/ui/EmptyState';
import { useAuth } from '../../../contexts/AuthContext';
import { useOrgs } from '../../../hooks/useSupabaseData';
import { InviteMemberDialog, useInvitationManagement, invitationValidity, type Invitation } from '../../invitations';
import { OfficeIdentityAccessWorkspace } from '../../team-management';
import { uploadPds } from '../../professional-profile';
import { requestNavigation } from '../../../shared/navigationGuard';
import { useOfficeTeam } from '../hooks/useOfficeTeam';
import { filterOfficeMembers, isAppointedOfficeHead } from '../selectors';
import { OfficeTeamTable } from './OfficeTeamTable';
import { InvitationTable } from './InvitationTable';
import { OfficeMemberInspector } from './OfficeMemberInspector';
import '../officeTeam.css';
import '../../../../styles/people-management.css';

export function OfficeTeamWorkspace() {
  const { userProfile, can } = useAuth(), { orgs } = useOrgs();
  const scope = `${userProfile?.id || ''}:${userProfile?.org_id || ''}`;
  const canManage = isAppointedOfficeHead(userProfile, orgs);
  const canViewTeam = !!userProfile?.is_active && userProfile.role !== 'admin' && (canManage || (typeof can === 'function' && can('navigation.team_supervision')));
  const state = useOfficeTeam(scope, canViewTeam, canManage);
  const [search, setSearch] = useState(''), [role, setRole] = useState('all'), [status, setStatus] = useState('all'), [tab, setTab] = useState('active');
  const [invite, setInvite] = useState(false), [detailId, setDetailId] = useState(''), [uploadBusy, setUploadBusy] = useState(''), [uploadError, setUploadError] = useState('');
  const uploadPending = useRef(false);
  const actions = useInvitationManagement(scope, state.refresh);
  const current = useRef({ canManage, scope, invitations: state.invitations }); current.current = { canManage, scope, invitations: state.invitations };
  const shownMembers = filterOfficeMembers(state.members, search, role);
  const shownInvitations = state.invitations.filter(i => i.email.toLowerCase().includes(search.trim().toLowerCase()) && (role === 'all' || role === i.account_role) && (status === 'all' || status === invitationValidity(i)));
  const clear = () => { setSearch(''); setRole('all'); setStatus('all'); };
  const roleFacet: WorkspaceFilterFacet = useMemo(() => ({
    id: 'role',
    kind: 'select',
    label: 'Account role',
    value: role,
    defaultValue: 'all',
    allLabel: 'All roles',
    options: [
      { value: 'head', label: 'Head' },
      { value: 'member', label: 'Member' },
      { value: 'accounting_staff', label: 'Accounting Staff' },
    ],
    onChange: setRole,
  }), [role]);
  const memberFacets = useMemo<WorkspaceFilterFacet[]>(() => [roleFacet], [roleFacet]);
  const invitationFacets = useMemo<WorkspaceFilterFacet[]>(() => [
    roleFacet,
    {
      id: 'status',
      kind: 'select',
      label: 'Validity',
      value: status,
      defaultValue: 'all',
      allLabel: 'All statuses',
      options: [
        { value: 'pending', label: 'Pending' },
        { value: 'accepted', label: 'Accepted' },
        { value: 'expired', label: 'Expired' },
        { value: 'revoked', label: 'Revoked' },
      ],
      onChange: setStatus,
    },
  ], [roleFacet, status]);
  async function attach(item: Invitation, file: File) {
    if (!current.current.canManage || uploadPending.current || actions.busy) return;
    if (file.size > 10485760 || !file.name.toLowerCase().endsWith('.pdf')) { setUploadError('Choose a PDF smaller than 10 MB.'); return; }
    const origin = scope; uploadPending.current = true; setUploadBusy(item.id); setUploadError('');
    try { await uploadPds(file, item.id); if (current.current.scope === origin) await state.refresh(); }
    catch (e) { if (current.current.scope === origin) setUploadError((e as Error).message); }
    finally { uploadPending.current = false; if (current.current.scope === origin) setUploadBusy(''); }
  }
  const empty = (filtered: boolean, members: boolean) => <EmptyState fill illustration={filtered ? 'search' : members ? 'people' : 'inbox'} title={filtered ? 'No matching results' : members ? 'No active Office members' : 'No invitations yet'} description={filtered ? 'Try another search or clear the filters.' : 'Account membership belongs to your Office; project teams are managed separately.'} action={filtered ? <button className="eflow-text-button" onClick={clear}>Clear filters</button> : canManage && <button className="eflow-primary-button" onClick={() => setInvite(true)}>Invite Member</button>}/>;
  return <section className="eflow-office-team" aria-label="Office Team" data-tour-id="office-team">
    <WorkspaceHeader title="Office Team" description={`Account members and invitations in ${state.office}.`} actions={canManage ? <button className="eflow-primary-button" onClick={() => setInvite(true)} data-tour-id="invite-member"><Plus size={17}/>Invite Member</button> : undefined}/>
    {!canManage && <p className="eflow-invite-help">Invitations are managed by the appointed Head of this Office.</p>}
    {actions.error && <FeedbackState tone="error" title="Invitation action">{actions.error}</FeedbackState>}
    {actions.receipt && <FeedbackState tone="success" title="Invitation updated">{actions.receipt}</FeedbackState>}
    {uploadError && <FeedbackState tone="error" title="PDS upload failed">{uploadError}</FeedbackState>}
    {actions.freshLink && <div className="eflow-fresh-link"><label>Fresh invitation link<input readOnly maxLength={2048} value={actions.freshLink} onFocus={e => e.target.select()}/></label><p>Private · expires · replaces the previous link.</p><button className="eflow-text-button" onClick={actions.clearLink}>Hide link</button></div>}
    <WorkspaceTabs value={canManage ? tab : 'active'} onValueChange={next => void requestNavigation(() => { setTab(next); setStatus('all'); actions.clearLink(); })} label="Office Team views" tabs={[
      {
        id: 'active',
        label: state.loading ? 'Active Members' : `Active Members (${state.members.filter(m => m.is_active).length})`,
        content: state.loading ? <OfficeTeamTableSkeleton pending={false} /> : (
          <div className="space-y-3">
            <WorkspaceFilterBar
              ariaLabel="Filter active Office members"
              search={{ id: 'office-team-search', value: search, onChange: setSearch, placeholder: 'Search name or email…', ariaLabel: 'Search Office Team' }}
              facets={memberFacets}
              resultCount={shownMembers.length}
              totalCount={state.members.filter(m => m.is_active).length}
              resultLabel="members"
              onReset={clear}
              resetLabel="Clear filters"
            />
            {state.teamError && <FeedbackState tone="error" title="Office members unavailable" onRetry={() => void state.refresh()}>{state.teamError}</FeedbackState>}
            {shownMembers.length ? <OfficeTeamTable members={shownMembers} onOpen={id => void requestNavigation(() => setDetailId(id))}/> : !state.teamError && empty(!!search || role !== 'all', true)}
          </div>
        ),
      },
      ...(canManage ? [
        {
          id: 'pending',
          label: state.loading ? 'Invitations' : `Invitations (${state.invitations.length})`,
          content: state.loading ? <OfficeTeamTableSkeleton pending={true} /> : (
            <div className="space-y-3">
              <WorkspaceFilterBar
                ariaLabel="Filter Office invitations"
                search={{ id: 'office-team-search', value: search, onChange: setSearch, placeholder: 'Search invitation email…', ariaLabel: 'Search Office invitations' }}
                facets={invitationFacets}
                resultCount={shownInvitations.length}
                totalCount={state.invitations.length}
                resultLabel="invitations"
                onReset={clear}
                resetLabel="Clear filters"
              />
              {state.inviteError && <FeedbackState tone="error" title="Invitations unavailable" onRetry={() => void state.refresh()}>{state.inviteError}</FeedbackState>}
              {shownInvitations.length ? <InvitationTable rows={shownInvitations} busy={uploadBusy || actions.busy} canManage={canManage && !state.inviteError} onAction={(item, action) => void actions.manage(item, action, () => current.current.canManage && current.current.scope === scope && current.current.invitations.some(i => i.id === item.id && ['pending', 'expired'].includes(i.status)))} onPds={(i, f) => void attach(i, f)}/> : !state.inviteError && empty(!!search || role !== 'all' || status !== 'all', false)}
            </div>
          ),
        },
        { id: 'access', label: 'Identity & Access', content: <OfficeIdentityAccessWorkspace embedded /> },
      ] : []),
    ]}/>
    <InviteMemberDialog key={scope} officeName={state.office} open={invite && canManage} onOpenChange={setInvite} onSent={() => { setTab('pending'); void state.refresh(); }}/>
    {detailId && <OfficeMemberInspector key={`${scope}:${detailId}`} member={state.members.find(m => m.id === detailId && m.is_active)} office={state.office} onClose={() => setDetailId('')} onReturnFocus={() => (Array.from(document.querySelectorAll<HTMLElement>('[data-member-id]')).find(el => el.dataset.memberId === detailId) || document.getElementById('office-team-search'))?.focus()}/>}
    {actions.confirmation}
  </section>;
}

function OfficeTeamTableSkeleton({ pending }: { pending: boolean }) {
  return (
    <div role="status" aria-live="polite" aria-label="Loading your Office Team…" className="eflow-team-table-wrap">
      <span className="sr-only">Loading your Office Team…</span>
      <table className={`eflow-team-table ${pending ? 'eflow-invitation-table' : ''}`} aria-hidden="true">
        <thead>
          {pending ? (
            <tr>
              <th scope="col">Email</th>
              <th scope="col">Account role</th>
              <th scope="col">Invitation validity</th>
              <th scope="col">Email delivery</th>
              <th scope="col">Invited</th>
              <th scope="col">Actions</th>
            </tr>
          ) : (
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Email</th>
              <th scope="col">Account role</th>
              <th scope="col">Status</th>
            </tr>
          )}
        </thead>
        <tbody>
          {[0, 1, 2, 3, 4].map((row) =>
            pending ? (
              <tr key={row}>
                <th scope="row">
                  <div className="h-3.5 w-44 rounded-[6px] bg-neutral-200/80" />
                </th>
                <td>
                  <div className="h-3.5 w-24 rounded-[6px] bg-neutral-100" />
                </td>
                <td>
                  <div className="h-6 w-20 rounded-[6px] bg-neutral-200/70" />
                </td>
                <td>
                  <div className="h-3.5 w-28 rounded-[6px] bg-neutral-100" />
                </td>
                <td>
                  <div className="h-3.5 w-20 rounded-[6px] bg-neutral-100" />
                </td>
                <td>
                  <div className="h-7 w-24 rounded-[6px] bg-neutral-100" />
                </td>
              </tr>
            ) : (
              <tr key={row}>
                <th scope="row">
                  <div className="eflow-member-link">
                    <span className="eflow-team-avatar bg-neutral-200/80" />
                    <span className="space-y-1.5">
                      <span className="block h-3.5 w-36 rounded-[6px] bg-neutral-200/80" />
                      <span className="block h-2.5 w-28 rounded-[6px] bg-neutral-100" />
                    </span>
                  </div>
                </th>
                <td>
                  <div className="h-3.5 w-44 rounded-[6px] bg-neutral-100" />
                </td>
                <td>
                  <div className="h-3.5 w-28 rounded-[6px] bg-neutral-100" />
                </td>
                <td>
                  <div className="h-6 w-16 rounded-[6px] bg-neutral-200/70" />
                </td>
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}
