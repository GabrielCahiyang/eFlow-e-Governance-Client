import { readableUiError } from '../../../shared/userFacingError';
import { useId, useState, type FormEvent } from 'react';
import { Pencil, Plus, RotateCcw } from 'lucide-react';
import { BoundedTextInput } from '../../../components/ui/BoundedInput';
import { Button } from '../../../components/ui/button';
import { FeatureDialog } from '../../../components/ui/FeatureDialog';
import { FeedbackState } from '../../../components/ui/FeedbackState';
import { StatusPill, WorkspaceHeader } from '../../../components/ui/workspace';
import { WorkspaceTooltip } from '../../../components/ui/workspace/WorkspaceTooltip';
import { INPUT_LIMITS } from '../../../shared/inputLimits';
import { builtInStatuses, useWorkStatuses, type StatusDefinition, type StatusScope } from '../../work-status';
import './statusMaintenance.css';

const scopeLabels: Record<StatusScope, string> = {
  builtin: 'Built-in', both: 'Tasks and subtasks', task: 'Tasks', subtask: 'Subtasks',
};

export function StatusMaintenance({ embedded = false }: { embedded?: boolean }) {
  const catalog = useWorkStatuses();
  const [draft, setDraft] = useState<StatusDefinition | null>(null);
  const [creatingCustom, setCreatingCustom] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [labelTouched, setLabelTouched] = useState(false);
  const [labelDirty, setLabelDirty] = useState(false);
  const statusNameId = useId();
  const builtIn = Object.entries(builtInStatuses).map(([id, label], index): StatusDefinition =>
    catalog.definitions.find(item => item.id === id) ??
      { id, label, color: null, position: (index + 1) * 10, scope: 'builtin', retired: false });
  const custom = catalog.definitions.filter(item => item.scope !== 'builtin');

  function edit(item: StatusDefinition) {
    setError('');
    setNotice('');
    setLabelTouched(false);
    setLabelDirty(false);
    setCreatingCustom(false);
    setDraft(item);
  }

  function createCustom() {
    setError('');
    setNotice('');
    setLabelTouched(false);
    setLabelDirty(false);
    setCreatingCustom(true);
    setDraft({
      id: crypto.randomUUID(),
      label: '',
      color: null,
      position: Math.min(999, (custom.length + 1) * 10 + 100),
      scope: 'both',
      retired: false,
    });
  }

  function closeDraft() {
    if (busy) return;
    setError('');
    setLabelTouched(false);
    setLabelDirty(false);
    setCreatingCustom(false);
    setDraft(null);
  }

  const cleanedDraftLabel = draft ? draft.label.trim().replace(/\s+/g, ' ') : '';
  const isDuplicateDraftLabel = Boolean(
    draft &&
      !draft.retired &&
      cleanedDraftLabel &&
      [...builtIn, ...custom].some(
        item =>
          item.id !== draft.id &&
          !item.retired &&
          item.label.trim().replace(/\s+/g, ' ').toLowerCase() === cleanedDraftLabel.toLowerCase(),
      ),
  );
  const rawNameIssue = !draft
    ? ''
    : !cleanedDraftLabel
      ? 'Status name is required.'
      : cleanedDraftLabel.length < 2
        ? 'Status name must be at least 2 characters.'
        : cleanedDraftLabel.length > INPUT_LIMITS.CODE
          ? `Status name must be at most ${INPUT_LIMITS.CODE} characters.`
          : isDuplicateDraftLabel
            ? 'That status name is already in use.'
            : '';
  const visibleNameError = labelTouched || labelDirty ? rawNameIssue : '';

  async function persistDefinition(next: StatusDefinition, successNotice: string, fallbackError: string) {
    if (busy) return;
    const normalizedNextLabel = next.label.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!next.retired && [...builtIn, ...custom].some(item =>
      item.id !== next.id &&
      !item.retired &&
      item.label.trim().replace(/\s+/g, ' ').toLowerCase() === normalizedNextLabel)) {
      return setError('That status name is already in use.');
    }
    setBusy(true);
    setError('');
    try {
      await catalog.save(next);
      setDraft(null);
      setCreatingCustom(false);
      setLabelTouched(false);
      setLabelDirty(false);
      setNotice(successNotice);
    } catch (reason) {
      setError(readableUiError(reason, fallbackError, 'write'));
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || busy) return;
    setLabelTouched(true);
    if (rawNameIssue) return;
    await persistDefinition(
      { ...draft, label: cleanedDraftLabel },
      creatingCustom ? `Created custom status “${cleanedDraftLabel}”.` : 'Status updated.',
      'Could not save this status.',
    );
  }

  async function restoreDefault() {
    if (!draft || draft.scope !== 'builtin' || busy) return;
    const defaultLabel = builtInStatuses[draft.id as keyof typeof builtInStatuses];
    if (!defaultLabel) return;
    await persistDefinition(
      { ...draft, label: defaultLabel, color: null, retired: false },
      `Restored “${defaultLabel}” to default.`,
      'Could not restore the default status.',
    );
  }

  const defaultBuiltInLabel = draft?.scope === 'builtin'
    ? builtInStatuses[draft.id as keyof typeof builtInStatuses]
    : undefined;
  const savedBuiltIn = draft?.scope === 'builtin'
    ? builtIn.find(item => item.id === draft.id)
    : undefined;
  const canRestoreBuiltInDefault = Boolean(
    draft && defaultBuiltInLabel && (
      draft.label.trim().replace(/\s+/g, ' ') !== defaultBuiltInLabel
      || Boolean(draft.color)
      || (savedBuiltIn ? savedBuiltIn.label !== defaultBuiltInLabel || Boolean(savedBuiltIn.color) : false)
    ),
  );
  const savedExistingLabel = draft && !creatingCustom
    ? [...builtIn, ...custom].find(item => item.id === draft.id)?.label ?? draft.label
    : '';
  const dialogTitle = creatingCustom
    ? 'Create custom status'
    : `Edit “${savedExistingLabel || draft?.label || 'status'}”`;

  const addCustomButton = (
    <Button type="button" disabled={!catalog.ready || busy} onClick={createCustom}>
      <Plus size={15} aria-hidden="true" /> Add custom status
    </Button>
  );

  function table(items: StatusDefinition[]) {
    return (
      <div className="status-maintenance-table">
        <table>
          <thead>
            <tr>
              <th scope="col">Label</th>
              <th scope="col">Applies to</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {[...items].sort((a, b) => a.position - b.position || a.label.localeCompare(b.label)).map(item => (
              <tr key={item.id}>
                <td>
                  <span className="status-maintenance-swatch" aria-hidden="true" style={{ backgroundColor: item.color ?? undefined }} />
                  <span className="font-medium text-[var(--eflow-text)]">{item.label}</span>
                  {item.scope === 'builtin' && item.label !== builtInStatuses[item.id as keyof typeof builtInStatuses] && (
                    <small>Default: {builtInStatuses[item.id as keyof typeof builtInStatuses]}</small>
                  )}
                  {item.retired && (
                    <span className="ml-2 inline-flex align-middle">
                      <StatusPill label="Retired" tone="neutral" />
                    </span>
                  )}
                </td>
                <td>{item.scope === 'builtin' ? (['planning', 'active', 'on_hold'].includes(item.id) ? 'Projects' : ['completed', 'archived'].includes(item.id) ? 'Work & projects' : 'Work') : scopeLabels[item.scope]}</td>
                <td>
                  <Button type="button" variant="outline" size="sm" aria-label={`Edit ${item.label}`} disabled={busy} onClick={() => edit(item)}>
                    <Pencil size={13} aria-hidden="true" /> Edit
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <section className="status-maintenance">
      {!embedded ? (
        <WorkspaceHeader
          title="Status Maintenance"
          description="Customize the status labels and colors teams see on tasks, subtasks, and projects. All changes are audited."
          actions={addCustomButton}
        />
      ) : (
        <div className="eflow-admin-subsection-header">
          <div>
            <h2>Work statuses</h2>
            <p className="eflow-admin-copy">
              Customize status names and badge colors across tasks, subtasks, and projects. Review and completion workflows stay unchanged, and all edits are recorded in Account Audit.
            </p>
          </div>
          {addCustomButton}
        </div>
      )}
      {catalog.error && <FeedbackState tone="error" title="Could not load statuses">{catalog.error}</FeedbackState>}
      {!catalog.ready && !catalog.error && (
        <div role="status" className="eflow-admin-card animate-pulse text-sm text-[var(--eflow-text-muted)]">
          Loading statuses…
        </div>
      )}
      {notice && <FeedbackState tone="success" title="Saved">{notice}</FeedbackState>}
      {catalog.ready && (
        <>
          <section className="eflow-admin-card space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3>Core workflow statuses</h3>
                <p className="eflow-admin-copy">Rename core statuses or customize their colors without changing approval steps.</p>
              </div>
              <StatusPill label="Changes audited" tone="info" />
            </div>
            {table(builtIn)}
          </section>

          <section className="eflow-admin-card space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3>Custom progress labels ({custom.length})</h3>
                <p className="eflow-admin-copy">
                  Optional labels staff can pick while tasks or subtasks are in progress. Retired labels stay visible on existing work.
                </p>
              </div>
            </div>
            {custom.length > 0 ? (
              table(custom)
            ) : (
              <div className="rounded-lg border border-dashed border-[var(--eflow-border)] px-4 py-6 text-center text-sm text-[var(--eflow-text-muted)]">
                No custom progress labels yet. Use Add custom status above to create one.
              </div>
            )}
          </section>
        </>
      )}
      {draft && (
        <FeatureDialog
          title={dialogTitle}
          description={
            creatingCustom
              ? 'Create an optional in-progress label for tasks or subtasks. Changes are recorded in Account Audit.'
              : 'Edit the status name and badge color, or restore a built-in status to its default settings. Changes are recorded in Account Audit.'
          }
          onClose={closeDraft}
          preventClose={busy}
          contentClassName="max-w-lg"
        >
          <form className="status-maintenance-dialog-form" noValidate onSubmit={save}>
            <div className="status-maintenance-dialog-header">
              <h2>{dialogTitle}</h2>
              {draft.scope === 'builtin' && defaultBuiltInLabel ? (
                <StatusPill label={`Built-in · ${defaultBuiltInLabel}`} tone="info" />
              ) : (
                <StatusPill label="Custom · In progress" tone="neutral" />
              )}
            </div>
            <div className="status-maintenance-fields">
              <div className="grid gap-1">
                <div className="flex items-center gap-0.5">
                  <label htmlFor={statusNameId}>Status name</label>
                  <span className="text-[var(--eflow-negative-text)]" aria-hidden="true">*</span>
                </div>
                <BoundedTextInput
                  id={statusNameId}
                  maxLength={INPUT_LIMITS.CODE}
                  value={draft.label}
                  disabled={busy}
                  aria-required
                  error={visibleNameError || undefined}
                  onBlur={() => setLabelTouched(true)}
                  onChange={event => {
                    setLabelDirty(true);
                    if (error) setError('');
                    setDraft({ ...draft, label: event.target.value });
                  }}
                  className="w-full"
                />
              </div>
              <label>
                Badge color
                <input
                  type="color"
                  value={draft.color || '#0c6f6b'}
                  disabled={busy}
                  onChange={event => setDraft({ ...draft, color: event.target.value })}
                />
              </label>
              {draft.scope !== 'builtin' && (
                <label>
                  Applies to
                  <select
                    value={draft.scope}
                    disabled={busy}
                    onChange={event => setDraft({ ...draft, scope: event.target.value as StatusScope })}
                  >
                    <option value="both">Tasks and subtasks</option>
                    <option value="task">Tasks only</option>
                    <option value="subtask">Subtasks only</option>
                  </select>
                </label>
              )}
            </div>
            {draft.scope !== 'builtin' && !creatingCustom && (
              <label className="status-maintenance-retire">
                <input
                  type="checkbox"
                  checked={draft.retired}
                  disabled={busy}
                  onChange={event => setDraft({ ...draft, retired: event.target.checked })}
                />
                <span>Hide from new items (keeps label visible on existing work)</span>
              </label>
            )}
            {error && !visibleNameError && <FeedbackState tone="error" title="Check status details">{error}</FeedbackState>}
            <div className="status-maintenance-dialog-footer">
              <div className="status-maintenance-dialog-reset">
                {canRestoreBuiltInDefault && (
                  <WorkspaceTooltip
                    content={
                      busy
                        ? ''
                        : `Restores this built-in status name to “${defaultBuiltInLabel}” and resets its badge color to default.`
                    }
                    disabled={busy}
                  >
                    <span className="inline-flex">
                      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void restoreDefault()}>
                        <RotateCcw size={13} aria-hidden="true" /> Back to default
                      </Button>
                    </span>
                  </WorkspaceTooltip>
                )}
                {draft.color && (
                  <WorkspaceTooltip
                    content={busy ? '' : 'Clears the custom badge color and restores the default status color.'}
                    disabled={busy}
                  >
                    <span className="inline-flex">
                      <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setDraft({ ...draft, color: null })}>
                        Reset color
                      </Button>
                    </span>
                  </WorkspaceTooltip>
                )}
              </div>
              <div className="status-maintenance-actions">
                <Button type="button" variant="outline" disabled={busy} onClick={closeDraft}>
                  Cancel
                </Button>
                <WorkspaceTooltip
                  content={busy ? '' : rawNameIssue}
                  disabled={busy || !rawNameIssue}
                >
                  <span className="inline-flex">
                    <Button type="submit" disabled={busy || Boolean(rawNameIssue)}>
                      {busy ? 'Saving…' : 'Save status'}
                    </Button>
                  </span>
                </WorkspaceTooltip>
              </div>
            </div>
          </form>
        </FeatureDialog>
      )}
    </section>
  );
}
