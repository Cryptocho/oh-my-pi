import { describe, expect, it, vi } from "bun:test";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import type { RemoteCompactionProgress } from "@oh-my-pi/pi-agent-core/compaction";
import type { SessionPublisher } from "../../src/thread/session-publisher";
import { SESSION_HOST_SERVE } from "../../src/thread/session-publisher";
import { RemoteAgentSession, SessionHostClient } from "../../src/thread/remote-agent-session";
import type { SessionHostProtocol } from "../../src/thread/session-mirror";
import { RpcLink, type RpcEndpoint, type RpcFrame, type RpcMethod, type RemoteObject } from "../../src/thread/rpc";

describe("remote server compaction progress", () => {
	it("forwards private worker progress and only requests local fallback while a server attempt is active", () => {
		const notify = vi.fn();
		const host = new SessionHostClient({ callSync: vi.fn(), notify } as unknown as RemoteObject<SessionHostProtocol>);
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
		expect(notify).toHaveBeenCalledWith("abortServerCompaction");
		expect(session.abortServerCompaction()).toBe(false);
		unsubscribe();
		unsubscribeEvents();
		session.applyServerCompactionProgress({ phase: "complete" });
		expect(listener).toHaveBeenCalledTimes(1);
		expect(session.abortServerCompaction()).toBe(false);
	});

	it("sends server-compaction abort through the real worker RPC service", async () => {
		const channel = new MessageChannel();
		const endpoint = (port: MessagePort): RpcEndpoint => ({
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		});
		const mainApi = { opened: undefined as unknown as RpcMethod<[SessionHostClient], void> };
		const main = new RpcLink<typeof mainApi, SessionHostProtocol>(endpoint(channel.port1), { name: "main" });
		const worker = new RpcLink<SessionHostProtocol, typeof mainApi>(endpoint(channel.port2), { name: "worker" });
		const abortServerCompaction = vi.fn();
		const abortCalled = Promise.withResolvers<void>();
		abortServerCompaction.mockImplementation(() => abortCalled.resolve());
		const publisher = {
			session: { abortServerCompaction },
		} as unknown as SessionPublisher;
		main.importClass("agent-session-host", remote => new SessionHostClient(remote));
		worker.exportClass<SessionPublisher, SessionHostProtocol>(
			"agent-session-host",
			(value): value is SessionPublisher => value === publisher,
			SESSION_HOST_SERVE,
		);
		const opened = Promise.withResolvers<SessionHostClient>();
		main.onNotify("opened", host => opened.resolve(host));
		worker.notify("opened", publisher as unknown as SessionHostClient);
		const host = await opened.promise;
		const session = new RemoteAgentSession({
			key: "worker:rpc-compaction",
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
		session.applyServerCompactionProgress({
			phase: "attempt",
			attempt: 1,
			maxAttempts: 3,
			startedAt: Date.now(),
			timeoutMs: 300_000,
			status: "Waiting for response",
		});

		try {
			expect(session.abortServerCompaction()).toBe(true);
			await abortCalled.promise;
			expect(abortServerCompaction).toHaveBeenCalledTimes(1);
		} finally {
			main.close();
			worker.close();
			channel.port1.close();
			channel.port2.close();
		}
	});
});
