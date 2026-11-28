import { useState } from 'react';
import { Button } from '@vibe/core';
import { useToast } from '../../../components/ui/Toast';
import { readableUiError } from '../../../shared/userFacingError';
import { useProjectGroups } from '../hooks/useProjectGroups';
import { CreateWorkDialog } from './CreateWorkDialog';
import { requestNavigation } from '../../../shared/navigationGuard';

/** Every layout creates the same canonical task, in a chosen table group. */
export function ProjectTaskCreateAction({ projectId }: { projectId: string }) {
  const { toast } = useToast();
  const { groups, loading, error, refresh } = useProjectGroups(projectId);
  const [open, setOpen] = useState<'task' | 'group'>();
  const refreshGroups = () => {
    void refresh().catch(reason => {
      toast(readableUiError(reason, 'Could not refresh project groups.', 'read'), 'error');
    });
  };
  return <div className="eflow-project-task-create">
    <Button size="small" disabled={loading || !!error} onClick={() => { void requestNavigation(() => setOpen(groups.length ? 'task' : 'group')); }}>{loading ? 'Loading groups…' : groups.length ? '+ Task' : '+ First group'}</Button>
    {!loading && !error && !groups.length && <span>Create a group first, then add your tasks.</span>}
    {error && <span role="alert">{error} <Button kind="tertiary" size="small" onClick={refreshGroups}>Retry groups</Button></span>}
    {open && <CreateWorkDialog kind={open} projectId={projectId} groups={groups} onClose={() => setOpen(undefined)} onCreated={refreshGroups}/ >}
  </div>;
}
