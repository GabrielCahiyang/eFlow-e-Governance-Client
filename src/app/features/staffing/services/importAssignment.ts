import { phase2Request, jsonRequest } from '../../../shared/phase2Api';
import { invokeGeminiEdge, requestAiChat, readAiText, runWithAiProvider, type AiQueueUpdate } from '../../ai';
import { parseStaffRecommendations } from './staffingService';
import type { StaffingContext } from '../types';

export async function prepareImportAssignment(
  projectId: string,
  task: { title: string; description: string; requiredSkills?: string[]; subitems?: Array<{ title: string }> },
  plannedAssignments: Array<{ lead: string; contributors?: string[] }>,
  requestId: string,
  onQueueUpdate: (update: AiQueueUpdate) => void,
) {
  const subtaskTitles = Array.isArray(task.subitems)
    ? task.subitems.map((item) => item.title.trim()).filter(Boolean).slice(0, 10)
    : [];
  const requiredSkills = Array.isArray(task.requiredSkills)
    ? task.requiredSkills.map((skill) => skill.trim()).filter(Boolean).slice(0, 15)
    : [];
  const geminiDraftTask = {
    title: task.title,
    description: task.description,
    ...(requiredSkills.length ? { requiredSkills } : {}),
    ...(subtaskTitles.length ? { subitems: subtaskTitles } : {}),
  };
  const context = await runWithAiProvider({
    runGemini: () =>
      invokeGeminiEdge<StaffingContext>('staffing_context', {
        projectId,
        draftTask: geminiDraftTask,
        plannedAssignments,
        autoAssign: true,
      }),
    runLocal: () =>
      phase2Request<StaffingContext>(
        `staffing/project/${projectId}/context`,
        jsonRequest('POST', { title: task.title, description: task.description, plannedAssignments }),
      ),
  });
  if (!context.candidates.length) return null;
  const response = await requestAiChat(
    {
      model: 'qwen3.5:4b',
      messages: [{ role: 'user', content: 'Choose the best available lead and necessary contributors for this imported task.' }],
      workspace_staffing: {
        schemaVersion: 1,
        taskId: projectId,
        projectId,
        draftTask: geminiDraftTask,
        plannedAssignments,
        autoAssign: true,
      },
    },
    { requestId, onQueueUpdate },
  );
  const people = parseStaffRecommendations(
    readAiText(response).replace(/<think>[\s\S]*?<\/think>/gi, '').trim(),
    context,
  );
  return { lead: people[0].userId, people: people.map((person) => person.userId) };
}
