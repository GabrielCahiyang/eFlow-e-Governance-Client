import { controlPanelFetch } from "../../../shared/controlPanelClient";
import { invokeGeminiEdge, runWithAiProvider } from "../../ai";

export interface ProposalDocumentValidation {
  is_proposal: boolean;
  score: number;
  word_count: number;
  matched_sections: string[];
  missing_sections: string[];
  message: string;
  file_name: string;
}

export async function validateProposalDocument(
  documentText: string,
  fileName: string,
  mode: "proposal" | "workspace" = "proposal",
): Promise<ProposalDocumentValidation> {
  const payload = await runWithAiProvider({
    runGemini: () =>
      invokeGeminiEdge<Partial<ProposalDocumentValidation>>("validate_proposal", {
        document_text: documentText,
        file_name: fileName,
        mode,
      }),
    runLocal: async (ctx) => {
      const response = await controlPanelFetch(
        "proposals/validate",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            document_text: documentText,
            file_name: fileName,
            mode,
          }),
        },
        {
          timeoutMs: 30_000,
          retryOnEndpointChange: !ctx?.fastFail,
          requireAiOnline: true,
        },
      );

      const data = (await response.json().catch(() => ({}))) as Partial<ProposalDocumentValidation> & {
        detail?: string;
      };
      if (!response.ok) {
        const err = new Error(
          data.detail || `Proposal validation failed (${response.status}).`,
        ) as Error & { status?: number };
        err.name = "GatewayHttpStatusError";
        err.status = response.status;
        throw err;
      }
      return data;
    },
  });

  if (typeof payload?.is_proposal !== "boolean" || typeof payload?.score !== "number") {
    throw new Error("The proposal validator returned an invalid response.");
  }
  return payload as ProposalDocumentValidation;
}
