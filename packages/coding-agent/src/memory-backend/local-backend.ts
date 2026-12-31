import {
	buildMemoryToolDeveloperInstructions,
	clearMemoryData,
	clearMemoryToolDeveloperInstructionsCache,
	enqueueMemoryChange,
	normalizeMemoryName,
	sanitizeMemoryChange,
	startMemoryStartupTask,
} from "../memories";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import type { MemoryBackend } from "./types";
import { redactMemorySecrets } from "./redact";
import { recordMemoryTrace } from "../memories/trace";

interface SessionMemoryQueues {
	stops: Map<string, () => void>;
	unsubscribe: () => void;
}

const queueStops = new WeakMap<AgentSession, SessionMemoryQueues>();
const queueScopesBySession = new WeakMap<AgentSession, Set<string | undefined>>();

function memoryScopeKey(memoryName: string | undefined): string {
	return memoryName === undefined ? "global" : `global:${normalizeMemoryName(memoryName)}`;
}

function parentHasMemoryScope(session: AgentSession, memoryName: string | undefined): boolean {
	const agentId = session.getAgentId();
	const parentId = agentId ? AgentRegistry.global().get(agentId)?.parentId : undefined;
	const parent = parentId ? AgentRegistry.global().get(parentId)?.session : undefined;
	return (
		parent !== undefined &&
		parent !== null &&
		memoryScopeKey(parent.promptPresetMemory) === memoryScopeKey(memoryName)
	);
}

function stopQueue(session: AgentSession): void {
	const queues = queueStops.get(session);
	if (!queues) return;
	queues.unsubscribe();
	for (const stop of queues.stops.values()) stop();
	queueStops.delete(session);
}

/** Local Markdown memory with scoped, durable background edits. */
export const localBackend: MemoryBackend = {
	id: "local",
	start(options) {
		stopQueue(options.session);
		if (options.session.isDisposed) return;
		const stops = new Map<string, () => void>();
		let scopes = queueScopesBySession.get(options.session);
		if (!scopes) {
			scopes = new Set();
			queueScopesBySession.set(options.session, scopes);
		}
		const startScope = (memoryName: string | undefined): void => {
			const key = memoryScopeKey(memoryName);
			if (stops.has(key)) return;
			if (options.taskDepth > 0 && parentHasMemoryScope(options.session, memoryName)) return;
			stops.set(key, startMemoryStartupTask({ ...options, memoryName }));
		};
		scopes.add(options.session.promptPresetMemory);
		for (const memoryName of scopes) startScope(memoryName);
		const unsubscribe = options.session.subscribe(event => {
			if (event.type === "prompt_preset_changed") {
				const memoryName = options.session.promptPresetMemory;
				scopes.add(memoryName);
				startScope(memoryName);
			}
		});
		queueStops.set(options.session, { stops, unsubscribe });
	},
	stop(session) {
		stopQueue(session);
	},
	async buildDeveloperInstructions(agentDir, cwd, settings, session, _taskDepth, sessionManager, memoryName) {
		return buildMemoryToolDeveloperInstructions(
			agentDir,
			cwd,
			settings,
			session ??
				(sessionManager
					? { sessionManager, ...(memoryName !== undefined ? { promptPresetMemory: memoryName } : {}) }
					: undefined),
			memoryName,
		);
	},
	async clear(agentDir, cwd, session, scope = "project") {
		clearMemoryData(agentDir, cwd, scope, scope === "global" ? session?.promptPresetMemory : undefined);
		clearMemoryToolDeveloperInstructionsCache(session);
	},
	async save(context, input) {
		const change = sanitizeMemoryChange({ memory: input.content, context: input.context });
		if (!change.memory) {
			await recordMemoryTrace(context.session?.sessionManager.getSessionFile?.(), {
				agent: "memory",
				agentId: context.session?.sessionId ?? "memory",
				event: "queue.reject",
				traceId: crypto.randomUUID(),
				details: {
					outcome: "rejected",
					reason: redactMemorySecrets("Empty memory change; nothing was queued."),
				},
			});
			return { backend: "local", stored: 0, message: "Empty memory change; nothing was queued." };
		}
		const scope = input.scope ?? "project";
		const memoryName =
			scope !== "global"
				? undefined
				: context.promptPresetMemory !== undefined
					? (context.promptPresetMemory ?? undefined)
					: context.session?.promptPresetMemory;
		const queued = enqueueMemoryChange(context.agentDir, context.cwd, scope, change, memoryName, {
			sessionId: context.session?.sessionId,
			sessionFile: context.session?.sessionManager.getSessionFile?.() ?? undefined,
		});
		if (queued?.traceId) {
			await recordMemoryTrace(context.session?.sessionManager.getSessionFile?.(), {
				agent: "memory",
				agentId: context.session?.sessionId ?? "memory",
				event: "queue.enqueue",
				traceId: queued.traceId,
				details: { changeId: queued.changeId, scope, outcome: "queued" },
			});
		}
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
