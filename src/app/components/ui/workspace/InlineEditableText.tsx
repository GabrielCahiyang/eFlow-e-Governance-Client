import { readableUiError } from '../../../shared/userFacingError';
import { useEffect, useId, useRef, useState } from "react";
import { useNavigationBlocker } from '../../../shared/navigationGuard';
export function InlineEditableText({value, onSave, label, disabled = false, maxLength = 200, revision}: {value: string; onSave: (value: string) => Promise<void> | void; label: string; disabled?: boolean; maxLength?: number; revision?: string|number}) {
  const [editing,setEditing] = useState(false), [draft,setDraft] = useState(value), [error,setError] = useState(""), [saving,setSaving] = useState(false);
  const openedRevision = useRef<string|number|undefined>(revision);
  const input = useRef<HTMLInputElement>(null), pending = useRef(false), cancelBlur = useRef(false), errorId = useId();
  useNavigationBlocker({label:`Unsaved ${label}`,dirty:editing && Boolean(error) && draft!==value,pending:saving,pendingCheck:()=>pending.current,onDiscard:()=>{cancelBlur.current=true;setDraft(value);setError('');setEditing(false);}});
  useEffect(() => { if (!editing) setDraft(value); }, [editing,value]);
  useEffect(() => { if(editing) { input.current?.focus(); input.current?.select(); } }, [editing]);
  const save = async () => {
    if (cancelBlur.current) { cancelBlur.current=false; return; }
    if (pending.current || disabled) return;
    if(openedRevision.current!==revision){setError("Project updated elsewhere; cancel this edit to review the latest value before saving.");return;}
    const next=draft.trim();
    if (!next) {setError("Enter a value."); input.current?.focus(); return;}
    if (next===value) {setEditing(false);return;}
    pending.current=true;setSaving(true);setError("");
    try {await onSave(next);setEditing(false);} catch(err) {setError(readableUiError(err, "Unable to save.", 'write'));input.current?.focus();}
    finally {pending.current=false;setSaving(false);}
  };
  if (!editing) return <button type="button" className="eflow-inline-text" aria-label={`Edit ${label}`} disabled={disabled} onClick={() => {cancelBlur.current=false;openedRevision.current=revision;setDraft(value);setError("");setEditing(true);}}>{value}</button>;
  return <span className="eflow-inline-editor" aria-busy={saving || undefined}><input ref={input} aria-label={label} aria-invalid={!!error} aria-describedby={error ? errorId : undefined} value={draft} disabled={saving||disabled} maxLength={maxLength} onChange={e => setDraft(e.target.value)} onBlur={() => {void save();}} onKeyDown={e => {if(e.key==="Enter") {e.preventDefault();void save();} if(e.key==="Escape" && !pending.current) {e.preventDefault();cancelBlur.current=true;setDraft(value);setError("");setEditing(false);}}} />{saving ? <small role="status">Saving…</small> : error && <span id={errorId} role="alert">{error}</span>}</span>;
}
