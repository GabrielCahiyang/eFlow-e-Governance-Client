import { supabase } from "../../../../lib/supabase";
import {
  evictQueryDomain,
  invalidateQueryDomain,
  isDocumentVisible,
  loadWithQueryCache,
  readCachedQuery,
} from "../../../shared/queryCache";
import {readAllRows} from '../../../shared/readAllRows';
import {boundedReads} from '../../../shared/boundedReads';
import {registerAuthCacheReset} from '../../../shared/authCacheReset';
import {subscribeWorkChanges} from '../../../shared/workChanges';
import { rowToSubtask } from "../../subtasks";
import {buildSubtaskDisplayMetadata,mergeWorkDisplayMetadata,deduplicateWorkPersonIds,type WorkPerson} from '../../nested-work';
import type {
  TaskStatusFact,
  TeamWorkflowFacts,
  WorkflowEvidenceFact,
  WorkflowProgressFact,
  WorkflowSubmissionFact,
  WorkflowSubmissionStatus,
} from "../types";

const emptyFacts = (): TeamWorkflowFacts => ({
  subtasks: [],
  progress: [],
  submissions: [],
  statusHistory: [],
  evidence: [],
});

const toTime = (value: unknown): number | undefined => {
  if (!value) return undefined;
  const time = new Date(value as string).getTime();
  return Number.isFinite(time) ? time : undefined;
};

function toProgress(row: Record<string, unknown>, kind: "task" | "subtask"): WorkflowProgressFact {
  return {
    id: row.id as string,
    kind,
    taskId: row.task_id as string,
    subtaskId: kind === "subtask" ? row.subtask_id as string : undefined,
    authorId: row.author_id as string || undefined,
    authorName: row.author_name as string || "User",
    percentComplete: row.percent_complete == null ? undefined : Number(row.percent_complete),
    blockerCategory: row.blocker_category as string || undefined,
    blocker: row.blocker as string || undefined,
    nextStep: row.next_step as string || undefined,
    note: row.note as string || undefined,
    createdAt: toTime(row.created_at) || Date.now(),
  };
}

function toSubmission(row: Record<string, unknown>, kind: "task" | "subtask"): WorkflowSubmissionFact {
  return {
    id: row.id as string,
    kind,
    taskId: row.task_id as string,
    subtaskId: kind === "subtask" ? row.subtask_id as string : undefined,
    version: Number(row.version || 1),
    submitterId: row.submitter_id as string,
    submitterName: row.submitter_name as string || "User",
    reviewerId: row.reviewer_id as string || row.decided_by as string || undefined,
    decisionAuthorId: row.decided_by as string || undefined,
    decisionAuthorName: row.decided_by_name as string || undefined,
    status: row.status as WorkflowSubmissionStatus,
    feedback: row.decision_feedback as string || undefined,
    submittedAt: toTime(row.submitted_at) || Date.now(),
    decidedAt: toTime(row.decided_at),
  };
}

function toStatusFact(row: Record<string, unknown>): TaskStatusFact {
  return {
    id: row.id as string,
    taskId: row.task_id as string,
    fromStatus: row.from_status as string || undefined,
    toStatus: row.to_status as string,
    actorId: row.actor_id as string || undefined,
    actorName: row.actor_name as string || undefined,
    note: row.note as string || undefined,
    createdAt: toTime(row.created_at) || Date.now(),
  };
}

function toEvidence(row: Record<string, unknown>, kind: "task" | "subtask"): WorkflowEvidenceFact {
  return {
    id: row.id as string,
    kind,
    taskId: row.task_id as string,
    submissionId: row.submission_id as string || undefined,
    fileName: row.file_name as string || "Attachment",
    filePath: row.file_path as string || "",
    fileSize: Number(row.file_size || 0),
    mimeType: row.mime_type as string || "",
    createdAt: toTime(row.created_at) || Date.now(),
  };
}

