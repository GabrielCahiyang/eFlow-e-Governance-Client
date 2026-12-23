import { readableUiError } from "../../shared/userFacingError";
import { WorkspaceTooltip } from "../ui/workspace/WorkspaceTooltip";
import { attachmentError, EVIDENCE_ACCEPT } from '../../shared/fileValidation';
import { compressImageFiles, needsImageCompression } from '../../shared/imageCompression';
import { useExplicitDraft } from '../../shared/useExplicitDraft';
import { useState } from "react";
import { CircleAlert, Paperclip, Send, X } from "lucide-react";
import { useAuth } from "../../contexts/AuthContext";
import {
  submitTaskForReview,
  type Task,
} from "../../services/taskService";
import { useToast } from "../ui/Toast";
import {
  getTaskSubmissionReadiness,
  type SubtaskReadinessRecord,
} from "../../features/tasks/selectors/submissionReadiness";

export function SubmitForReviewForm({
  task,
  subtasks = [],
  onSubmitted,
}: {
  task: Task;
  subtasks?: SubtaskReadinessRecord[];
  onSubmitted?: () => void;
}) {
  const { user, userProfile } = useAuth();
  const { toast } = useToast();
  const [note, setNote] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [compressingFiles, setCompressingFiles] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const draftGuard = useExplicitDraft('Task evidence submission', !!note.trim() || files.length > 0, submitting, () => { setNote(''); setFiles([]); });
  const readiness = getTaskSubmissionReadiness(task, subtasks);

  const submit = async () => {
    if (draftGuard.pendingRef.current) return;
    if (!user?.id) {
      toast("You must be signed in.", "error");
      return;
    }
    if (!readiness.ready) {
      toast(
        "Complete every subtask before submitting this task for review.",
        "error",
      );
      return;
    }
    const issue = attachmentError(files);
    if (issue || note.length > 5000) { toast(issue || 'Completion note must be 5,000 characters or fewer.', 'error'); return; }
    if (!note.trim()) {
      toast("Add a completion note for the reviewer.", "error");
      return;
    }

    draftGuard.pendingRef.current = true;
    setSubmitting(true);
    try {
      await submitTaskForReview(task.id, {
        note,
        attachments: files,
        submitterId: user.id,
        submitterName:
          userProfile?.full_name || user.email || "Member",
      });
      toast("Task submitted for review.", "success");
      setNote(""); setFiles([]); draftGuard.markClean();
      onSubmitted?.();
    } catch (error) {
      toast(
        readableUiError(error, "We couldn't submit this task for review. Check its current status before submitting again.", "write"),
        "error",
      );
    } finally {
      draftGuard.pendingRef.current = false;
      setSubmitting(false);
    }
  };

  if (!readiness.ready) {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-4">
        <div className="flex items-start gap-2.5">
          <CircleAlert size={16} className="mt-0.5 shrink-0 text-amber-600" />
          <div>
            <div className="text-[12px] font-medium text-amber-950">
              Complete the subtasks first
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-amber-800">
              {readiness.approvedSubtasks} of {readiness.totalSubtasks} subtasks complete. Complete all required steps before submitting the parent task.
            </p>
            {readiness.awaitingReviewSubtasks > 0 && (
              <div className="mt-2 inline-flex rounded-full border border-amber-200 bg-white/80 px-2 py-1 text-[10.5px] font-medium text-amber-800">
                {readiness.awaitingReviewSubtasks} ready for direct completion
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <fieldset disabled={submitting} className="min-w-0 rounded-xl border border-blue-200 bg-blue-50/50 p-4">
      <div className="text-[12px] font-medium text-blue-900">
        Ready for review?
      </div>
      <p className="mt-0.5 text-[11px] text-blue-700">
        Add a completion note and attach any supporting files you want the reviewer to see.
      </p>

      <textarea
        aria-label="Task completion note"
        disabled={submitting}
        maxLength={5000}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        rows={3}
        placeholder="Summarize the result, completed work, and anything the reviewer should check…"
        className="mt-3 w-full resize-none rounded-lg border border-blue-200 bg-white px-3 py-2 text-[12px] text-neutral-800 outline-none focus:border-blue-400"
      />

      {files.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {files.map((file, index) => (
            <span
              key={`${file.name}-${index}`}
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-blue-200 bg-white px-2 py-1 text-[10.5px] text-blue-800"
            >
              <Paperclip size={11} />
              <span className="max-w-[220px] truncate">{file.name}</span>
              <WorkspaceTooltip content="Remove attachment"><button
                type="button"
                onClick={() =>
                  setFiles((current) =>
                    current.filter((_, fileIndex) => fileIndex !== index),
                  )
                }
                aria-label={`Remove ${file.name}`}
              >
                <X size={11} />
              </button></WorkspaceTooltip>
            </span>
          ))}
        </div>
      )}

      <div className="mt-3 flex items-center justify-between gap-3">
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-blue-800">
          <Paperclip size={13} />
          Add evidence (optional)
          <input
            type="file" accept={EVIDENCE_ACCEPT}
            multiple
            className="hidden"
            onChange={event => {
              const chosen = Array.from(event.target.files || []);
              event.target.value = '';
              if (!chosen.some((file) => needsImageCompression(file, 'evidence'))) {
                const issue = attachmentError(chosen);
                if (issue) toast(issue, 'error'); else setFiles(chosen);
                return;
              }
              setCompressingFiles(true);
              void compressImageFiles(chosen, 'evidence')
                .then((prepared) => {
                  const issue = attachmentError(prepared);
                  if (issue) toast(issue, 'error'); else setFiles(prepared);
                })
                .finally(() => setCompressingFiles(false));
            }}
          />
        </label>
        <button
          type="button"
          onClick={submit}
          disabled={submitting || compressingFiles}
          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3 py-2 text-[11.5px] font-medium text-white hover:bg-blue-800 disabled:opacity-50"
        >
          <Send size={13} />
          {compressingFiles ? "Optimizing…" : submitting ? "Submitting…" : "Submit for review"}
        </button>
      </div>
    </fieldset>
  );
}
