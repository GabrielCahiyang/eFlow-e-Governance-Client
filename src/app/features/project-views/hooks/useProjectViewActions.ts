import { useConfirmation } from '../../../components/ui/useConfirmation';
import { useToast } from '../../../components/ui/Toast';
import { useNavigationBlocker } from '../../../shared/navigationGuard';
import { useRef, useState } from 'react';
import { patchWorkspaceTask, timelineDraft, timelineError, type WorkspaceTaskPatch } from '../../project-table';
import { type Task } from '../../tasks';
import { useAuth } from '../../../contexts/AuthContext';
import { isAdminRole, isHeadWorkspaceRole } from '../../../shared/roles';
import { canEditProjectTask } from '../selectors';
import { useProjectOfficeContext } from '../../project-offices';

export function useProjectViewActions(project: { orgId?: string; status: string }, canManage: boolean) {
  const { toast } = useToast();
  const { userProfile } = useAuth();
  const officeState = useProjectOfficeContext();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const schedulePending = useRef(false);
  const { confirm, dialog } = useConfirmation();
  useNavigationBlocker({ dirty: false, pending: busy, pendingCheck: () => inFlight.current || schedulePending.current, label: 'Project view change', onDiscard: () => {} });
  const officeId = userProfile?.org_id || userProfile?.departmentId || '';
  const closed = ['completed', 'archived'].includes(project.status);
  const ownOffice = officeState.offices.find(o => o.office_id === officeId);
  const officeAccess = ownOffice?.invitation_status === 'joined' && ownOffice.relationship_type !== 'observer';
  const readOnly = closed || officeState.loading || !!officeState.error || !userProfile || userProfile.is_active === false || isAdminRole(userProfile.role);
  const structuralEdit = !readOnly && ((canManage && project.orgId === officeId) || (isHeadWorkspaceRole(userProfile?.role) && !!officeAccess));
  const canEditDates = (task: Task) => canEditProjectTask(task, structuralEdit, officeId);
  const latestDateAccess = useRef(canEditDates); latestDateAccess.current = canEditDates;
  const saveDates = async (task: Task, patch: WorkspaceTaskPatch): Promise<boolean> => {
    if (!canEditDates(task)) throw new Error('Only the responsible Office Head can change this task schedule.');
    const dateError = timelineError(task, timelineDraft({ ...task,
      startDate: patch.start_date === undefined ? task.startDate : patch.start_date || '',
      deadline: patch.deadline === undefined ? task.deadline : patch.deadline,
      dueDate: patch.deadline === undefined ? task.dueDate : '',
    }));
    if (dateError) throw new Error(dateError);
    if (schedulePending.current) throw new Error('A schedule change is already pending.');
    schedulePending.current = true;
    try {
      const oldEnd = task.deadline || task.dueDate || '';
      const changed = (patch.start_date ?? '') !== (task.startDate || '') || patch.deadline !== oldEnd;
      if (!changed) return true;
      // The brief gives no numeric threshold. Every change to an established schedule gets Level 2 impact review.
      if ((task.startDate || oldEnd) && !await confirm({ title: 'Change task schedule?', description: `${task.title}: the updated dates appear in every project view. Dependent task dates are not moved automatically.`, actionLabel: 'Apply schedule', impact: `${task.startDate || 'No start'} → ${oldEnd || 'No due date'} becomes ${patch.start_date || 'No start'} → ${patch.deadline || 'No due date'}` })) {
        return false;
      }
      if (!latestDateAccess.current(task)) throw new Error('Schedule editing access changed. Reopen this task.');
      await patchWorkspaceTask(task.id, patch);
      toast('Task dates saved.', 'success');
      return true;
    } finally { schedulePending.current = false; }

  };
  const run = async (action: () => Promise<unknown>) => {
    if (inFlight.current || schedulePending.current) return;
    inFlight.current = true;
    setBusy(true); setNotice('');
    try { await action(); } catch (error) { setNotice(error instanceof Error ? error.message : 'Could not save this change.'); }
    finally { inFlight.current = false; setBusy(false); }
  };
  return { notice, setNotice, busy, dialog, canEditDates, saveDates, run };
}
