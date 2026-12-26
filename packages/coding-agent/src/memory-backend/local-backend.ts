import {
	buildMemoryToolDeveloperInstructions,
	clearMemoryData,
	clearMemoryToolDeveloperInstructionsCache,
	enqueueMemoryChange,
	sanitizeMemoryChange,
	startMemoryStartupTask,
} from "../memories";
import type { AgentSession } from "../session/agent-session";
import type { MemoryBackend } from "./types";

const queueStops = new WeakMap<AgentSession, () => void>();

function stopQueue(session: AgentSession): void {
	const stop = queueStops.get(session);
	if (!stop) return;
	stop();
	queueStops.delete(session);
}

/** Local Markdown memory with scoped, durable background edits. */
export const localBackend: MemoryBackend = {
	id: "local",
	start(options) {
		stopQueue(options.session);
		queueStops.set(options.session, startMemoryStartupTask(options));
	},
	stop(session) {
		stopQueue(session);
	},
	async buildDeveloperInstructions(agentDir, cwd, settings, session, _taskDepth, sessionManager) {
		return buildMemoryToolDeveloperInstructions(
			agentDir,
			cwd,
			settings,
			session ?? (sessionManager ? { sessionManager } : undefined),
		);
	},
	async clear(agentDir, cwd, session, scope = "project") {
		clearMemoryData(agentDir, cwd, scope);
		clearMemoryToolDeveloperInstructionsCache(session);
	},
	async save(context, input) {
		const change = sanitizeMemoryChange({ memory: input.content, context: input.context });
		if (!change.memory) return { backend: "local", stored: 0, message: "Empty memory change; nothing was queued." };
		const scope = input.scope ?? "project";
		enqueueMemoryChange(context.agentDir, context.cwd, scope, change);
		return {
			backend: "local",
			stored: 0,
			queued: true,
			message: `Memory change queued for ${scope} memory; it has not been applied yet.`,
		};
	},
	async status() {
		return {
			backend: "local" as const,
			active: true,
			writable: true,
			searchable: false,
			message:
				"Local memory uses global and project Markdown documents; scoped lessons are queued for background editing.",
		};
	},
};
