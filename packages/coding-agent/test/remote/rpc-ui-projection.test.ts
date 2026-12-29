import { describe, expect, test } from "bun:test";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import { parseConfiguredThinkingLevel } from "../../src/thinking/levels";
import type { AgentProgress, SubagentProgressPayload } from "../../src/task";
import { SessionObserverRegistry, TASK_SUBAGENT_PROGRESS_CHANNEL } from "../../src/task/session-observer-registry";
import { EventBus } from "../../src/utils/event-bus";
import type { RemoteAgent } from "../../src/remote/protocol";
import {
	projectRpcUiAgents,
	remoteAgentSummary,
	subscribeRemoteAgentProjectionChanges,
	subscribeRpcUiAgentChanges,
} from "../../src/remote/rpc-ui-projection";

function progress(id: string, updates: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id,
		agent: "worker",
		agentSource: "bundled",
		status: "running",
		task: "inspect the project",
		recentTools: [],
		recentOutput: [],
		toolCount: 1,
		requests: 1,
		tokens: 0,
		cost: 0,
		durationMs: 10,
		...updates,
	};
}

function emitProgress(bus: EventBus, snapshot: AgentProgress): void {
	bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
		index: snapshot.index,
		agent: snapshot.agent,
		agentSource: snapshot.agentSource,
		task: snapshot.task,
		progress: snapshot,
	} satisfies SubagentProgressPayload);
}

function registerChild(registry: AgentRegistry, id: string, rootSessionId: string) {
	return registry.register({
		id,
		displayName: "Worker",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		parentSessionKey: `root-${rootSessionId}`,
		session: null,
		history: { rootSessionId },
	});
}