const inFlightWorkflowFacts = new Map<string, Promise<TeamWorkflowFacts>>();
registerAuthCacheReset(() => inFlightWorkflowFacts.clear());

export function fetchTeamWorkflowFacts(taskIds: string[]): Promise<TeamWorkflowFacts> {
  const uniqueTaskIds = Array.from(new Set(taskIds.filter(Boolean)));
  if (uniqueTaskIds.length === 0) return Promise.resolve(emptyFacts());
  const scopeKey = uniqueTaskIds.slice().sort().join(",");
  const existing = inFlightWorkflowFacts.get(scopeKey);
  if (existing) return existing;

  const request = (async (): Promise<TeamWorkflowFacts> => {
    const tables=['subtasks','task_progress_updates','subtask_progress_updates','task_submissions','subtask_submissions','task_status_history','task_attachments','subtask_submission_attachments'];
    // Chunk identifiers as well as result pages to keep PostgREST URLs bounded.
    const sources=await boundedReads(tables.map(table=>async ()=>{
     const rows:Record<string,unknown>[]=[];
     for(let offset=0;offset<uniqueTaskIds.length;offset+=100)rows.push(...await readAllRows<Record<string,unknown>>((from,to)=>supabase.from(table).select('*',{count:'exact'}).in('task_id',uniqueTaskIds.slice(offset,offset+100)).order('id',{ascending:true}).range(from,to)));
     return {data:rows};
    }));
    const [subtasksResult,taskProgressResult,subtaskProgressResult,taskSubmissionResult,subtaskSubmissionResult,historyResult,taskEvidenceResult,subtaskEvidenceResult]=sources;

    const subtasks=subtasksResult.data.map(row=>rowToSubtask(row));
    const roots = new Set(uniqueTaskIds);
    const scoped=subtasks.filter(item=>roots.has(item.taskId));
    const personIds=deduplicateWorkPersonIds(scoped.flatMap(item=>[...(item.leadId?[item.leadId]:[]),...item.assignedToIds]));
    // Resolve only staffing IDs in authorized facts, through current profile RLS.
    // Missing permitted names use the shared display fallback; read errors remain errors.
    const people:WorkPerson[]=[];
    for(let offset=0;offset<personIds.length;offset+=100){
      const selected=personIds.slice(offset,offset+100);
      const profiles=await readAllRows<{id:string;full_name:string|null}>((from,to)=>supabase.from('profiles').select('id,full_name',{count:'exact'}).in('id',selected).order('id',{ascending:true}).range(from,to));
      for(const profile of profiles)if(selected.includes(profile.id)&&profile.full_name)people.push({id:profile.id,name:profile.full_name});
    }
    const grouped = new Map<string, typeof scoped>();
    for (const item of scoped) {
      const items = grouped.get(item.taskId) ?? [];
      items.push(item);
      grouped.set(item.taskId, items);
    }
    const metadata=new Map([...grouped].flatMap(([rootId, items])=>[...buildSubtaskDisplayMetadata(items,{rootId,people})]));

    return {
      subtasks: subtasks.map(item=>mergeWorkDisplayMetadata(item,metadata.get(item.id))),
      progress: [
        ...(taskProgressResult.data || []).map((row: Record<string, unknown>) => toProgress(row, "task")),
        ...(subtaskProgressResult.data || []).map((row: Record<string, unknown>) => toProgress(row, "subtask")),
      ].sort((a, b) => b.createdAt - a.createdAt),
      submissions: [
        ...(taskSubmissionResult.data || []).map((row: Record<string, unknown>) => toSubmission(row, "task")),
        ...(subtaskSubmissionResult.data || []).map((row: Record<string, unknown>) => toSubmission(row, "subtask")),
      ].sort((a, b) => b.submittedAt - a.submittedAt),
      statusHistory: (historyResult.data || []).map((row: Record<string, unknown>) => toStatusFact(row)),
      evidence: [
        ...(taskEvidenceResult.data || []).map((row: Record<string, unknown>) => toEvidence(row, "task")),
        ...(subtaskEvidenceResult.data || []).map((row: Record<string, unknown>) => toEvidence(row, "subtask")),
      ].sort((a, b) => b.createdAt - a.createdAt),
    };
  })().finally(() => {
    if (inFlightWorkflowFacts.get(scopeKey) === request) {
      inFlightWorkflowFacts.delete(scopeKey);
    }
  });
  inFlightWorkflowFacts.set(scopeKey, request);
  return request;
}

