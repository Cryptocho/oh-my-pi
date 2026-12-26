import { describe, expect, test } from "bun:test";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import type { AgentProgress, SubagentProgressPayload } from "../../src/task";
import { TASK_SUBAGENT_PROGRESS_CHANNEL } from "../../src/task/session-observer-registry";
import { EventBus } from "../../src/utils/event-bus";
import { projectRpcUiAgents, subscribeRpcUiAgentChanges } from "../../src/remote/rpc-ui-projection";

describe("rpc-ui agent projection", () => {
	test("projects current-session summaries and follows lifecycle/progress without forwarding raw progress", () => {
		let sessionId = "session-a";
		const session = { sessionManager: { getSessionId: () => sessionId } };
		const registry = new AgentRegistry();
		const eventBus = new EventBus();
		const notifications: string[][] = [];
		const unsubscribe = subscribeRpcUiAgentChanges(
			session,
			eventBus,
			() => {
				notifications.push(projectRpcUiAgents(session, registry).map(agent => agent.id));
			},
			registry,
		);
		const child = registry.register({
			id: "worker-a",
			displayName: "Worker A",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			parentSessionKey: "root-a",
			session: null,
			history: { rootSessionId: "session-a" },
		});
		registry.register({
			id: "worker-old",
			displayName: "Previous session worker",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			history: { rootSessionId: "session-old" },
		});

		expect(projectRpcUiAgents(session, registry)).toEqual([{ id: "worker-a", title: "Worker A", status: "running" }]);
		expect(notifications.at(-1)).toEqual(["worker-a"]);

		registry.setActivity(child.id, "running inspect", child);
		const progress: AgentProgress = {
			index: 0,
			id: child.id,
			agent: "worker",
			agentSource: "bundled",
			status: "running",
			task: "inspect the project",
			currentTool: "read",
			currentToolArgs: "/home/private/secret.txt",
			recentTools: [],
			recentOutput: ["hidden reasoning is not part of this summary"],
			toolCount: 1,
			requests: 1,
			tokens: 0,
			cost: 0,
			durationMs: 10,
		};
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			index: 0,
			agent: "worker",
			agentSource: "bundled",
			task: "/home/private/secret.txt",
			progress,
		} satisfies SubagentProgressPayload);
		expect(notifications.at(-1)).toEqual(["worker-a"]);
		expect(projectRpcUiAgents(session, registry)).toEqual([
			{ id: "worker-a", title: "Worker A", status: "running", activity: "running inspect" },
		]);
		expect(JSON.stringify(projectRpcUiAgents(session, registry))).not.toContain("private/secret");
		expect(JSON.stringify(projectRpcUiAgents(session, registry))).not.toContain("hidden reasoning");

		registry.setStatus(child.id, "idle", child);
		expect(projectRpcUiAgents(session, registry)).toEqual([{ id: "worker-a", title: "Worker A", status: "idle" }]);
		expect(notifications.at(-1)).toEqual(["worker-a"]);
		registry.setStatus(child.id, "running", child);
		registry.setActivity(child.id, "running follow-up", child);
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			index: 0,
			agent: "worker",
			agentSource: "bundled",
			task: "follow-up",
			progress: { ...progress, task: "follow-up", currentToolArgs: undefined },
		} satisfies SubagentProgressPayload);
		expect(projectRpcUiAgents(session, registry)).toEqual([
			{ id: "worker-a", title: "Worker A", status: "running", activity: "running follow-up" },
		]);

		sessionId = "session-b";
		registry.register({
			id: "worker-b",
			displayName: "Current session worker",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			history: { rootSessionId: "session-b" },
		});
		expect(projectRpcUiAgents(session, registry).map(agent => agent.id)).toEqual(["worker-b"]);
		const countBeforeUnsubscribe = notifications.length;
		unsubscribe();
		registry.setStatus(child.id, "idle", child);
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			index: 0,
			agent: "worker",
			agentSource: "bundled",
			task: "late old-session progress",
			progress: { ...progress, task: "late old-session progress" },
		} satisfies SubagentProgressPayload);
		expect(notifications).toHaveLength(countBeforeUnsubscribe);
	});
});
