import { toolIntentLabel } from "@oh-my-pi/pi-wire";
import { AgentRegistry, MAIN_AGENT_ID, type AgentRef, type AgentRegistryApi } from "../registry/agent-registry";
import { sanitizeDisplaySingleLine } from "../extensibility/inventory/display-text";
import { hubModel } from "../ui/overlays/pickers/agent-hub-model";
import type { AgentProgress } from "../task/task-details";
import type { RemoteAgent } from "./protocol";
import {
	TASK_SUBAGENT_PROGRESS_CHANNEL,
	type EventBusLike,
	type SessionObserverRegistry,
} from "../task/session-observer-registry";

export interface RpcUiSessionScope {
	sessionManager: { getSessionId(): string | undefined };
}

function belongsToCurrentSession(ref: AgentRef, sessionId: string | undefined): boolean {
	return sessionId !== undefined && ref.history?.rootSessionId === sessionId;
}

/** The bounded public summary used by both interactive and rpc-ui Remote hosts. */
export function remoteAgentSummary(ref: AgentRef, progress?: AgentProgress): RemoteAgent {
	const liveProgress =
		ref.status === "running" && progress && (progress.status === "pending" || progress.status === "running")
			? progress
			: undefined;
	const observed = liveProgress
		? {
				id: ref.id,
				kind: "subagent" as const,
				label: ref.displayName,
				status: "active" as const,
				lastUpdate: ref.lastActivity,
				progress: liveProgress,
			}
		: undefined;
	const model = hubModel(ref, observed);
	const resolvedEffort = liveProgress?.resolvedThinkingLevel;
	const effort =
		model?.level ??
		(resolvedEffort && resolvedEffort !== "off" && resolvedEffort !== "inherit" ? resolvedEffort : undefined);
	const streaming = liveProgress?.streaming?.kind === "call" ? liveProgress.streaming : undefined;
	const tool = liveProgress?.currentTool ?? streaming?.tool;
	const intent = liveProgress?.currentTool ? liveProgress.currentToolIntent : streaming?.intent;
	const name = sanitizeDisplaySingleLine(ref.id);
	const role = sanitizeDisplaySingleLine(ref.displayName);
	return {
		id: ref.id,
		title: role,
		status: ref.status,
		...(ref.status === "running" && !liveProgress && ref.activity
			? { activity: sanitizeDisplaySingleLine(ref.activity) }
			: {}),
		...(name ? { name } : {}),
		...(role ? { role } : {}),
		...(model?.text ? { model: model.text } : {}),
		...(effort ? { effort } : {}),
		...(tool ? { tool: sanitizeDisplaySingleLine(tool) } : {}),
		...(intent ? { intent: sanitizeDisplaySingleLine(toolIntentLabel(intent)) } : {}),
	};
}

/** The same bounded public summary the interactive Remote host sends, restricted to this root session. */
export function projectRpcUiAgents(
	session: RpcUiSessionScope,
	progressByAgentId: ReadonlyMap<string, AgentProgress>,
	registry: AgentRegistryApi = AgentRegistry.global(),
): RemoteAgent[] {
	const sessionId = session.sessionManager.getSessionId();
	if (sessionId === undefined) return [];
	return registry
		.listVisibleTo(MAIN_AGENT_ID)
		.filter(ref => belongsToCurrentSession(ref, sessionId))
		.slice(0, 100)
		.map(ref => remoteAgentSummary(ref, progressByAgentId.get(ref.id)));
}

/**
 * Publish only visible changes to a Remote agent list. Observer progress also
 * carries Main and nested-session updates, so compare the bounded projection
 * before notifying its consumer.
 */
export function subscribeRemoteAgentProjectionChanges(
	registry: AgentRegistryApi,
	observers: Pick<SessionObserverRegistry, "onChange">,
	getAgents: () => RemoteAgent[],
	onChanged: (agents: RemoteAgent[]) => void,
): () => void {
	let previous = JSON.stringify(getAgents());
	const refresh = (): void => {
		const agents = getAgents();
		const next = JSON.stringify(agents);
		if (next === previous) return;
		previous = next;
		onChanged(agents);
	};
	const unsubscribeRegistry = registry.onChange(refresh);
	const unsubscribeProgress = observers.onChange(kind => {
		if (kind === "progress") refresh();
	});
	return () => {
		unsubscribeProgress();
		unsubscribeRegistry();
	};
}

/**
 * Subagent progress updates the registry's activity gist without a registry change event.
 * Watch that public progress channel as well as normal registry lifecycle changes.
 */
export function subscribeRpcUiAgentChanges(
	session: RpcUiSessionScope,
	subagentEventBus: EventBusLike,
	listener: () => void,
	progressByAgentId: Map<string, AgentProgress>,
	registry: AgentRegistryApi = AgentRegistry.global(),
): () => void {
	const unsubscribeRegistry = registry.onChange(({ ref }) => {
		if (!belongsToCurrentSession(ref, session.sessionManager.getSessionId())) return;
		if (ref.status !== "running") progressByAgentId.delete(ref.id);
		listener();
	});
	const unsubscribeProgress = subagentEventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
		if (typeof data !== "object" || data === null || !("progress" in data)) return;
		const snapshot = data.progress;
		if (typeof snapshot !== "object" || snapshot === null || !("id" in snapshot) || typeof snapshot.id !== "string") {
			return;
		}
		const ref = registry.get(snapshot.id);
		if (!ref || !belongsToCurrentSession(ref, session.sessionManager.getSessionId())) return;
		const agentProgress = snapshot as AgentProgress;
		if (ref.status === "running" && (agentProgress.status === "pending" || agentProgress.status === "running")) {
			progressByAgentId.set(snapshot.id, agentProgress);
		} else {
			progressByAgentId.delete(snapshot.id);
		}
		listener();
	});
	return () => {
		unsubscribeProgress();
		unsubscribeRegistry();
	};
}
