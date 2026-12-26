import { AgentRegistry, MAIN_AGENT_ID, type AgentRef, type AgentRegistryApi } from "../registry/agent-registry";
import type { RemoteAgent } from "./protocol";
import { TASK_SUBAGENT_PROGRESS_CHANNEL, type EventBusLike } from "../task/session-observer-registry";

export interface RpcUiSessionScope {
	sessionManager: { getSessionId(): string | undefined };
}

function belongsToCurrentSession(ref: AgentRef, sessionId: string | undefined): boolean {
	return sessionId !== undefined && ref.history?.rootSessionId === sessionId;
}

/** The bounded public summary used by both interactive and rpc-ui Remote hosts. */
export function remoteAgentSummary(ref: AgentRef): RemoteAgent {
	return {
		id: ref.id,
		title: ref.displayName,
		status: ref.status,
		...(ref.status === "running" && ref.activity ? { activity: ref.activity } : {}),
	};
}

/** The same bounded public summary the interactive Remote host sends, restricted to this root session. */
export function projectRpcUiAgents(
	session: RpcUiSessionScope,
	registry: AgentRegistryApi = AgentRegistry.global(),
): RemoteAgent[] {
	const sessionId = session.sessionManager.getSessionId();
	if (sessionId === undefined) return [];
	return registry
		.listVisibleTo(MAIN_AGENT_ID)
		.filter(ref => belongsToCurrentSession(ref, sessionId))
		.slice(0, 100)
		.map(remoteAgentSummary);
}

/**
 * Subagent progress updates the registry's activity gist without a registry change event.
 * Watch that public progress channel as well as normal registry lifecycle changes.
 */
export function subscribeRpcUiAgentChanges(
	session: RpcUiSessionScope,
	subagentEventBus: EventBusLike,
	listener: () => void,
	registry: AgentRegistryApi = AgentRegistry.global(),
): () => void {
	const unsubscribeRegistry = registry.onChange(({ ref }) => {
		if (belongsToCurrentSession(ref, session.sessionManager.getSessionId())) listener();
	});
	const unsubscribeProgress = subagentEventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
		if (typeof data !== "object" || data === null || !("progress" in data)) return;
		const progress = data.progress;
		if (typeof progress !== "object" || progress === null || !("id" in progress) || typeof progress.id !== "string") {
			return;
		}
		const ref = registry.get(progress.id);
		if (ref && belongsToCurrentSession(ref, session.sessionManager.getSessionId())) listener();
	});
	return () => {
		unsubscribeProgress();
		unsubscribeRegistry();
	};
}
