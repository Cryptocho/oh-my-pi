import type { ExtensionActions, ExtensionContextActions, ExtensionRunner } from "../../src/extensibility/extensions";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";

/** Options that skip ambient skills, context, MCP, and Python preflight discovery. */
export function bareSessionOptions(): CreateAgentSessionOptions {
	return {
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,

		skipPythonPreflight: true,
	};
}

export const noopExtensionActions = (): ExtensionActions => ({
	sendMessage: () => {},
	sendUserMessage: async () => {},
	appendEntry: () => {},
	setLabel: () => {},
	getActiveTools: () => [],
	getAllTools: () => [],
	setActiveTools: async () => {},
	getCommands: () => [],
	setModel: async () => false,
	getThinkingLevel: () => undefined,
	setThinkingLevel: () => {},
	getSessionName: () => undefined,
	setSessionName: async () => {},
});

export const noopContextActions = (): ExtensionContextActions => ({
	getModel: () => undefined,
	isIdle: () => true,
	abort: () => {},
	hasPendingMessages: () => false,
	shutdown: () => {},
	getContextUsage: () => undefined,
	compact: async () => {},
	getSystemPrompt: () => [],
});

/** Stands in for a mode controller's `initialize` so handlers bind and buffered events flush. */
export function initializeRunnerForTest(runner: ExtensionRunner | undefined): void {
	runner?.initialize(noopExtensionActions(), noopContextActions());
}
