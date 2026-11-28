import { readableUiError } from '../../../shared/userFacingError';
import { useRef, useState } from 'react';
import { Button } from '@vibe/core';
import { startScheduledSubtask } from '../services/subtaskWorkflowService';
import { useConfirmation } from '../../../components/ui/useConfirmation';
import { useToast } from '../../../components/ui/Toast';

export function SubitemStartPanel({ taskId, subtaskId, blockedReason, pending, recheck, onStarted }: {
  taskId: string;
  subtaskId: string;
  blockedReason: string | null;
  pending: boolean;
  recheck: () => Promise<void>;
  onStarted: () => Promise<void>;
}) {
  const { toast } = useToast();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [started, setStarted] = useState(false);
  const { confirm, dialog } = useConfirmation();
  const current = useRef({pending, blockedReason});
  current.current = {pending, blockedReason};

  async function start() {
    if (pending || blockedReason || inFlight.current || started) return;
    inFlight.current = true;
    setError('');
    try {
      const accepted = await confirm({title: 'Start work?', description: 'Start this subtask now? Its current access and prerequisites will be checked again.', actionLabel: 'Start work'});
      if (!accepted) return;
      if (current.current.pending || current.current.blockedReason) throw new Error(current.current.blockedReason || 'Work is refreshing. Check again before starting.');
      setBusy(true);
      await recheck();
      await startScheduledSubtask(taskId, subtaskId);
      setStarted(true);
      window.dispatchEvent(new CustomEvent('eflow:work-updated', { detail: { taskId } }));
      let refreshFailed = false;
      await onStarted().catch(() => {
        refreshFailed = true;
      });
      if (refreshFailed) {
        toast('Subtask started, but the view could not refresh.', 'warning');
      } else {
        toast('Subtask started.', 'success');
      }
    } catch (reason) {
      const message = readableUiError(reason, "Could not start this subtask. Try again.", 'write');
      setError(message);
      toast(message, 'error');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <div className="space-y-2">
    {dialog}
    {started ? <p role="status">Subtask started. Reload this work if the update form does not appear.</p>
      : blockedReason ? <p role="status">{blockedReason}</p>
      : (
        <Button disabled={pending || busy} onClick={() => void start()}>{busy ? 'Starting…' : 'Start work'}</Button>
      )}
    {error && <p role="alert">{error}</p>}
  </div>;
}
