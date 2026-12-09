import { useEffect, useState } from 'react';
import { supabase } from '../../../../lib/supabase';
import { signInWithAccountProtection } from '../../authentication';
import { EFlowMark } from '../../../../components/EFlowMark';
import { OnboardingShowcase, initialsOf } from '../../../components/ui/OnboardingShowcase';
import { acceptInvitation, createInvitedAccount, validateInvitation } from '../services/invitationService';
import {acceptProjectInvitation,createProjectGuest,validateProjectInvitation} from '../../project-invitations';
import type { InvitationMetadata } from '../types';
import { SkillTagSelector } from '../../../components/ui/SkillTagSelector';
import { useToast } from '../../../components/ui/Toast';
import { readableUiError } from '../../../shared/userFacingError';
import { updateProfessionalProfile } from '../../professional-profile';
import '../invitations.css';
import {ProjectInviteOnboarding} from './ProjectInviteOnboarding';

export function AcceptInvitationPage() {
  const { toast } = useToast();
  const [projectGuest] = useState(()=>window.location.pathname==='/accept-project-invite');
  const accept = projectGuest ? acceptProjectInvitation : acceptInvitation;
  const create = projectGuest ? createProjectGuest : createInvitedAccount;
  const [token] = useState(() => new URLSearchParams(window.location.search).get('token') || '');
  const [attemptId] = useState(() => crypto.randomUUID());
  const [invite, setInvite] = useState<InvitationMetadata>();
  const [existing, setExisting] = useState(false);
  const [joined,setJoined]=useState(false);
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [name, setName] = useState(''); const [password, setPassword] = useState(''); const [confirm, setConfirm] = useState('');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [switchingAccount, setSwitchingAccount] = useState(false); const [email, setEmail] = useState<string>();
  useEffect(() => {
    // Keep the token only in this page's memory; never cache it or send it as referrer.
    window.history.replaceState({}, '', projectGuest?'/accept-project-invite':'/accept-invite');
    const referrer = document.createElement('meta'); referrer.name = 'referrer'; referrer.content = 'no-referrer'; document.head.append(referrer);
    let active = true;
    void (projectGuest ? validateProjectInvitation(token).then(raw=>({...raw,account_role:'member' as const,invitation_type:'project_member' as const,expires_at:raw.expires_at||''})) : validateInvitation(token)).then(data=>{if (active) { setInvite(data); setExisting(data.existing_account); if (!projectGuest && Array.isArray(data.skills) && data.skills.length > 0) setSelectedSkills(data.skills); } }).catch(reason => { if (active) setError(reason.message); });
    void supabase.auth.getUser().then(({ data }) => { if (active) setEmail(data.user?.email); });
    return () => { active = false; referrer.remove(); };
  }, [token]);
  const wrongAccount = email && invite && email.toLowerCase() !== invite.email.toLowerCase();
  const projectInvitation = invite?.invitation_type === 'project_office' || invite?.invitation_type === 'project_office_identity';
  const openProject=()=>window.location.replace(invite?.project_id ? '/projects?page=Projects&project=' + encodeURIComponent(invite.project_id) + (projectGuest?'&view=members':'&view=offices')+(invite.home_workspace_id?'&workspace='+encodeURIComponent(invite.home_workspace_id):'') : '/');
  async function finish(event: React.FormEvent) {
    event.preventDefault(); if (!invite) return;
    setBusy(true); setError('');
    try {
      const officeSkills = !projectGuest && selectedSkills.length > 0 ? selectedSkills : undefined;
      if (!existing && !email) {
        if (password !== confirm) throw new Error('Passwords must match.');
        try {
          if (officeSkills) await createInvitedAccount(token, name, password, attemptId, officeSkills);
          else await create(token, name, password, attemptId);
        }
        catch (creationError) {
          // Recover a committed create-account response lost in transit without creating twice.
          try { await signInWithAccountProtection(invite.email, password); }
          catch { throw creationError; }
          if (officeSkills) await acceptInvitation(token, name, officeSkills);
          else await accept(token, name);
        }
        await signInWithAccountProtection(invite.email, password);
      } else {
        if (!email) {
          await signInWithAccountProtection(invite.email, password);
        }
        if (officeSkills) await acceptInvitation(token, name, officeSkills);
        else await accept(token, name);
      }
      setPassword('');setConfirm('');
      if (!projectGuest && selectedSkills.length > 0) {
        try {
          await updateProfessionalProfile({
            skills: selectedSkills,
            education: [],
            trainings: [],
            certifications: [],
            work_experience: [],
            specializations: [],
            competency_summary: '',
          });
        } catch {
          toast(
            'Account ready, but skills could not be saved. You can update them in Profile.',
            'warning',
          );
        }
      }
      if(projectGuest)setJoined(true);else openProject();
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }
  const inviteRoleText = invite
    ? projectGuest
      ? invite.project_participation_role === 'representative'
        ? 'Office representative · project only'
        : invite.project_participation_role === 'employee'
          ? 'Office employee · project only'
          : 'Project member'
      : projectInvitation
        ? invite.workspace_access === 'observer'
          ? 'Observer · read only'
          : 'Collaborating Office'
        : invite.account_role === 'accounting_staff'
          ? 'Accounting Staff'
          : 'Member'
    : 'Member';
  const showcaseTitle = invite?.project_title || invite?.office_name || 'eFlow Workspace';
  const showcaseInitials = initialsOf(name || invite?.email?.split('@')[0] || 'eFlow', 'EF');

  if (joined && invite?.id) {
    return (
      <main className="eflow-accept-page eflow-accept-page--onboarding">
        <section className="eflow-accept-content">
          <EFlowMark variant="default" height={34} />
          <ProjectInviteOnboarding
            requestId={invite.id}
            availableSkills={invite.available_skills}
            onContinue={openProject}
          />
        </section>
      </main>
    );
  }

  return (
    <main className="eflow-split-onboarding eflow-accept-page">
      <div className="eflow-split-main">
        <section className="eflow-split-card eflow-accept-content">
          <div className="eflow-split-topbar">
            <EFlowMark variant="default" height={32} />
          </div>
          {invite ? (
            <>
              <header>
                <p className="eflow-eyebrow">YOU’RE INVITED</p>
                <h1>
                  {invite.project_title
                    ? `Join ${invite.project_title}`
                    : `Join ${invite.office_name}`}
                </h1>
                <p className="eflow-split-subtitle">
                  {invite.project_title
                    ? projectGuest
                      ? 'Accept project membership. Your account role and Office affiliation stay unchanged.'
                      : `${invite.office_name} has been invited to work with this project.`
                    : 'Complete your details to join your Office.'}
                </p>
              </header>
              <div className="eflow-invited-context">
                <span>{invite.office_name}</span>
                <span>{inviteRoleText}</span>
              </div>
              {projectGuest && (
                <p className="eflow-invite-help">
                  {invite.engagement} ·{' '}
                  {invite.access_end
                    ? `Access ends ${new Date(invite.access_end).toLocaleDateString('en-US', { timeZone: 'Asia/Manila', month: '2-digit', day: '2-digit', year: 'numeric' })}`
                    : invite.until_close
                      ? 'Until project completion or archive'
                      : 'Permanent project membership'}{' '}
                  · Requested skills: {invite.skills?.join(', ') || 'None specified'}
                  {invite.summary ? ` · ${invite.summary}` : ''}
                </p>
              )}
              <form onSubmit={finish} className="eflow-accept-form">
                <label>
                  Email
                  <input value={invite.email} readOnly type="email" maxLength={254} aria-readonly="true" />
                </label>
                {wrongAccount ? (
                  <>
                    <p role="alert">
                      You’re signed in as {email}. Switch accounts to accept this invitation.
                    </p>
                    <button
                      type="button"
                      className="eflow-primary-button"
                      disabled={switchingAccount}
                      onClick={async () => {
                        if (switchingAccount) return;
                        setSwitchingAccount(true);
                        setError('');
                        try {
                          const res = await supabase.auth.signOut();
                          if (res?.error) throw res.error;
                          setEmail(undefined);
                          setPassword('');
                        } catch (reason) {
                          const message = readableUiError(
                            reason,
                            'Could not sign out of the current account. Try again.',
                            'write',
                          );
                          setError(message);
                          toast(message, 'error');
                        } finally {
                          setSwitchingAccount(false);
                        }
                      }}
                    >
                      {switchingAccount ? 'Switching account…' : 'Switch account'}
                    </button>
                  </>
                ) : (
                  <>
                    {((!existing && !email) || invite.needs_full_name) && (
                      <label>
                        Full name
                        <input
                          required
                          minLength={2}
                          maxLength={160}
                          autoComplete="name"
                          placeholder="Enter your full name"
                          value={name}
                          onChange={event => setName(event.target.value)}
                        />
                      </label>
                    )}
                    {!email && (
                      <label>
                        Password
                        <input
                          required
                          minLength={existing ? 1 : 12}
                          maxLength={128}
                          type="password"
                          autoComplete={existing ? 'current-password' : 'new-password'}
                          placeholder={
                            existing ? 'Enter your password' : 'Enter at least 12 characters'
                          }
                          value={password}
                          onChange={event => setPassword(event.target.value)}
                        />
                      </label>
                    )}
                    {!existing && !email && (
                      <label>
                        Confirm password
                        <input
                          required
                          minLength={12}
                          maxLength={128}
                          type="password"
                          autoComplete="new-password"
                          placeholder="Re-enter your password"
                          value={confirm}
                          onChange={event => setConfirm(event.target.value)}
                        />
                      </label>
                    )}
                    {!projectGuest &&
                      !projectInvitation &&
                      ((invite.available_skills?.length || 0) > 0 || selectedSkills.length > 0) && (
                        <div className="py-1">
                          <SkillTagSelector
                            variant="checklist"
                            availableTags={invite.available_skills ?? []}
                            selected={selectedSkills}
                            disabled={busy}
                            title="Select your skills"
                            description="Tap the skills that match your work (optional)."
                            onChange={setSelectedSkills}
                          />
                        </div>
                      )}
                    <p className="eflow-invite-help">
                      {projectGuest
                        ? 'Use the invited email to sign in. New members choose their own private password. After joining, add your own skills, professional summary and optional private PDS. Access is limited to this project; work is assigned separately.'
                        : projectInvitation
                          ? 'Project access keeps your account role and Office membership unchanged. Directory linking and the appointed Office Head’s confirmation are required before staffing. Contacts can view project context; they cannot appoint themselves as Head.'
                          : 'Your email, Office, and role are set by this invitation. Your password stays private.'}
                    </p>
                    <button className="eflow-primary-button" disabled={busy} type="submit">
                      {busy
                        ? 'Joining…'
                        : existing || email
                          ? invite.project_title
                            ? 'Join project'
                            : 'Join your Office'
                          : 'Create account'}{' '}
                      <span aria-hidden="true">→</span>
                    </button>
                    {!email && (
                      <button
                        className="eflow-text-button"
                        type="button"
                        onClick={() => {
                          setExisting(current => !current);
                          setPassword('');
                          setConfirm('');
                        }}
                      >
                        {existing
                          ? 'Need to create an account?'
                          : 'Already have an account? Sign in'}
                      </button>
                    )}
                  </>
                )}
              </form>
            </>
          ) : (
            <div className="eflow-accept-empty">
              <h1>
                {error ? 'This invitation isn’t available.' : 'Getting your Office ready…'}
              </h1>
              {error && <p>Ask your Office Head for a fresh invitation.</p>}
            </div>
          )}
          {error && (
            <p className="eflow-form-error" role="alert">
              {error}
            </p>
          )}
        </section>
      </div>

      <OnboardingShowcase
        scene="board"
        title={showcaseTitle}
        badgeText={inviteRoleText}
        userInitials={showcaseInitials}
        rows={[
          {
            label: name.trim() || invite?.email || 'Invited member',
            badge: invite ? 'Invited' : 'Loading',
            tone: invite ? 'working' : 'muted',
          },
          {
            label: invite?.office_name || 'Office participation',
            badge: projectGuest ? 'Project' : 'Ready',
            tone: 'ready',
            icon: 'lock',
          },
        ]}
        doneLabel={projectGuest ? 'Invited' : 'Joined'}
      />
    </main>
  );
}
