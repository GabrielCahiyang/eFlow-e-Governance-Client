import { readAiText, requestLocalAiChatOnly } from "../../ai/services/aiGatewayService";
import { invokeGeminiEdge, runWithAiProvider } from "../../ai/services/geminiEdgeClient";
import type {
  GraphValidationIssue,
  WorkflowEdgeRecord,
  WorkflowLayoutDirection,
  WorkflowNodeRecord,
  WorkflowStaffMember,
} from "../types";
import {
  buildAllowedWorkflowRoles,
  buildWorkflowAiSystemPrompt,
  compileAndVerifyAiWorkflow,
  precheckWorkflowAiPrompt,
  stripThinkingAndParseJson,
  summarizeGraphForAi,
  type AiWorkflowCompiledResult,
  type AiWorkflowRawResponse,
  type WorkflowAiBudgetMonetaryLock,
} from "../engine/workflowAiCompiler";

export interface WorkflowAiChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface WorkflowAiBuildRequest {
  entityType: string;
  blueprintName: string;
  versionId: string;
  direction: WorkflowLayoutDirection;
  prompt: string;
  history: readonly WorkflowAiChatTurn[];
  assignableRoles: ReadonlyArray<{ key: string; label: string; description?: string }>;
  staff: readonly WorkflowStaffMember[];
  currentNodes: readonly WorkflowNodeRecord[];
  currentEdges: readonly WorkflowEdgeRecord[];
  budgetMonetaryLock?: WorkflowAiBudgetMonetaryLock;
  signal?: AbortSignal;
}

export interface WorkflowAiBuildOutcome {
  result: AiWorkflowCompiledResult;
  provider: "gemini" | "local" | "deterministic";
  modelLabel: string;
  cascadedFrom?: string;
  repaired: boolean;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new DOMException("The AI flow generation was cancelled.", "AbortError");
  }
}

function isIntentionalInvertedConfirmation(prompt: string): boolean {
  return /\b(?:yes|intentionally|confirm|keep)\b[\s\S]{0,60}\b(?:before|inverted|order)\b/i.test(
    prompt,
  );
}

/**
 * Orchestrates AI Approval Flow building across both Google Gemini API (Edge Function)
 * and Local AI Server fallback:
 * 1. Runs zero-cost client lexical/capability pre-checks immediately (saving Gemini RPD).
 * 2. Calls the active AI provider via runWithAiProvider.
 * 3. Runs ALL 13 deterministic verification gates (workflowAiCompiler, incl. Gate 13 Monetary Lock).
 * 4. Performs at most 1 bounded self-repair pass if validateWorkflowGraph reports a fixable error.
 */
