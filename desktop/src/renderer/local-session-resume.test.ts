import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { DesktopBridge, LocalSessionOptions, ProjectRef, RpcDesktopFrame } from "../bridge";
import type { RpcCommand, RpcResponse, RpcSessionState } from "../../../packages/coding-agent/src/modes/rpc/rpc-types";
import { LocalRpcSession } from "./local-session";
import { TranscriptStore } from "./session";

function sessionState(sessionId: string): RpcSessionState {
	return {
		sessionId,
		sessionName: sessionId,
		isStreaming: false,
		model: undefined,
		thinkingLevel: undefined,
		isCompacting: false,
		steeringMode: "all",
		followUpMode: "all",
		interruptMode: "immediate",
		continueShortcuts: [],
		autoCompactionEnabled: true,
		fastModeEnabled: false,
		fastModeActive: false,
		globalFastModeEnabled: false,
		imagineModeEnabled: false,
		extendedContextEnabled: false,
		computerActive: false,
		dictationAvailable: false,
		slowModeSupported: false,
		slowModeEnabled: false,
		advisorEnabled: false,
		advisors: [],
		tokensPerSecond: null,
		messageCount: 1,
		queuedMessageCount: 0,
		hasPendingAsyncWork: false,
		isSettled: true,
		queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
		todoPhases: [],
		goal: null,
	} as RpcSessionState;
}

function userMessage(text: string, timestamp: number): AgentMessage {
	return { role: "user", content: text, timestamp };
}

function createBridge() {
	const handlers = new Set<(frame: RpcDesktopFrame) => void>();
	let currentSessionId = "session-a";
	let historyReads = 0;
	const histories = new Map<string, AgentMessage[]>([
		["session-a", [userMessage("A history", 1)]],
		["session-b", [userMessage("B history", 2)]],
	]);
	const emit = (frame: RpcDesktopFrame) => {
		for (const handler of handlers) handler(frame);
	};
	const respond = (command: RpcCommand, data?: object) => {
		emit({
			type: "response",
			id: command.id,
			command: command.type,
			success: true,
			...(data === undefined ? {} : { data }),
		} as RpcResponse);
	};
	const bridge = {
		local: {
			start: async (_options: LocalSessionOptions) => ({ connectionId: "local-connection" }),
			onFrame: (_connectionId: string, handler: (frame: RpcDesktopFrame) => void) => {
				handlers.add(handler);
				queueMicrotask(() =>
					handler({
						type: "ready",
						protocolVersion: 1,
						supportedProtocolVersions: [1, 2],
						maxFrameBytes: 1_000_000,
						maxReassembledFrameBytes: 4_000_000,
					}),
				);
				return () => handlers.delete(handler);
			},
			send: async (_connectionId: string, frame: RpcCommand) => {
				switch (frame.type) {
					case "get_state":
						respond(frame, sessionState(currentSessionId));
						break;
					case "get_messages_page": {
						historyReads++;
						const messages = histories.get(currentSessionId) ?? [];
						respond(frame, { messages, totalMessages: messages.length });
						break;
					}
					case "get_available_commands":
						respond(frame, { commands: [] });
						break;
					case "get_available_models":
						respond(frame, { models: [] });
						break;
					case "get_available_thinking_levels":
						respond(frame, { levels: [] });
						break;
					case "get_desktop_status":
						respond(frame, {});
						break;
					case "get_subagents":
						respond(frame, { subagents: [] });
						break;
					case "get_control_open":
						respond(frame, { sessionId: frame.sessionId, open: false });
						break;
					case "get_control_requests":
						respond(frame, { sessionId: frame.sessionId, requests: [] });
						break;
					default:
						respond(frame, {});
				}
			},
			stop: async () => {},
		},
	} as unknown as DesktopBridge;
	return {
		bridge,
		setSession(sessionId: string) {
			currentSessionId = sessionId;
		},
		historyReads: () => historyReads,
		emit,
	};
}

describe("LocalRpcSession resume reload", () => {
	test("updates the session id and replaces the renderer transcript after a remote resume", async () => {
		const bridge = createBridge();
		const transcript = new TranscriptStore();
		const project: ProjectRef = { id: "project-1", label: "Project" };
		const connection = new LocalRpcSession(bridge.bridge, project, {}, transcript);
		await connection.loadInitial();
		expect(connection.descriptor.sessionId).toBe("session-a");
		const historyReads = bridge.historyReads();
		bridge.emit({ type: "session_info_update", sessionId: "session-a", title: "Renamed session" });
		expect(connection.descriptor.title).toBe("Renamed session");
		expect(bridge.historyReads()).toBe(historyReads);
		expect(
			transcript
				.getMessageIds(connection.descriptor.id)
				.map(id => transcript.getMessage(connection.descriptor.id, id)?.message),
		).toEqual([userMessage("A history", 1)]);

		const reloaded = Promise.withResolvers<void>();
		const unsubscribe = connection.subscribe(event => {
			if (
				event.type === "snapshot" &&
				event.snapshot.kind === "local" &&
				event.snapshot.state.sessionId === "session-b" &&
				event.snapshot.sessionSwitching === false
			)
				reloaded.resolve();
		});
		bridge.setSession("session-b");
		bridge.emit({ type: "session_info_update", sessionId: "session-b", title: "session-b" });
		expect(connection.descriptor.sessionId).toBe("session-a");
		expect(connection.getSnapshot()).toMatchObject({ kind: "local", sessionSwitching: true });
		await expect(connection.commands.prompt("stale A draft")).rejects.toThrow("Session is switching");
		await reloaded.promise;

		expect(connection.descriptor.sessionId).toBe("session-b");
		expect(connection.getSnapshot()).toMatchObject({ kind: "local", sessionSwitching: false });
		expect(
			transcript
				.getMessageIds(connection.descriptor.id)
				.map(id => transcript.getMessage(connection.descriptor.id, id)?.message),
		).toEqual([userMessage("B history", 2)]);
		unsubscribe();
		await connection.close();
	});
});