export function getTeamWorkflowFactsScopeKey(taskIds: string[]): string {
  return Array.from(new Set(taskIds.filter(Boolean))).sort().join(",");
}

export function getCachedTeamWorkflowFacts(taskIds: string[]): TeamWorkflowFacts | undefined {
  const scopeKey = getTeamWorkflowFactsScopeKey(taskIds);
  if (!scopeKey) return emptyFacts();
  return readCachedQuery<TeamWorkflowFacts>("team-workflow-facts", scopeKey).data;
}

export function warmTeamWorkflowFacts(taskIds: string[], forceRefresh = false) {
  const scope = getTeamWorkflowFactsScopeKey(taskIds);
  if (!scope) return Promise.resolve(emptyFacts());
  return loadWithQueryCache({
    domain: "team-workflow-facts",
    scope,
    forceRefresh,
    fetcher: () => fetchTeamWorkflowFacts(taskIds),
  });
}

export function subscribeToTeamWorkflowFacts(
  taskIds: string[],
  onChange: (facts: TeamWorkflowFacts) => void,
  onError: (message: string) => void,
): () => void {
  let disposed = false;
  let sequence = 0;
  let reloadTimer = 0;
  let loading = false;
  let queuedRefresh = false;
  const scopeKey = getTeamWorkflowFactsScopeKey(taskIds);

  const cached = getCachedTeamWorkflowFacts(taskIds);
  if (cached) {
    onChange(cached);
  }

  const load = async (forceRefresh = false) => {
    if (disposed) return;
    if (loading) {
      queuedRefresh = queuedRefresh || forceRefresh;
      return;
    }
    loading = true;
    const run = ++sequence;
    try {
      if (!scopeKey) {
        if (!disposed && run === sequence) onChange(emptyFacts());
        return;
      }
      const shouldForce = forceRefresh && !inFlightWorkflowFacts.has(scopeKey);
      if (shouldForce) {
        invalidateQueryDomain("team-workflow-facts", scopeKey);
      }
      const facts = await warmTeamWorkflowFacts(taskIds, shouldForce);
      if (!disposed && run === sequence) onChange(facts);
    } catch (error) {
      if (scopeKey) evictQueryDomain("team-workflow-facts", scopeKey);
      if (!disposed && run === sequence) onError(error instanceof Error ? error.message : "Unable to load team workflow analytics.");
    } finally {
      loading = false;
      if (!disposed && queuedRefresh) {
        queuedRefresh = false;
        void load(true);
      }
    }
  };
  const queueLoad = () => {
    window.clearTimeout(reloadTimer);
    reloadTimer = window.setTimeout(() => { void load(true); }, 120);
  };
  const pollWhenVisible = () => {
    if (isDocumentVisible()) queueLoad();
  };

  void load(false);
  // Refresh against current RLS even when an expired recipient receives no row event.
  const poll=window.setInterval(pollWhenVisible,15_000);
  window.addEventListener('focus',queueLoad);
  window.addEventListener('eflow-project-access-changed',queueLoad);
  const stopChanges = subscribeWorkChanges(queueLoad);

  return () => {
    disposed = true;
    stopChanges();
    window.clearTimeout(reloadTimer);
    window.clearInterval(poll);
    window.removeEventListener('focus',queueLoad);
    window.removeEventListener('eflow-project-access-changed',queueLoad);
  };
}
