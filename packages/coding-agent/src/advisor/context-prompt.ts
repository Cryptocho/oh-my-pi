import { prompt } from "@oh-my-pi/pi-utils";
import contextFilesTemplate from "../prompts/advisor/context-files.md" with { type: "text" };

export interface AdvisorContextFile {
	path: string;
	content: string;
}

/**
 * Render project context files into the block shared with advisor reviewers.
 * Returns undefined when there are no context files.
 */
export function formatAdvisorContextPrompt(contextFiles: ReadonlyArray<AdvisorContextFile>): string | undefined {
	if (contextFiles.length === 0) return undefined;
	return prompt.render(contextFilesTemplate, { contextFiles }).trim() || undefined;
}
