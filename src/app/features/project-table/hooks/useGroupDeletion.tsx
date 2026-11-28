import { readableUiError } from '../../../shared/userFacingError';
import { useRef, useState } from 'react';
import { useConfirmation } from '../../../components/ui/useConfirmation';
import { useToast } from '../../../components/ui/Toast';
import { useNavigationBlocker } from '../../../shared/navigationGuard';
import { deleteProjectGroup } from '../services/workspaceService';
import type { ProjectGroup } from '../types';

export function useGroupDeletion(group: ProjectGroup, refresh: () => Promise<void>, taskCount = 0, subitemCount = 0) {
  const { toast } = useToast();
  const { confirm, dialog } = useConfirmation();
  const [error, setError] = useState(''), [refreshFailed, setRefreshFailed] = useState(false), [busy, setBusy] = useState(false);
  const pending = useRef(false), trigger = useRef<HTMLButtonElement>(null);
  useNavigationBlocker({ label: `Deleting group ${group.title}`, dirty: false, pending: busy, pendingCheck: () => pending.current, onDiscard: () => {} });
  const retryRefresh = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true);
    try { await refresh(); setRefreshFailed(false); setError(''); }
    catch (caught) { setError('Group deleted, but could not refresh: ' + (caught instanceof Error ? caught.message : 'Please reload.')); }
    finally { pending.current = false; setBusy(false); }
  };
  const remove = async () => {
    if (pending.current || refreshFailed) return;
    // Let the menu release its focus scope before opening the confirmation.
    await new Promise<void>(resolve => requestAnimationFrame(() => { trigger.current?.focus(); resolve(); }));
    const description = taskCount
      ? `Remove this group and its ${taskCount} unstarted task${taskCount === 1 ? '' : 's'} from the project table? Their subtasks will be removed with them. Previous history is kept.`
      : 'This empty group will be removed from the project table. No tasks or task history will be deleted.';
    if (!await confirm({ title: `Delete ${group.title}?`, description, danger: true, actionLabel: 'Delete group', impact: (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-[var(--eflow-text)]">Group: {group.title}</span>
        <span className="sr-only">{taskCount} task{taskCount === 1 ? '' : 's'} · {subitemCount} subtask{subitemCount === 1 ? '' : 's'}</span>
        <span aria-hidden="true" className="flex flex-wrap items-center gap-1.5 text-[12px]">
          <span className="rounded-full border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-2.5 py-0.5 font-medium">{taskCount} task{taskCount === 1 ? '' : 's'}</span>
          <span className="rounded-full border border-[var(--eflow-border)] bg-[var(--eflow-surface)] px-2.5 py-0.5 font-medium">{subitemCount} subtask{subitemCount === 1 ? '' : 's'}</span>
        </span>
      </div>
    ) })) return;
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try {
      await deleteProjectGroup(group.id);
      setRefreshFailed(true);
      try { await refresh(); setRefreshFailed(false); toast('Group deleted.', 'success'); }
      catch (caught) { setError('Group deleted, but could not refresh: ' + (caught instanceof Error ? caught.message : 'Please reload.')); }
    } catch (caught) { setError(readableUiError(caught, "Could not delete this group.", 'write')); }
    finally { pending.current = false; setBusy(false); }
  };
  return { trigger, dialog, error, busy, refreshFailed, remove, retryRefresh };
}
