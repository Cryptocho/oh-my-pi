import { describe, expect, it, vi } from "bun:test";
import type { RemoteCompactionProgress } from "@oh-my-pi/pi-agent-core/compaction";
import { RemoteAgentSession, SessionHostClient } from "../../src/thread/remote-agent-session";
import type { SessionHostProtocol } from "../../src/thread/session-mirror";
import type { RemoteObject } from "../../src/thread/rpc";

describe("remote server compaction progress", () => {
	it("forwards private worker progress to subscribers and synchronously requests local fallback", () => {
		const callSync = vi.fn(() => true);
		const notify = vi.fn();
		const host = new SessionHostClient({ callSync, notify } as unknown as RemoteObject<SessionHostProtocol>);
		const session = new RemoteAgentSession({
			key: "worker:compaction",
			home: "worker" as never,
			agentId: "worker",
			host,
			state: {
				isStreaming: false,
				runStartedAt: undefined,
				pendingToolCalls: [],
				model: undefined,
				thinkingLevel: "off",
			} as never,
			messages: [],
		});
		const progress: RemoteCompactionProgress = {
			phase: "attempt",
			attempt: 1,
			maxAttempts: 3,
			startedAt: 1_700_000_000_000,
			timeoutMs: 300_000,
			status: "Waiting for response",
		};
		const listener = vi.fn();
		const eventListener = vi.fn();
		const unsubscribeEvents = session.subscribe(eventListener);
		const unsubscribe = session.subscribeServerCompactionProgress(listener);

		session.applyServerCompactionProgress(progress);

		expect(listener).toHaveBeenCalledWith(progress);
		expect(eventListener).not.toHaveBeenCalled();
		expect(session.abortServerCompaction()).toBe(true);
		expect(callSync).toHaveBeenCalledWith("abortServerCompaction");
		unsubscribe();
		unsubscribeEvents();
		session.applyServerCompactionProgress({ phase: "complete" });
		expect(listener).toHaveBeenCalledTimes(1);
	});
});
