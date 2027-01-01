import { describe, expect, it, spyOn } from "bun:test";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getSubagentTreeRefs } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { createRemoteDesktopHost } from "../src/remote/session-host";
import type { RemoteInstanceStatus } from "../src/remote/protocol";
import { useModeHarness } from "./helpers/tcodingagen19";
describe("InteractiveMode Remote subagent status", () => {
	const h = useModeHarness({}, "all");

	it("refreshes cached child spend before Remote observes a new session, even with the running count unchanged", async () => {
		const registry = AgentRegistry.global();
		const id = "hud-cache-session-scope";
		const previousSessionId = h.session.sessionManager.getSessionId();
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			session: null,
			status: "running",
			history: {
				rootSessionId: previousSessionId,
				directCost: 0.02,
				directTokens: 279_810,
				metrics: { tokens: 279_810, requests: 1, tools: 0, cost: 0.02, durationMs: 0 },
			},
		});
		const currentTree = () =>
			getSubagentTreeRefs({
				refs: registry.list(),
				rootSessionFile: h.session.sessionManager.getSessionFile() ?? undefined,
				rootSessionId: h.session.sessionManager.getSessionId(),
			});
		const remote = createRemoteDesktopHost(h.session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
			getSubagentCount: () => currentTree().filter(ref => ref.status === "running" || ref.status === "idle").length,
			getSubagentTreeCost: () => h.mode.statusLine.cachedSubagentTreeCost(),
			getSubagentTreeTokens: () => h.mode.statusLine.cachedSubagentTreeTokens(),
		});
		let notifiedStatus: RemoteInstanceStatus | undefined;
		const unsubscribe = h.mode.statusLine.subscribeRemoteStatus(() => {
			notifiedStatus = remote.getStatus();
		});

		try {
			await h.mode.init();
			h.mode.syncRunningSubagentBadge();
			expect(remote.getStatus()).toMatchObject({
				sessionId: previousSessionId,
				subagentCount: 1,
				subagentTokens: 279_810,
				sessionCost: 0.02,
			});

			registry.setHistory(id, { rootSessionId: previousSessionId, directCost: 0.04, directTokens: 300_000 });
			expect(h.mode.syncRunningSubagentBadge()).toBe(true);
			expect(h.mode.statusLine.subagentCount).toBe(1);
			expect(h.mode.statusLine.cachedSubagentTreeCost()).toBe(0.04);
			expect(h.mode.statusLine.cachedSubagentTreeTokens()).toBe(300_000);
			expect(remote.getStatus()).toMatchObject({ subagentTokens: 300_000, sessionCost: 0.04 });

			expect(await h.session.newSession()).toBe(true);
			const newSessionId = h.session.sessionManager.getSessionId();
			expect(newSessionId).not.toBe(previousSessionId);
			expect(h.mode.statusLine.subagentCount).toBe(0);
			expect(h.mode.statusLine.cachedSubagentTreeCost()).toBe(0);
			expect(h.mode.statusLine.cachedSubagentTreeTokens()).toBe(0);
			expect(notifiedStatus).toMatchObject({
				sessionId: newSessionId,
				subagentTokens: 0,
				sessionTokens: 0,
				sessionCost: 0,
			});
		} finally {
			unsubscribe();
			registry.unregister(id);
		}
	});
});

describe("InteractiveMode Remote subagent status", () => {
	const h = useModeHarness({}, "each");

	it("notifies the idle main status on background start and end without a manual badge sync", async () => {
		h.mode.statusLine.previewSettings({ preset: "custom", leftSegments: [], rightSegments: [] });
		await h.mode.init();
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.isRunActive).toBe(false);

		const registry = AgentRegistry.global();
		const id = "remote-idle-main-background-agent";
		const notifiedCounts: number[] = [];
		let lastCount = h.mode.statusLine.subagentCount;
		const started = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		const unsubscribe = h.mode.statusLine.subscribeRemoteStatus(() => {
			const count = h.mode.statusLine.subagentCount;
			if (count === lastCount) return;
			lastCount = count;
			notifiedCounts.push(count);
			if (count === 1) started.resolve();
			if (count === 0) ended.resolve();
		});

		try {
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				session: null,
				status: "running",
				history: { rootSessionId: h.session.sessionManager.getSessionId() },
			});
			await started.promise;

			registry.setStatus(id, "idle");
			await ended.promise;

			expect(notifiedCounts).toEqual([1, 0]);
		} finally {
			unsubscribe();
			registry.unregister(id);
		}
	});
});