describe("rpc-ui agent projection", () => {
	test("projects safe live fields, clears completed calls, and ignores other sessions", () => {
		let sessionId = "session-a";
		const session = { sessionManager: { getSessionId: () => sessionId } };
		const registry = new AgentRegistry();
		const eventBus = new EventBus();
		const progressByAgentId = new Map<string, AgentProgress>();
		const notifications: string[][] = [];
		const unsubscribe = subscribeRpcUiAgentChanges(
			session,
			eventBus,
			() => {
				notifications.push(projectRpcUiAgents(session, progressByAgentId, registry).map(agent => agent.id));
			},
			progressByAgentId,
			registry,
		);
		const child = registerChild(registry, "worker-a", "session-a");
		registerChild(registry, "worker-old", "session-old");

		expect(projectRpcUiAgents(session, progressByAgentId, registry)).toEqual([
			{
				id: "worker-a",
				title: "Worker",
				status: "running",
				name: "worker-a",
				role: "Worker",
			},
		]);
		expect(notifications.at(-1)).toEqual(["worker-a"]);

		registry.setActivity(child.id, "running inspect", child);
		const active = progress(child.id, {
			currentTool: "read",
			currentToolArgs: "/home/private/secret.txt",
			currentToolIntent: "Read private config: /home/private/secret.txt",
			lastIntent: "Old intent that must not label this call",
			resolvedModel: "provider/model-x",
			resolvedThinkingLevel: parseConfiguredThinkingLevel("high"),
		});
		emitProgress(eventBus, active);
		expect(notifications.at(-1)).toEqual(["worker-a"]);
		expect(projectRpcUiAgents(session, progressByAgentId, registry)).toEqual([
			{
				id: "worker-a",
				title: "Worker",
				status: "running",
				name: "worker-a",
				role: "Worker",
				model: "model-x",
				effort: "high",
				tool: "read",
				intent: "Read private config",
			},
		]);
		const summary = JSON.stringify(projectRpcUiAgents(session, progressByAgentId, registry));
		expect(summary).not.toContain("private/secret");
		expect(summary).not.toContain("currentToolArgs");

		emitProgress(eventBus, progress(child.id, { ...active, currentToolIntent: undefined }));
		expect(projectRpcUiAgents(session, progressByAgentId, registry)[0]?.tool).toBe("read");
		expect(projectRpcUiAgents(session, progressByAgentId, registry)[0]?.intent).toBeUndefined();
		emitProgress(
			eventBus,
			progress(child.id, {
				...active,
				currentTool: undefined,
				currentToolIntent: undefined,
				lastIntent: "Old intent must not survive the call",
			}),
		);
		const afterCall = projectRpcUiAgents(session, progressByAgentId, registry)[0];
		expect(afterCall?.tool).toBeUndefined();
		expect(afterCall?.intent).toBeUndefined();
		expect(afterCall?.activity).toBeUndefined();

		registry.setStatus(child.id, "idle", child);
		expect(progressByAgentId.has(child.id)).toBe(false);
		expect(projectRpcUiAgents(session, progressByAgentId, registry)[0]).toMatchObject({ status: "idle" });
		registry.setStatus(child.id, "running", child);
		emitProgress(
			eventBus,
			progress(child.id, {
				currentTool: "grep",
				currentToolIntent: "Search follow-up",
				resolvedModel: "provider/model-x",
			}),
		);
		expect(projectRpcUiAgents(session, progressByAgentId, registry)[0]?.tool).toBe("grep");

		sessionId = "session-b";
		registerChild(registry, "worker-b", "session-b");
		expect(projectRpcUiAgents(session, progressByAgentId, registry).map(agent => agent.id)).toEqual(["worker-b"]);
		const countBeforeUnsubscribe = notifications.length;
		unsubscribe();
		emitProgress(eventBus, progress(child.id, { currentTool: "edit", currentToolIntent: "late old session" }));
		expect(notifications).toHaveLength(countBeforeUnsubscribe);
	});

	test("keeps identical ids isolated by the caller's host progress map", () => {
		const session = { sessionManager: { getSessionId: () => "session-a" } };
		const registry = new AgentRegistry();
		const child = registerChild(registry, "same-id", "session-a");
		const hostA = new Map([
			[child.id, progress(child.id, { currentTool: "read", currentToolIntent: "Read source" })],
		]);
		const hostB = new Map([
			[child.id, progress(child.id, { currentTool: "grep", currentToolIntent: "Search source" })],
		]);

		expect(projectRpcUiAgents(session, hostA, registry)[0]?.tool).toBe("read");
		expect(projectRpcUiAgents(session, hostB, registry)[0]?.tool).toBe("grep");
	});

	test("interactive progress publishes intent/effort-only changes, not args or other-session traffic", () => {
		const sessionId = "session-a";
		const registry = new AgentRegistry();
		const child = registerChild(registry, "worker-active", sessionId);
		const other = registerChild(registry, "worker-other", "session-b");
		const eventBus = new EventBus();
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(eventBus, eventBus);
		const getAgents = () =>
			registry
				.listVisibleTo(MAIN_AGENT_ID)
				.filter(ref => ref.history?.rootSessionId === sessionId)
				.map(ref => {
					const observed = observers.getSession(ref.id);
					return remoteAgentSummary(ref, observed?.status === "active" ? observed.progress : undefined);
				});
		const published: RemoteAgent[][] = [];
		const unsubscribe = subscribeRemoteAgentProjectionChanges(registry, observers, getAgents, agents => {
			published.push(agents);
		});

		const initialCall = progress(child.id, {
			currentTool: "read",
			currentToolArgs: "/private/first.txt",
			currentToolIntent: "Read first source",
			resolvedModel: "provider/model-x",
			resolvedThinkingLevel: parseConfiguredThinkingLevel("low"),
		});
		emitProgress(eventBus, initialCall);
		expect(published).toHaveLength(1);
		expect(published.at(-1)?.[0]).toMatchObject({ tool: "read", intent: "Read first source", effort: "low" });

		const secondIntent = progress(child.id, { ...initialCall, currentToolIntent: "Read second source" });
		emitProgress(eventBus, secondIntent);
		expect(published).toHaveLength(2);
		expect(published.at(-1)?.[0]?.intent).toBe("Read second source");

		emitProgress(
			eventBus,
			progress(child.id, {
				...secondIntent,
				currentToolArgs: "/private/changed-only.txt",
				recentOutput: ["not a public agent summary field"],
			}),
		);
		expect(published).toHaveLength(2);

		emitProgress(
			eventBus,
			progress(child.id, {
				...secondIntent,
				resolvedThinkingLevel: parseConfiguredThinkingLevel("high"),
			}),
		);
		expect(published).toHaveLength(3);
		expect(published.at(-1)?.[0]?.effort).toBe("high");

		emitProgress(
			eventBus,
			progress(child.id, {
				...secondIntent,
				currentTool: undefined,
				currentToolIntent: undefined,
				lastIntent: "Stale intent after the call ended",
			}),
		);
		expect(published).toHaveLength(4);
		expect(published.at(-1)?.[0]?.tool).toBeUndefined();
		expect(published.at(-1)?.[0]?.intent).toBeUndefined();

		emitProgress(eventBus, progress(other.id, { currentTool: "edit", currentToolIntent: "Other session" }));
		expect(published).toHaveLength(4);
		observers.setMainSession();
		expect(published).toHaveLength(4);
		registry.setActivity(child.id, "running read", child);
		expect(published).toHaveLength(4);

		unsubscribe();
		observers.dispose();
	});
});