export async function requestWorkflowAiBuild(
  req: WorkflowAiBuildRequest,
): Promise<WorkflowAiBuildOutcome> {
  throwIfAborted(req.signal);

  const validRoles = buildAllowedWorkflowRoles(
    req.entityType,
    req.assignableRoles,
    req.staff,
  );
  const roleLabels: Record<string, string> = {};
  for (const r of validRoles) roleLabels[r.key] = r.label;

  const conversationText = req.history.map((h) => h.content).join("\n");
  const allowInvertedHierarchy = isIntentionalInvertedConfirmation(req.prompt);

  // Fast local pre-check (Gates 1, 2, 4, 5) — instant feedback + zero wasted Gemini quota!
  const instantBlockers = precheckWorkflowAiPrompt({
    prompt: req.prompt,
    entityType: req.entityType,
    validRoles,
    hasConversationHistory: req.history.length > 0,
    conversationText,
    budgetMonetaryLock: req.budgetMonetaryLock,
  });
  if (instantBlockers.length > 0) {
    return {
      result: {
        status: "needs_clarification",
        mode: "replace",
        assistantMessage: instantBlockers[0].message,
        clarifications: instantBlockers,
        validRoles,
      },
      provider: "deterministic",
      modelLabel: "Deterministic Guard",
      repaired: false,
    };
  }

  const currentGraphSummary = summarizeGraphForAi(
    req.currentNodes,
    req.currentEdges,
    roleLabels,
  );
  const trimmedHistory = req.history.slice(-8).map((h) => ({
    role: h.role,
    content: h.content.slice(0, 1500),
  }));

  const callProviderOnce = async (
    repairErrors?: readonly GraphValidationIssue[],
  ): Promise<{
    raw: AiWorkflowRawResponse;
    provider: "gemini" | "local";
    modelLabel: string;
    cascadedFrom?: string;
  }> => {
    throwIfAborted(req.signal);

    return runWithAiProvider<{
      raw: AiWorkflowRawResponse;
      provider: "gemini" | "local";
      modelLabel: string;
      cascadedFrom?: string;
    }>({
      runGemini: async () => {
        const edgeRes = await invokeGeminiEdge<
          AiWorkflowRawResponse & {
            provider?: string;
            model?: string;
            modelDisplayName?: string;
            cascadedFrom?: string;
          }
        >(
          "workflow_ai_build",
          {
            entityType: req.entityType,
            blueprintName: req.blueprintName,
            prompt: req.prompt.trim(),
            history: trimmedHistory,
            currentGraphSummary,
            budgetMonetaryLock: req.budgetMonetaryLock
              ? {
                  locked: req.budgetMonetaryLock.locked,
                  fiscalYear: req.budgetMonetaryLock.fiscalYear,
                  officePettyCashCap: req.budgetMonetaryLock.officePettyCashCap,
                  perReceiptLimit: req.budgetMonetaryLock.perReceiptLimit,
                }
              : undefined,
            repairErrors: repairErrors?.map((e) => ({ code: e.code, message: e.message })),
          },
          { timeoutMs: 40_000, signal: req.signal },
        );
        throwIfAborted(req.signal);
        return {
          raw: {
            status: edgeRes.status === "ready" ? "ready" : "needs_clarification",
            mode: edgeRes.mode === "modify" ? "modify" : "replace",
            assistantMessage: String(edgeRes.assistantMessage || ""),
            extractedRoleMentions: Array.isArray(edgeRes.extractedRoleMentions)
              ? edgeRes.extractedRoleMentions
              : [],
            clarifications: Array.isArray(edgeRes.clarifications) ? edgeRes.clarifications : [],
            spec: edgeRes.spec ?? null,
          },
          provider: "gemini" as const,
          modelLabel: edgeRes.modelDisplayName || edgeRes.model || "Gemini AI",
          cascadedFrom: edgeRes.cascadedFrom,
        };
      },
      runLocal: async (ctx) => {
        const systemPrompt = buildWorkflowAiSystemPrompt({
          entityType: req.entityType,
          blueprintName: req.blueprintName,
          validRoles,
          currentGraphSummary,
          repairErrors,
          budgetMonetaryLock: req.budgetMonetaryLock,
        });

        const chatRes = await requestLocalAiChatOnly(
          {
            messages: [
              { role: "system", content: systemPrompt },
              ...trimmedHistory,
              { role: "user", content: req.prompt.trim() },
            ],
            stream: false,
          },
          {
            requestTimeoutMs: 60_000,
            maxWaitMs: 90_000,
          },
          Boolean(ctx?.fastFail),
        );
        throwIfAborted(req.signal);

        const rawText = readAiText(chatRes);
        const parsed = stripThinkingAndParseJson<AiWorkflowRawResponse>(rawText);
        if (!parsed || typeof parsed !== "object") {
          throw new Error(
            "Local AI returned a malformed workflow blueprint. Try rephrasing with explicit role names and steps.",
          );
        }

        return {
          raw: {
            status: parsed.status === "ready" ? "ready" : "needs_clarification",
            mode: parsed.mode === "modify" ? "modify" : "replace",
            assistantMessage: String(parsed.assistantMessage || ""),
            extractedRoleMentions: Array.isArray(parsed.extractedRoleMentions)
              ? parsed.extractedRoleMentions
              : [],
            clarifications: Array.isArray(parsed.clarifications) ? parsed.clarifications : [],
            spec: parsed.spec ?? null,
          },
          provider: "local" as const,
          modelLabel: chatRes.model || "Local AI",
        };
      },
    });
  };

  const firstAttempt = await callProviderOnce();
  throwIfAborted(req.signal);

  const compileOptions = {
    entityType: req.entityType,
    blueprintName: req.blueprintName,
    versionId: req.versionId,
    direction: req.direction,
    assignableRoles: req.assignableRoles,
    staff: req.staff,
    currentNodes: req.currentNodes,
    currentEdges: req.currentEdges,
    latestUserPrompt: req.prompt,
    conversationText,
    allowInvertedHierarchy,
    budgetMonetaryLock: req.budgetMonetaryLock,
  };

  let compiled = compileAndVerifyAiWorkflow(firstAttempt.raw, compileOptions);
  let finalProvider = firstAttempt.provider;
  let finalModelLabel = firstAttempt.modelLabel;
  let finalCascadedFrom = firstAttempt.cascadedFrom;
  let repaired = false;

  // Bounded 1-shot structural repair pass ONLY if validateWorkflowGraph reported repairable structural errors
  if (
    compiled.status === "needs_clarification" &&
    compiled.repairableErrors &&
    compiled.repairableErrors.length > 0
  ) {
    try {
      const repairAttempt = await callProviderOnce(compiled.repairableErrors);
      throwIfAborted(req.signal);
      const recompiled = compileAndVerifyAiWorkflow(repairAttempt.raw, compileOptions);
      if (recompiled.status === "ready") {
        compiled = recompiled;
        finalProvider = repairAttempt.provider;
        finalModelLabel = repairAttempt.modelLabel;
        finalCascadedFrom = repairAttempt.cascadedFrom;
        repaired = true;
      }
    } catch (repairErr) {
      if (repairErr instanceof DOMException && repairErr.name === "AbortError") {
        throw repairErr;
      }
      // Keep the clean deterministic refusal from pass 1 if repair failed
    }
  }

  return {
    result: compiled,
    provider: finalProvider,
    modelLabel: finalModelLabel,
    cascadedFrom: finalCascadedFrom,
    repaired,
  };
}
