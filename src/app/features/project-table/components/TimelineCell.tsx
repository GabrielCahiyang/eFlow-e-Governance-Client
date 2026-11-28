import { readableUiError } from '../../../shared/userFacingError';
import { formatManilaDate } from '../../../shared/calendarDisplay';
import {DeadlineBadge} from '../../../components/ui/DeadlineBadge';
import { useEffect, useRef, useState } from 'react';
import { Calendar } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '../../../components/ui/popover';
import { FormField, TextInput } from '../../../components/ui/FormField';
import { Button } from '../../../components/ui/button';
import { useToast } from '../../../components/ui/Toast';
import { fetchTaskDetailEditState, type Task, type TaskDetailEditState } from '../../tasks';
import type { WorkspaceTaskPatch } from '../types';
import { timelineDraft, timelinePatch, timelineError, todayDate } from '../planningDraft';
import { usePlanningEditor } from '../hooks/usePlanningEditor';

export function TimelineCell({ task, disabled, projectStartDate, projectTargetDate, save }: { task: Task; disabled: boolean; projectStartDate?: string; projectTargetDate?: string; save: (patch: WorkspaceTaskPatch) => Promise<void> }) {
  const { toast } = useToast();
  const trigger = useRef<HTMLButtonElement>(null);
  const focusAfterSave = useRef(false);
  const editor = usePlanningEditor(() => timelineDraft(task), 'Task timeline: ' + task.title, { closeOnSuccess: true });
  const [editState,setEditState]=useState<TaskDetailEditState|null>(null),[policyError,setPolicyError]=useState(''),[policyLoading,setPolicyLoading]=useState(false),[changeReason,setChangeReason]=useState('');
  useEffect(()=>{if(!editor.open)return;let active=true;setEditState(null);setPolicyError('');setChangeReason('');setPolicyLoading(true);void fetchTaskDetailEditState(task.id).then(value=>{if(active)setEditState(value);}).catch(reason=>{if(active)setPolicyError(readableUiError(reason, "Task editing access could not be verified.", 'write'));}).finally(()=>{if(active)setPolicyLoading(false);});return()=>{active=false;};},[editor.open,task.id]);
  const policyReady=!policyLoading&&!policyError&&!!editState,canPlan=policyReady&&!!editState?.details&&!!editState.planning,canChangeDue=policyReady&&!!editState?.details&&!!editState.due;
  const projectStart = projectStartDate?.slice(0, 10) || '';
  const projectEnd = projectTargetDate?.slice(0, 10) || '';
  const projectBounds = { start: projectStart, end: projectEnd };
  const today = todayDate();
  const minimumStart = projectStart && projectStart > today ? projectStart : today;
  const maxStart = editor.draft.end && (!projectEnd || editor.draft.end < projectEnd) ? editor.draft.end : projectEnd || undefined;
  const minEnd = editor.draft.start > minimumStart ? editor.draft.start : minimumStart;
  const due = task.deadline || task.dueDate || '', date = timelineDraft(task).end;
  const needsDate = !date && !due.trim() && !['completed', 'cancelled'].includes(task.status);
  const validation = editor.dirty ? timelineError(task, editor.draft, undefined, projectBounds) : undefined;
  const text = date ? formatManilaDate(date, date) : due ? formatManilaDate(due, due) : 'Set dates';
  const startText = task.startDate ? formatManilaDate(task.startDate.slice(0, 10), task.startDate) : '';
  return <Popover open={editor.open} onOpenChange={editor.onOpenChange}>
    <PopoverTrigger asChild><button ref={trigger} className={needsDate ? 'pt-date pt-date--required' : 'pt-date'} disabled={disabled} title={needsDate ? 'Set a due date in this column. Tasks without a due date will not be shown to the assigned leader.' : `${startText ? startText + ' → ' : ''}${text}`} aria-label={'Edit dates for ' + task.title}><Calendar size={14}/><span className="pt-date-label"><span>{startText ? startText+' → ' : ''}{text}</span>{date ? <DeadlineBadge value={date} status={task.status} showDate={false}/> : needsDate ? <span className="pt-date-required-hint">{disabled ? 'Date required' : 'Required · hidden from lead'}</span> : null}
</span></button></PopoverTrigger>
    <PopoverContent className="eflow-workspace-popover pt-planning-editor pt-timeline-editor" aria-label={'Task timeline for ' + task.title} align="start" sticky="always" collisionPadding={12} onInteractOutside={event => { if (editor.pending) event.preventDefault(); }} onEscapeKeyDown={event => { if (editor.pending) event.preventDefault(); }} onCloseAutoFocus={event => {
      if (!focusAfterSave.current) return;
      focusAfterSave.current = false;
      event.preventDefault();
      requestAnimationFrame(() => { if (trigger.current?.isConnected) trigger.current.focus(); });
    }}>
      <form noValidate className="pt-planning-form" onSubmit={event => { event.preventDefault(); if (!disabled&&policyReady) void editor.submit(async draft => {
        if(validation)throw new Error(validation);
        const changedDue=draft.end!==timelineDraft(task).end;
        if(editState?.started){if(draft.start!==(task.startDate||''))throw new Error('Start dates and planning definitions are locked after work starts.');if(changedDue&&!canChangeDue)throw new Error('Only the supervising Lead or authorized Office Head can reschedule this task.');if(changedDue&&(!changeReason.trim()||changeReason.trim().length>1000))throw new Error('Enter a due-date change reason (1–1,000 characters).');if(changedDue)await save({deadline:draft.end,change_reason:changeReason.trim()});}
        else await save(timelinePatch(task,draft,undefined,projectBounds));
        focusAfterSave.current = true;
        toast('Dates saved.', 'success');
      }, 'Dates saved.'); }}>
        <strong>Task timeline</strong><p>Updating task dates automatically updates the project timeline.</p>
        {needsDate && <div className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 text-xs text-amber-950">Set a due date for this task. Until a date is set, it will not be shown to the assigned leader.</div>}
        {policyLoading&&<p role="status">Checking current task editing access…</p>}{policyError&&<p role="alert">{policyError} Editing is unavailable until access can be verified.</p>}{editState?.started&&<p role="status">Work is already in progress. Start date and prerequisites cannot be changed. Due-date changes require supervising authority and a reason.</p>}
        {editor.notice && <p role="status">{editor.notice}</p>}
        <FormField label="Start date"><TextInput type="date" min={minimumStart} max={maxStart} value={editor.draft.start} disabled={disabled || editor.pending || !canPlan} onChange={event => editor.setDraft({ ...editor.draft, start: event.target.value })}/></FormField>
        <FormField label="Due date" error={validation || (editor.error ? editor.error + ' Retry with Save dates.' : undefined)}><TextInput type="date" min={minEnd} max={projectEnd || undefined} value={editor.draft.end} disabled={disabled || editor.pending || !canChangeDue} onChange={event => editor.setDraft({ ...editor.draft, end: event.target.value })}/></FormField>
        {editState?.started&&canChangeDue&&editor.draft.end!==timelineDraft(task).end&&<FormField label="Reason for due-date change"><TextInput value={changeReason} maxLength={1000} required disabled={disabled||editor.pending} onChange={event=>setChangeReason(event.target.value)}/></FormField>}
        <Button type="submit" pending={editor.pending} disabled={disabled || !policyReady || !editor.dirty || !!validation}>Save dates</Button>
      </form>
    </PopoverContent>
  </Popover>;
}
