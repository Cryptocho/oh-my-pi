import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { getMemoriesDir } from "@oh-my-pi/pi-utils";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { RemoteDesktopActionLedger, RemoteDesktopController } from "../src/remote/desktop-controller";
import { createRemoteDesktopHost, type RemoteSessionUi } from "../src/remote/session-host";
import type {
	RemoteAsk,
	RemoteActionAuthorization,
	RemoteActor,
	RemoteDesktopFrame,
	RemoteDesktopHost,
	RemoteAgent,
	RemoteInstanceStatus,
	RemoteSessionProjection,
	RemoteSessionResponse,
} from "../src/remote/protocol";
import type { RemoteReportReply, RemoteReportRequest } from "../src/remote/report-provider";
import type { ResetCreditAccountStatus } from "../src/session/auth-storage";
import { PromptDroppedError, type AgentSession, type AgentSessionEvent } from "../src/session/agent-session";
import { ColdStore } from "../src/session/cold-store";
import { FileSessionStorage } from "../src/session/session-storage";
import type { SessionEntry } from "../src/session/session-entries";
import { projectRemoteMessages, projectRemoteTodos } from "../src/remote/session-projection";
import { extractFileMentions } from "../src/utils/file-mentions";

const owner: RemoteActor = {
	connectionId: "owner-phone-connection",
	identityId: "owner-identity",
	deviceId: "owner-phone",
	name: "Owner",
};

const guest: RemoteActor = {
	connectionId: "guest-phone-connection",
	identityId: "guest-identity",
	deviceId: "guest-phone",
	name: "Guest",
};

function status(sessionId: string): RemoteInstanceStatus {
	return { sessionId, project: "example", title: "session", state: "idle" };
}

function controllerFixture(ledger?: RemoteDesktopActionLedger, instanceId = "instance-1") {
	let sessionId = "session-1";
	let state: RemoteInstanceStatus["state"] = "idle";
	let agents: RemoteAgent[] = [];
	const listeners = new Set<() => void>();
	const frames: RemoteDesktopFrame[] = [];
	const actions: Array<{ action: unknown; actor: RemoteActor }> = [];
	const requests: Array<{ requestId: string; actor: RemoteActor }> = [];
	const openStates: Array<{ sessionId: string; open: boolean }> = [];
	const controlRequestStates: Array<{ sessionId: string; requests: string[] }> = [];
	const host: RemoteDesktopHost = {
		getSessionId: () => sessionId,
		getStatus: () => ({ ...status(sessionId), state }),
		getSnapshot: () => ({ blocks: [{ blockId: "b1", kind: "user", text: "visible" }], agents, todos: [] }),
		subscribe: listener => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		applyAction: async (action, actor) => {
			actions.push({ action, actor });
		},
		createSession: async () => {
			sessionId = "session-2";
			for (const listener of listeners) listener();
			return sessionId;
		},
		onControlRequest: ({ request, actor }) => requests.push({ requestId: request.requestId, actor }),
		onControlStateChanged: current => {
			controlRequestStates.push({
				sessionId,
				requests: current.map(request => request.requestId),
			});
		},
		onControlOpenChanged: (sessionId, open) => openStates.push({ sessionId, open }),
	};
	const controller = new RemoteDesktopController({
		host,
		identityId: "owner-identity",
		deviceId: "owner-desktop",
		instanceId,
		...(ledger ? { ledger } : {}),
		send: frame => frames.push(frame),
	});
	controller.start();
	acknowledgeRegistration(controller, frames);
	return {
		controller,
		host,
		frames,
		actions,
		requests,
		openStates,
		controlRequestStates,
		setSessionId: (id: string) => (sessionId = id),
		setState: (next: RemoteInstanceStatus["state"]) => (state = next),
		setAgents: (next: RemoteAgent[]) => (agents = next),
		emit: () => {
			for (const listener of listeners) listener();
		},
	};
}

function request(controller: RemoteDesktopController, actor: RemoteActor, payload: Record<string, unknown>): void {
	controller.receive({ v: 1, type: "request", from: actor, payload });
}

function response(
	frames: RemoteDesktopFrame[],
	connectionId: string,
	type: RemoteSessionResponse["type"],
): RemoteSessionResponse | undefined {
	const frame = frames.findLast(
		frame => frame.type === "deliver" && frame.to === connectionId && frame.payload.type === type,
	);
	return frame?.type === "deliver" ? frame.payload : undefined;
}

function acknowledgeRegistration(controller: RemoteDesktopController, frames: RemoteDesktopFrame[]): void {
	const registration = frames.findLast(frame => frame.type === "register");
	if (registration?.type === "register") controller.receive({ v: 1, type: "ok", id: registration.id });
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("remote desktop controller", () => {
	test("only the owner can close an instance, and repeated close actions schedule one shutdown", async () => {
		const fixture = controllerFixture();
		let closeRequests = 0;
		const closing = Promise.withResolvers<void>();
		fixture.host.requestCloseInstance = () => {
			closeRequests++;
			return closing.promise;
		};
		request(fixture.controller, owner, { type: "subscribe", id: "close-owner-sub", sessionId: "session-1" });
		request(fixture.controller, guest, { type: "subscribe", id: "close-guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_request",
			id: "close-control-request",
			sessionId: "session-1",
			action: "send",
		});
		expect(fixture.controller.decideControlRequest("close-control-request", "allow_session")).toBe(true);

		request(fixture.controller, guest, {
			type: "action",
			id: "guest-close",
			sessionId: "session-1",
			action: { kind: "close_instance" },
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "guest-close",
			accepted: false,
			code: "owner_only",
		});
		expect(closeRequests).toBe(0);

		request(fixture.controller, owner, {
			type: "action",
			id: "owner-close",
			sessionId: "session-1",
			action: { kind: "close_instance" },
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "owner-close",
			accepted: true,
		});
		request(fixture.controller, owner, {
			type: "action",
			id: "owner-close-again",
			sessionId: "session-1",
			action: { kind: "close_instance" },
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "owner-close-again",
			accepted: true,
		});
		expect(closeRequests).toBe(1);
		closing.resolve();
		fixture.controller.dispose();
	});

	test("a completed failed close attempt can be retried with a new action ID", async () => {
		const fixture = controllerFixture();
		let closeRequests = 0;
		const retryClosing = Promise.withResolvers<void>();
		fixture.host.requestCloseInstance = () => {
			closeRequests++;
			return closeRequests === 1 ? Promise.resolve() : retryClosing.promise;
		};
		request(fixture.controller, owner, { type: "subscribe", id: "close-retry-sub", sessionId: "session-1" });
		request(fixture.controller, owner, {
			type: "action",
			id: "close-first-attempt",
			sessionId: "session-1",
			action: { kind: "close_instance" },
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "close-first-attempt",
			accepted: true,
		});

		request(fixture.controller, owner, {
			type: "action",
			id: "close-retry",
			sessionId: "session-1",
			action: { kind: "close_instance" },
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "close-retry",
			accepted: true,
		});
		expect(closeRequests).toBe(2);
		retryClosing.resolve();
		fixture.controller.dispose();
	});

	test("a close request for a session that is no longer current cannot close the instance", async () => {
		const fixture = controllerFixture();
		let closeRequests = 0;
		const closing = Promise.withResolvers<void>();
		fixture.host.requestCloseInstance = () => {
			closeRequests++;
			return closing.promise;
		};
		request(fixture.controller, owner, { type: "subscribe", id: "close-stale-sub", sessionId: "session-1" });
		fixture.setSessionId("session-2");
		fixture.emit();
		acknowledgeRegistration(fixture.controller, fixture.frames);
		request(fixture.controller, owner, {
			type: "action",
			id: "stale-close",
			sessionId: "session-1",
			action: { kind: "close_instance" },
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "error")).toMatchObject({
			id: "stale-close",
			code: "not_subscribed",
		});
		expect(closeRequests).toBe(0);
		fixture.controller.dispose();
	});

	test("instances without a close lifecycle reject close requests", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, owner, { type: "subscribe", id: "close-unavailable-sub", sessionId: "session-1" });
		request(fixture.controller, owner, {
			type: "action",
			id: "close-unavailable",
			sessionId: "session-1",
			action: { kind: "close_instance" },
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "close-unavailable",
			accepted: false,
			code: "close_unavailable",
		});
		fixture.controller.dispose();
	});

	test("sends live Agent Hub fields only when the agent projection changes", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, owner, { type: "subscribe", id: "agent-sub", sessionId: "session-1" });
		expect(response(fixture.frames, owner.connectionId, "snapshot")).toMatchObject({ agents: [] });

		fixture.setAgents([
			{
				id: "task-name-2",
				title: "task",
				status: "running",
				name: "task-name-2",
				role: "task",
				model: "model-x",
				effort: "high",
				tool: "read",
				intent: "Inspect source",
			},
		]);
		fixture.emit();
		await new Promise(resolve => setTimeout(resolve, 60));
		const liveDelta = response(fixture.frames, owner.connectionId, "delta");
		expect(liveDelta?.type).toBe("delta");
		if (liveDelta?.type !== "delta") throw new Error("Expected Agent Hub delta");
		expect(liveDelta.agents).toEqual([
			{
				id: "task-name-2",
				title: "task",
				status: "running",
				name: "task-name-2",
				role: "task",
				model: "model-x",
				effort: "high",
				tool: "read",
				intent: "Inspect source",
			},
		]);

		fixture.setState("working");
		fixture.emit();
		await new Promise(resolve => setTimeout(resolve, 60));
		const statusDelta = response(fixture.frames, owner.connectionId, "delta");
		expect(statusDelta?.type).toBe("delta");
		if (statusDelta?.type !== "delta") throw new Error("Expected status delta");
		expect(statusDelta.status?.state).toBe("working");
		expect(statusDelta.agents).toBeUndefined();
		fixture.controller.dispose();
	});
	test("keeps resume listing owner-only, pathless, paged, and refuses busy or stale switches", async () => {
		const fixture = controllerFixture();
		const candidates = Array.from({ length: 101 }, (_, index) => ({
			id: `saved-${index}`,
			modifiedAt: 1_800_000_000_000 - index,
			title: `Saved session ${index}`,
			preview: `Prompt ${index}`,
		}));
		const resumed: Array<{ sessionId: string; targetSessionId: string }> = [];
		fixture.host.listResumeSessions = async sessionId => {
			expect(sessionId).toBe("session-1");
			return candidates;
		};
		fixture.host.resumeSession = async (sessionId, targetSessionId) => {
			resumed.push({ sessionId, targetSessionId });
			fixture.setSessionId(targetSessionId);
			fixture.emit();
			return true;
		};
		request(fixture.controller, owner, { type: "subscribe", id: "resume-owner-sub", sessionId: "session-1" });
		request(fixture.controller, guest, { type: "subscribe", id: "resume-guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, { type: "resume_sessions", id: "resume-private", sessionId: "session-1" });
		await flush();
		expect(response(fixture.frames, guest.connectionId, "error")).toMatchObject({
			id: "resume-private",
			code: "owner_required",
		});
		request(fixture.controller, owner, {
			type: "resume_sessions",
			id: "resume-path-rejected",
			sessionId: "session-1",
			path: "/private/session.jsonl",
		});
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "resume-path-rejected",
			accepted: false,
			code: "invalid_request",
		});

		request(fixture.controller, owner, { type: "resume_sessions", id: "resume-page-1", sessionId: "session-1" });
		await flush();
		const firstPage = response(fixture.frames, owner.connectionId, "resume_sessions");
		expect(firstPage).toMatchObject({
			id: "resume-page-1",
			sessionId: "session-1",
			sessions: candidates.slice(0, 100),
			nextCursor: "100",
		});
		expect(firstPage?.type === "resume_sessions" ? "path" in firstPage.sessions[0]! : true).toBe(false);
		request(fixture.controller, owner, {
			type: "resume_sessions",
			id: "resume-page-2",
			sessionId: "session-1",
			cursor: "100",
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "resume_sessions")).toMatchObject({
			id: "resume-page-2",
			sessions: [candidates[100]],
		});

		fixture.setState("working");
		request(fixture.controller, owner, {
			type: "resume_session",
			id: "resume-busy",
			sessionId: "session-1",
			targetSessionId: "saved-100",
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "resume-busy",
			accepted: false,
			code: "session_busy",
		});
		expect(resumed).toEqual([]);

		fixture.setState("idle");
		request(fixture.controller, owner, {
			type: "resume_session",
			id: "resume-target",
			sessionId: "session-1",
			targetSessionId: "saved-100",
		});
		await flush();
		expect(resumed).toEqual([{ sessionId: "session-1", targetSessionId: "saved-100" }]);
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "resume-target",
			accepted: true,
		});
		fixture.controller.dispose();

		const staleFixture = controllerFixture();
		let finishListing!: (sessions: typeof candidates) => void;
		staleFixture.host.listResumeSessions = () =>
			new Promise(resolve => {
				finishListing = resolve;
			});
		request(staleFixture.controller, owner, {
			type: "subscribe",
			id: "resume-stale-sub",
			sessionId: "session-1",
		});
		request(staleFixture.controller, owner, {
			type: "resume_sessions",
			id: "resume-stale-list",
			sessionId: "session-1",
		});
		await flush();
		staleFixture.setSessionId("session-changed");
		staleFixture.emit();
		finishListing(candidates);
		await flush();
		expect(response(staleFixture.frames, owner.connectionId, "error")).toMatchObject({
			id: "resume-stale-list",
			code: "session_changed",
		});
		staleFixture.controller.dispose();
	});

	test("routes only typed goal actions and rejects an unconfirmed drop", async () => {
		const fixture = controllerFixture(undefined, "instance-goal");
		request(fixture.controller, owner, { type: "subscribe", id: "goal-sub", sessionId: "session-1" });

		request(fixture.controller, owner, {
			type: "action",
			id: "goal-set",
			sessionId: "session-1",
			action: { kind: "goal", op: "set", objective: "  Review the session host  " },
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "goal-set",
			accepted: true,
		});
		expect(fixture.actions.at(-1)?.action).toEqual({
			kind: "goal",
			op: "set",
			objective: "Review the session host",
		});

		request(fixture.controller, owner, {
			type: "action",
			id: "goal-drop-unconfirmed",
			sessionId: "session-1",
			action: { kind: "goal", op: "drop" },
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "goal-drop-unconfirmed",
			accepted: false,
			code: "invalid_request",
		});
		expect(fixture.actions).toHaveLength(1);

		request(fixture.controller, owner, {
			type: "action",
			id: "goal-drop-confirmed",
			sessionId: "session-1",
			action: { kind: "goal", op: "drop", confirmed: true },
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "goal-drop-confirmed",
			accepted: true,
		});
		expect(fixture.actions.at(-1)?.action).toEqual({ kind: "goal", op: "drop", confirmed: true });

		request(fixture.controller, owner, {
			type: "action",
			id: "goal-arbitrary",
			sessionId: "session-1",
			action: { kind: "goal", op: "delete-all" },
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "goal-arbitrary",
			accepted: false,
			code: "invalid_request",
		});
		expect(fixture.actions).toHaveLength(2);
		fixture.controller.dispose();
	});

	test("sends terminal tool and TODO states to a subscribed phone in deltas", async () => {
		const longPhase = `Review ${"x".repeat(300)}`;
		let projection: RemoteSessionProjection = {
			blocks: [{ blockId: "todo-call", kind: "tool", title: "todo", text: "todo", state: "running" }],
			agents: [],
			todos: [{ id: "0:0", text: "Inspect project", phase: longPhase, status: "pending" }],
			queuedMessages: { steering: ["Queued follow-up"], followUp: [], liveSteered: 0 },
			promptPreset: "default",
			promptPresets: ["default", "creative"],
		};
		const listeners = new Set<() => void>();
		const frames: RemoteDesktopFrame[] = [];
		const appliedActions: unknown[] = [];
		const host: RemoteDesktopHost = {
			getSessionId: () => "session-1",
			getStatus: () => status("session-1"),
			getSnapshot: () => projection,
			subscribe: listener => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			applyAction: async action => {
				appliedActions.push(action);
			},
			createSession: async () => undefined,
		};
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "owner-desktop",
			instanceId: "instance-terminal-todo",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, owner, { type: "subscribe", id: "todo-sub", sessionId: "session-1" });
		const snapshot = response(frames, owner.connectionId, "snapshot");
		const snapshotPhase = snapshot?.type === "snapshot" ? snapshot.todos[0]?.phase : undefined;
		expect(snapshotPhase).toContain("[output truncated]");
		expect(snapshotPhase?.length).toBeLessThan(longPhase.length);
		expect(snapshot?.type === "snapshot" ? snapshot.queuedMessages : undefined).toEqual({
			steering: ["Queued follow-up"],
			followUp: [],
			liveSteered: 0,
		});
		expect(snapshot?.type === "snapshot" ? snapshot.promptPresets : undefined).toEqual(["default", "creative"]);
		request(controller, owner, {
			type: "action",
			id: "preset-action",
			sessionId: "session-1",
			action: { kind: "prompt_preset", preset: "creative" },
		});
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(response(frames, owner.connectionId, "ack")).toMatchObject({
			id: "preset-action",
			accepted: true,
		});
		expect(appliedActions).toEqual([{ kind: "prompt_preset", preset: "creative" }]);

		projection = {
			...projection,
			blocks: [{ blockId: "todo-call", kind: "tool", title: "todo", text: "todo", state: "done" }],
			todos: [{ id: "0:0", text: "Inspect project", phase: "Review", status: "completed" }],
			queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
			promptPreset: "creative",
		};
		for (const listener of listeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));

		expect(response(frames, owner.connectionId, "delta")).toMatchObject({
			blocks: [{ blockId: "todo-call", state: "done" }],
			todos: [{ id: "0:0", phase: "Review", status: "completed" }],
			queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
			promptPreset: "creative",
		});
		controller.dispose();
	});

	test("projects live Imagine changes without advertising a command catalog", async () => {
		const frames: RemoteDesktopFrame[] = [];
		const listeners = new Set<() => void>();
		let imagineModeEnabled = false;
		const host: RemoteDesktopHost = {
			getSessionId: () => "session-imagine",
			getStatus: () => status("session-imagine"),
			getSnapshot: () => ({
				blocks: [],
				agents: [],
				todos: [],
				imagineModeEnabled,
			}),
			subscribe: listener => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			applyAction: async action => {
				if (action.kind === "set_imagine") {
					imagineModeEnabled = action.enabled;
					for (const listener of listeners) listener();
				}
			},
			createSession: async () => undefined,
		};
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "owner-desktop",
			instanceId: "instance-imagine",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, owner, { type: "subscribe", id: "imagine-owner-sub", sessionId: "session-imagine" });
		request(controller, guest, { type: "subscribe", id: "imagine-guest-sub", sessionId: "session-imagine" });
		const ownerSnapshot = response(frames, owner.connectionId, "snapshot");
		const guestSnapshot = response(frames, guest.connectionId, "snapshot");
		expect(ownerSnapshot?.type === "snapshot" ? ownerSnapshot.imagineModeEnabled : undefined).toBe(false);
		expect(guestSnapshot?.type === "snapshot" ? guestSnapshot.imagineModeEnabled : undefined).toBe(false);
		expect(ownerSnapshot?.type === "snapshot" ? "commands" in ownerSnapshot : false).toBe(false);
		expect(guestSnapshot?.type === "snapshot" ? "commands" in guestSnapshot : false).toBe(false);

		request(controller, owner, {
			type: "action",
			id: "imagine-enable",
			sessionId: "session-imagine",
			action: { kind: "set_imagine", enabled: true },
		});
		await flush();
		expect(response(frames, owner.connectionId, "ack")).toMatchObject({ id: "imagine-enable", accepted: true });
		await new Promise(resolve => setTimeout(resolve, 60));
		expect(response(frames, owner.connectionId, "delta")).toMatchObject({ imagineModeEnabled: true });

		// Local `/imagine off` and imagine://build both use the session setter; the
		// session event must update a subscribed phone without a remote action.
		imagineModeEnabled = false;
		for (const listener of listeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));
		expect(response(frames, owner.connectionId, "delta")).toMatchObject({ imagineModeEnabled: false });
		controller.dispose();
	});

	test("publishes queue, CLI preset, and Imagine changes while the model is silent", async () => {
		const sessionEvents = new Set<(event: AgentSessionEvent) => void>();
		const emittedTypes: string[] = [];
		const frames: RemoteDesktopFrame[] = [];
		let queuedMessages = { steering: [] as string[], followUp: [] as string[], liveSteered: 0 };
		let activePreset = "default";
		let imagineModeEnabled = false;
		const session = {
			agentKind: "main",
			sessionManager: {
				getSessionId: () => "session-queue-silent",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "Silent queue test" }),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
				getBranch: () => [],
			},
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			messages: [],
			isStreaming: false,
			isRunActive: false,
			isCompacting: false,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			get imagineModeEnabled() {
				return imagineModeEnabled;
			},
			getQueuedMessages: () => queuedMessages,
			getGoalModeState: () => undefined,
			get promptPreset() {
				return activePreset;
			},
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				sessionEvents.add(listener);
				return () => sessionEvents.delete(listener);
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
			getSubagentTreeCost: () => 0,
		});
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "owner-desktop",
			instanceId: "instance-queue-silent",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, owner, {
			type: "subscribe",
			id: "queue-silent-sub",
			sessionId: "session-queue-silent",
		});

		const emitQueueUpdate = (next: typeof queuedMessages) => {
			queuedMessages = next;
			const event = {
				type: "queue_update",
				steering: [...next.steering],
				followUp: [...next.followUp],
				liveSteered: next.liveSteered,
			} as AgentSessionEvent;
			emittedTypes.push(event.type);
			for (const listener of sessionEvents) listener(event);
		};
		emitQueueUpdate({ steering: ["queued while idle"], followUp: [], liveSteered: 0 });
		await new Promise(resolve => setTimeout(resolve, 60));
		expect(response(frames, owner.connectionId, "delta")).toMatchObject({
			queuedMessages: {
				steering: ["queued while idle"],
				followUp: [],
				liveSteered: 0,
			},
		});

		emitQueueUpdate({ steering: [], followUp: [], liveSteered: 0 });
		await new Promise(resolve => setTimeout(resolve, 60));
		expect(response(frames, owner.connectionId, "delta")).toMatchObject({
			queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
		});
		activePreset = "creative";
		const presetEvent: AgentSessionEvent = {
			type: "prompt_preset_changed",
			preset: activePreset,
		};
		emittedTypes.push(presetEvent.type);
		for (const listener of sessionEvents) listener(presetEvent);
		await new Promise(resolve => setTimeout(resolve, 60));
		expect(response(frames, owner.connectionId, "delta")).toMatchObject({
			promptPreset: "creative",
		});
		imagineModeEnabled = true;
		const imagineOnEvent: AgentSessionEvent = { type: "imagine_mode_changed", enabled: true };
		emittedTypes.push(imagineOnEvent.type);
		for (const listener of sessionEvents) listener(imagineOnEvent);
		await new Promise(resolve => setTimeout(resolve, 60));
		expect(response(frames, owner.connectionId, "delta")).toMatchObject({ imagineModeEnabled: true });
		imagineModeEnabled = false;
		const buildExitEvent: AgentSessionEvent = { type: "imagine_mode_changed", enabled: false };
		emittedTypes.push(buildExitEvent.type);
		for (const listener of sessionEvents) listener(buildExitEvent);
		await new Promise(resolve => setTimeout(resolve, 60));
		expect(response(frames, owner.connectionId, "delta")).toMatchObject({ imagineModeEnabled: false });
		expect(emittedTypes).toEqual([
			"queue_update",
			"queue_update",
			"prompt_preset_changed",
			"imagine_mode_changed",
			"imagine_mode_changed",
		]);
		const snapshot = response(frames, owner.connectionId, "snapshot");
		expect(snapshot?.type).toBe("snapshot");
		expect(snapshot?.type === "snapshot" ? snapshot.imagineModeEnabled : undefined).toBe(false);
		expect(snapshot?.type === "snapshot" ? "commands" in snapshot : false).toBe(false);
		controller.dispose();
	});

	test("projects effective and global Fast on idle snapshots/deltas and restricts both command paths to the computer owner", async () => {
		const sessionEvents = new Set<(event: AgentSessionEvent) => void>();
		const frames: RemoteDesktopFrame[] = [];
		let fastModeActive = false;
		let globalFastModeEnabled = false;
		const session = {
			sessionManager: {
				getSessionId: () => "session-global-fast",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "Global Fast" }),
				getUsageStatistics: () => ({
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
				}),
				getBranch: () => [],
			},
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			messages: [],
			isStreaming: false,
			isRunActive: false,
			isCompacting: false,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }),
			getGoalModeState: () => undefined,
			isFastModeActive: () => fastModeActive,
			isGlobalFastModeEnabled: () => globalFastModeEnabled,
			setGlobalFastMode: async (enabled: boolean) => {
				globalFastModeEnabled = enabled;
				fastModeActive = enabled;
				return true;
			},
			toggleGlobalFastMode: async () => {
				globalFastModeEnabled = !globalFastModeEnabled;
				fastModeActive = globalFastModeEnabled;
				return true;
			},
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				sessionEvents.add(listener);
				return () => sessionEvents.delete(listener);
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "owner-desktop",
			instanceId: "instance-global-fast",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, owner, {
			type: "subscribe",
			id: "global-fast-sub",
			sessionId: "session-global-fast",
		});
		expect(response(frames, owner.connectionId, "snapshot")).toMatchObject({
			type: "snapshot",
			fastModeActive: false,
			globalFastModeEnabled: false,
			status: { state: "idle" },
		});

		fastModeActive = true;
		globalFastModeEnabled = true;
		const fastEvent = {
			type: "fast_mode_changed",
			active: true,
			enabled: true,
			globalEnabled: true,
			source: "automatic",
		} as AgentSessionEvent;
		for (const listener of sessionEvents) listener(fastEvent);
		await new Promise(resolve => setTimeout(resolve, 60));
		expect(response(frames, owner.connectionId, "delta")).toMatchObject({
			type: "delta",
			fastModeActive: true,
			globalFastModeEnabled: true,
		});

		const sendOwnerAction = async (id: string, action: unknown) => {
			request(controller, owner, {
				type: "action",
				id,
				sessionId: "session-global-fast",
				action,
			});
			await flush();
			expect(response(frames, owner.connectionId, "ack")).toMatchObject({ id, accepted: true });
		};
		const ownerAuthorization: RemoteActionAuthorization = {
			isOwner: true,
			isAuthorized: () => true,
			onRevoke: () => () => {},
		};
		const guestAuthorization: RemoteActionAuthorization = {
			isOwner: false,
			isAuthorized: () => true,
			onRevoke: () => () => {},
		};
		await expect(
			host.applyAction({ kind: "send", text: "/globalfast off" }, guest, guestAuthorization),
		).rejects.toThrow("Only the computer owner can change Global Fast.");
		await expect(
			host.applyAction({ kind: "global_fast", enabled: false }, guest, guestAuthorization),
		).rejects.toThrow("Only the computer owner can change Global Fast.");
		await expect(host.applyAction({ kind: "global_fast" }, guest, guestAuthorization)).rejects.toThrow(
			"Only the computer owner can change Global Fast.",
		);
		expect(globalFastModeEnabled).toBe(true);

		await sendOwnerAction("global-fast-structured", { kind: "global_fast", enabled: false });
		expect(globalFastModeEnabled).toBe(false);
		await sendOwnerAction("global-fast-structured-toggle", { kind: "global_fast" });
		expect(globalFastModeEnabled).toBe(true);

		await sendOwnerAction("global-fast-toggle", { kind: "send", text: "/globalfast toggle" });
		expect(globalFastModeEnabled).toBe(false);
		await sendOwnerAction("global-fast-off", { kind: "send", text: "/globalfast off" });
		expect(globalFastModeEnabled).toBe(false);
		await expect(
			host.applyAction(
				{
					kind: "send",
					text: "/globalfast on",
					files: [{ name: "notes.txt", mime: "text/plain", bytes: Uint8Array.of(65) }],
				},
				owner,
				ownerAuthorization,
			),
		).rejects.toThrow("Global Fast does not accept attachments.");
		expect(globalFastModeEnabled).toBe(false);
		await sendOwnerAction("global-fast-on", { kind: "send", text: "/globalfast on" });
		expect(globalFastModeEnabled).toBe(true);
		await expect(
			host.applyAction({ kind: "global_fast", enabled: null as unknown as boolean }, owner, ownerAuthorization),
		).rejects.toThrow("Global Fast needs an on/off value.");
		await expect(
			host.applyAction({ kind: "send", text: "/globalfast maybe" }, owner, ownerAuthorization),
		).rejects.toThrow("Usage: /globalfast [on|off|toggle]");
		controller.dispose();
	});

	test("projects queued user messages and prompt preset names without exposing preset contents", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-preset-"));
		const promptSecret = "private prompt file contents must stay on the desktop";
		try {
			await fs.mkdir(path.join(agentDir, "prompts", "creative"), { recursive: true });
			await fs.writeFile(path.join(agentDir, "prompts", "creative", "SYSTEM_TEMPLATE.md"), promptSecret);
			let selectedPreset = "creative";
			let queuedMessages = {
				steering: ["queued prompt"],
				followUp: ["after yield"],
				liveSteered: 1,
			};
			const session = {
				sessionManager: {
					getSessionId: () => "session-preset",
					getBranch: () => [],
				},
				settings: { getAgentDir: () => agentDir },
				promptPresetAgentDir: agentDir,
				messages: [],
				isStreaming: false,
				getQueuedMessages: () => queuedMessages,
				getAvailableModels: () => [],
				getAvailableEffortSelectors: () => [],
				getGoalModeState: () => undefined,
				get promptPreset() {
					return selectedPreset;
				},
				setPromptPreset: async (preset: string) => {
					selectedPreset = preset;
				},
			} as unknown as AgentSession;
			const host = createRemoteDesktopHost(session, {
				getAsk: () => undefined,
				answerAsk: () => false,
				getAgents: () => [],
				getTodos: () => [],
			});
			await new Promise(resolve => setTimeout(resolve, 0));

			const snapshot = host.getSnapshot();
			expect(snapshot.queuedMessages).toEqual({
				steering: ["queued prompt"],
				followUp: ["after yield"],
				liveSteered: 1,
			});
			expect(snapshot.promptPreset).toBe("creative");
			expect(snapshot.promptPresets).toEqual(["default", "creative"]);
			expect(JSON.stringify(snapshot)).not.toContain(promptSecret);

			await expect(host.applyAction({ kind: "prompt_preset", preset: "../private" }, owner)).rejects.toThrow(
				"That prompt preset is not available in this session.",
			);
			await host.applyAction({ kind: "prompt_preset", preset: "default" }, owner);
			expect(selectedPreset).toBe("default");
			let authorized = true;
			const authorization: RemoteActionAuthorization = {
				isAuthorized: () => authorized,
				onRevoke: () => () => {},
			};
			const pendingPreset = host.applyAction({ kind: "prompt_preset", preset: "creative" }, owner, authorization);
			authorized = false;
			await expect(pendingPreset).rejects.toThrow(
				"Remote control was revoked before the prompt preset change started.",
			);
			expect(selectedPreset).toBe("default");

			queuedMessages = { steering: [], followUp: [], liveSteered: 0 };
			expect(host.getSnapshot().queuedMessages).toEqual({
				steering: [],
				followUp: [],
				liveSteered: 0,
			});
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("sends complete chat text through bounded UTF-8 block-text chunks", async () => {
		const boundaryText = "中".repeat(2_731);
		const oversizedText = "界".repeat(1_400_000);
		const toolText = "tool-output ".repeat(900);
		const blockTexts = new Map([
			["user-boundary\u0000text", boundaryText],
			["user-boundary\u0000editableText", boundaryText],
			["assistant-oversized\u0000text", oversizedText],
		]);
		const frames: RemoteDesktopFrame[] = [];
		const host: RemoteDesktopHost = {
			getSessionId: () => "session-1",
			getStatus: () => status("session-1"),
			getSnapshot: () => ({
				blocks: [
					{
						blockId: "user-boundary",
						kind: "user",
						text: boundaryText,
						editableText: boundaryText,
					},
					{ blockId: "assistant-oversized", kind: "assistant", text: oversizedText },
					{ blockId: "tool-output", kind: "tool", text: toolText },
				],
				agents: [],
				todos: [],
			}),
			getBlockText: (blockId, field) => blockTexts.get(`${blockId}\u0000${field}`),
			subscribe: () => () => {},
			applyAction: async () => {},
			createSession: async () => undefined,
		};
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "owner-desktop",
			instanceId: "instance-block-text",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, owner, { type: "subscribe", id: "block-text-sub", sessionId: "session-1" });

		const snapshot = response(frames, owner.connectionId, "snapshot");
		expect(snapshot?.type).toBe("snapshot");
		if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot");
		const userBlock = snapshot.blocks.find(block => block.blockId === "user-boundary");
		const oversizedBlock = snapshot.blocks.find(block => block.blockId === "assistant-oversized");
		const toolBlock = snapshot.blocks.find(block => block.blockId === "tool-output");
		expect(userBlock?.textBytes).toBe(Buffer.byteLength(boundaryText));
		expect(userBlock?.text).toBe("中".repeat(2_730));
		expect(userBlock?.text).not.toContain("[output truncated]");
		expect(userBlock?.editableTextBytes).toBe(Buffer.byteLength(boundaryText));
		expect(userBlock?.editableText).toBeUndefined();
		expect(oversizedBlock?.textBytes).toBe(Buffer.byteLength(oversizedText));
		expect(oversizedBlock?.text).toBe("界".repeat(2_730));
		expect(toolBlock?.textBytes).toBeUndefined();
		expect(toolBlock?.text).toContain("[output truncated]");
		expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThan(4 * 1024 * 1024);

		const fetchFullText = async (
			blockId: string,
			field: "text" | "editableText",
			fullText: string,
			initialText: string,
		): Promise<string> => {
			let text = initialText;
			let offset = Buffer.byteLength(text, "utf8");
			const totalBytes = Buffer.byteLength(fullText, "utf8");
			let requestId = 0;
			while (offset < totalBytes) {
				const id = `${blockId}-${field}-${requestId++}`;
				request(controller, owner, {
					type: "block_text",
					id,
					sessionId: "session-1",
					blockId,
					field,
					offset,
					limit: 64 * 1024,
				});
				await flush();
				const reply = frames.findLast(
					frame =>
						frame.type === "deliver" &&
						frame.to === owner.connectionId &&
						frame.payload.type === "block_text" &&
						frame.payload.id === id,
				);
				if (reply?.type !== "deliver" || reply.payload.type !== "block_text") {
					throw new Error("Expected block-text response");
				}
				expect(reply.payload.offset).toBe(offset);
				expect(reply.payload.totalBytes).toBe(totalBytes);
				expect(Buffer.byteLength(JSON.stringify(reply), "utf8")).toBeLessThan(4 * 1024 * 1024);
				text += reply.payload.text;
				offset += Buffer.byteLength(reply.payload.text, "utf8");
				expect(offset).toBeLessThanOrEqual(totalBytes);
			}
			return text;
		};

		expect(await fetchFullText("user-boundary", "text", boundaryText, userBlock!.text)).toBe(boundaryText);
		expect(await fetchFullText("user-boundary", "editableText", boundaryText, "")).toBe(boundaryText);
		expect(await fetchFullText("assistant-oversized", "text", oversizedText, oversizedBlock!.text)).toBe(
			oversizedText,
		);
		controller.dispose();
	});

	test("removes an evicted running tool block from phone deltas", async () => {
		const oldTask = {
			blockId: "old-task",
			kind: "tool" as const,
			title: "task",
			text: "1 line",
			state: "running" as const,
		};
		const retainedBlocks = Array.from({ length: 99 }, (_, index) => ({
			blockId: `block-${index}`,
			kind: "assistant" as const,
			text: `message ${index}`,
		}));
		let projection: RemoteSessionProjection = {
			blocks: [oldTask, ...retainedBlocks],
			agents: [],
			todos: [],
		};
		const listeners = new Set<() => void>();
		const frames: RemoteDesktopFrame[] = [];
		const host: RemoteDesktopHost = {
			getSessionId: () => "session-1",
			getStatus: () => status("session-1"),
			getSnapshot: () => projection,
			subscribe: listener => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			applyAction: async () => {},
			createSession: async () => undefined,
		};
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "owner-desktop",
			instanceId: "instance-tool-eviction",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, owner, { type: "subscribe", id: "eviction-sub", sessionId: "session-1" });

		projection = {
			...projection,
			blocks: [...retainedBlocks, { blockId: "new-message", kind: "assistant", text: "next" }],
		};
		for (const listener of listeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));

		expect(response(frames, owner.connectionId, "delta")).toMatchObject({ remove: ["old-task"] });
		controller.dispose();
	});

	test("keeps a new-session subscription when session change notification arrives late", async () => {
		let sessionId = "session-1";
		let operation:
			| { operationId: string; kind: "compact"; state: "failed"; code: string; actor: { name: string } }
			| undefined;
		const listeners = new Set<() => void>();
		const frames: RemoteDesktopFrame[] = [];
		const host: RemoteDesktopHost = {
			getSessionId: () => sessionId,
			getStatus: () => status(sessionId),
			getSnapshot: () => ({ blocks: [], agents: [], todos: [] }),
			getPrivateSnapshot: () => (operation ? { operations: [operation] } : {}),
			subscribe: listener => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			applyAction: async (action, actor) => {
				if (action.kind !== "compact") return;
				operation = {
					operationId: action.operationId,
					kind: "compact",
					state: "failed",
					code: "nothing_to_compact",
					actor: { name: actor.name },
				};
				for (const listener of listeners) listener();
			},
			createSession: async () => undefined,
		};
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "owner-desktop",
			instanceId: "instance-late-session",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, owner, { type: "subscribe", id: "subscribe-old", sessionId });
		sessionId = "session-2";
		request(controller, owner, { type: "subscribe", id: "subscribe-new", sessionId });
		const newSnapshot = response(frames, owner.connectionId, "snapshot");
		expect(newSnapshot?.type === "snapshot" ? newSnapshot.sessionId : undefined).toBe("session-2");
		expect(response(frames, owner.connectionId, "subscribed")).toMatchObject({
			id: "subscribe-new",
			sessionId: "session-2",
		});
		// The session manager may notify the controller after the new session subscription
		// has already completed; that notification must not tear the subscription back down.
		for (const listener of listeners) listener();
		acknowledgeRegistration(controller, frames);

		const operationId = "compact-new-session";
		request(controller, owner, {
			type: "action",
			id: "compact-new-session-request",
			sessionId: "session-2",
			action: { kind: "compact", operationId },
		});
		await new Promise(resolve => setTimeout(resolve, 80));

		expect(response(frames, owner.connectionId, "ack")).toMatchObject({
			id: "compact-new-session-request",
			accepted: true,
		});
		const delta = frames.findLast(
			frame =>
				frame.type === "deliver" &&
				frame.to === owner.connectionId &&
				frame.payload.type === "delta" &&
				frame.payload.sessionId === "session-2" &&
				frame.payload.operations?.some(item => item.operationId === operationId),
		);
		expect(delta?.type).toBe("deliver");
		controller.dispose();
	});

	test("notifies phones when a live Ask appears and the run completes", async () => {
		let currentStatus = status("session-1");
		let currentAsk: RemoteSessionProjection["ask"];
		const listeners = new Set<() => void>();
		const frames: RemoteDesktopFrame[] = [];
		const host: RemoteDesktopHost = {
			getSessionId: () => "session-1",
			getStatus: () => currentStatus,
			getSnapshot: () => ({ blocks: [], agents: [], todos: [], ask: currentAsk }),
			subscribe: listener => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			applyAction: async () => {},
			createSession: async () => "session-2",
		};
		const controller = new RemoteDesktopController({
			host,
			identityId: "owner-identity",
			deviceId: "owner-desktop",
			instanceId: "instance-notify",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, guest, { type: "subscribe", id: "notify-sub", sessionId: "session-1" });

		currentStatus = { ...currentStatus, state: "waiting" };
		currentAsk = { askId: "ask-1", title: "Question", questions: [] };
		for (const listener of listeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));
		currentStatus = { ...currentStatus, state: "working" };
		currentAsk = undefined;
		for (const listener of listeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));
		currentStatus = { ...currentStatus, state: "idle" };
		for (const listener of listeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));

		expect(
			frames.filter(frame => frame.type === "notify").map(frame => frame.type === "notify" && frame.kind),
		).toEqual(["ask", "complete"]);
		controller.dispose();
	});

	test("refreshes model/effort choices in a same-session delta without replacing the snapshot", async () => {
		let currentStatus: RemoteInstanceStatus = { ...status("session-1"), model: "openai/fast", effort: "low" };
		let currentProjection: RemoteSessionProjection = {
			blocks: [],
			agents: [],
			todos: [],
			models: ["openai/fast", "openai/reasoning"],
			efforts: ["low"],
		};
		const listeners = new Set<() => void>();
		const frames: RemoteDesktopFrame[] = [];
		const host: RemoteDesktopHost = {
			getSessionId: () => "session-1",
			getStatus: () => currentStatus,
			getSnapshot: () => currentProjection,
			subscribe: listener => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			applyAction: async () => {},
			createSession: async () => "session-2",
		};
		const controller = new RemoteDesktopController({
			host,
			identityId: "owner-identity",
			deviceId: "owner-desktop",
			instanceId: "instance-model-refresh",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, guest, { type: "subscribe", id: "model-sub", sessionId: "session-1" });
		currentStatus = { ...currentStatus, model: "openai/reasoning", effort: "high" };
		currentProjection = { ...currentProjection, efforts: ["auto", "high", "max"] };
		for (const listener of listeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));

		expect(response(frames, guest.connectionId, "delta")).toMatchObject({
			status: { model: "openai/reasoning", effort: "high" },
			efforts: ["auto", "high", "max"],
		});
		expect(response(frames, guest.connectionId, "delta")).not.toHaveProperty("models");
		expect(
			frames.filter(
				frame => frame.type === "deliver" && frame.to === guest.connectionId && frame.payload.type === "snapshot",
			),
		).toHaveLength(1);
		controller.dispose();
	});

	test("routes owner and non-owner reports without granting session control", async () => {
		const frames: RemoteDesktopFrame[] = [];
		const listeners = new Set<() => void>();
		const calls: Array<{
			id: string;
			report: RemoteReportRequest["report"];
			range?: RemoteReportRequest["range"];
			refresh?: boolean;
			actor: RemoteActor;
		}> = [];
		const host: RemoteDesktopHost = {
			getSessionId: () => "session-1",
			getStatus: () => status("session-1"),
			getSnapshot: () => ({ blocks: [], agents: [], todos: [] }),
			subscribe: listener => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			applyAction: async () => {},
			createSession: async () => undefined,
		};
		const report: RemoteReportReply = {
			type: "report",
			id: "usage-1",
			instanceId: "instance-report",
			report: "usage",
			data: {
				snapshotSource: "session",
				snapshotAt: 1,
				providers: [],
				activity: {
					from: "2026-12-23",
					through: "2026-12-23",
					costAvailable: false,
					totalRequests: 0,
					totalTokens: 0,
					totalCost: 0,
					daily: [],
				},
				truncated: false,
			},
		};
		const controller = new RemoteDesktopController({
			host,
			identityId: "owner-identity",
			deviceId: "owner-desktop",
			instanceId: "instance-report",
			computerId: "computer-1",
			reports: {
				handle: async (payload, actor) => {
					calls.push({
						id: payload.id,
						report: payload.report,
						...(payload.range !== undefined ? { range: payload.range } : {}),
						...(payload.refresh !== undefined ? { refresh: payload.refresh } : {}),
						actor,
					});
					return { ...report, id: payload.id };
				},
			},
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, guest, {
			type: "report",
			id: "dashboard-1",
			computerId: "computer-1",
			instanceId: "instance-report",
			report: "dashboard",
			range: "7d",
		});
		request(controller, guest, {
			type: "report",
			id: "guest-usage-1",
			computerId: "computer-1",
			instanceId: "instance-report",
			report: "usage",
		});
		request(controller, owner, {
			type: "report",
			id: "usage-1",
			computerId: "computer-1",
			instanceId: "instance-report",
			report: "usage",
			refresh: true,
		});
		request(controller, guest, {
			type: "action",
			id: "guest-control-1",
			sessionId: "session-1",
			action: { kind: "send", text: "not allowed" },
		});
		await flush();

		expect(calls).toEqual([
			{
				id: "dashboard-1",
				report: "dashboard",
				range: "7d",
				actor: guest,
			},
			{ id: "guest-usage-1", report: "usage", actor: guest },
			{ id: "usage-1", report: "usage", refresh: true, actor: owner },
		]);
		expect(response(frames, owner.connectionId, "report")).toEqual(report);
		expect(response(frames, guest.connectionId, "report")).toEqual({ ...report, id: "guest-usage-1" });
		expect(response(frames, guest.connectionId, "error")).toMatchObject({
			id: "guest-control-1",
			code: "not_subscribed",
		});
		expect(frames.filter(frame => frame.type === "deliver" && frame.payload.type === "report")).toHaveLength(3);
		expect(
			frames.some(
				frame => frame.type === "deliver" && frame.to === guest.connectionId && frame.payload.type === "ack",
			),
		).toBe(false);
		controller.dispose();
	});

	test("quota reset stays owner-only and independent from session grants", async () => {
		const frames: RemoteDesktopFrame[] = [];
		const calls: string[] = [];
		const host: RemoteDesktopHost = {
			getSessionId: () => "session-1",
			getStatus: () => status("session-1"),
			getSnapshot: () => ({ blocks: [], agents: [], todos: [] }),
			subscribe: () => () => {},
			applyAction: async () => {},
			listQuotaResetOptions: async actor => {
				calls.push(`list:${actor.identityId}`);
				return [
					{
						selectionId: "opaque-selection",
						provider: "openai-codex",
						providerLabel: "Codex",
						label: "active account",
						availableCount: 1,
						redeemableCount: 1,
						active: true,
					},
				];
			},
			redeemQuotaReset: async (actor, selectionId) => {
				calls.push(`redeem:${actor.identityId}:${selectionId}`);
				return { ok: true, code: "reset" };
			},
			createSession: async () => undefined,
		};
		const controller = new RemoteDesktopController({
			host,
			identityId: "owner-identity",
			deviceId: "owner-desktop",
			instanceId: "instance-reset",
			computerId: "computer-1",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, guest, {
			type: "quota_reset",
			id: "guest-reset-list",
			computerId: "computer-1",
			instanceId: "instance-reset",
			action: "list",
		});
		request(controller, owner, {
			type: "quota_reset",
			id: "owner-reset-list",
			computerId: "computer-1",
			instanceId: "instance-reset",
			action: "list",
		});
		request(controller, owner, {
			type: "quota_reset",
			id: "owner-reset-wrong-computer",
			computerId: "other-computer",
			instanceId: "instance-reset",
			action: "list",
		});
		await flush();

		expect(response(frames, guest.connectionId, "error")).toMatchObject({
			id: "guest-reset-list",
			code: "owner_required",
		});
		expect(response(frames, owner.connectionId, "quota_reset")).toMatchObject({
			id: "owner-reset-list",
			action: "list",
			options: [{ selectionId: "opaque-selection" }],
		});
		expect(response(frames, owner.connectionId, "error")).toMatchObject({
			id: "owner-reset-wrong-computer",
			code: "wrong_computer",
		});
		expect(calls).toEqual(["list:owner-identity"]);

		request(controller, guest, {
			type: "quota_reset",
			id: "guest-reset-redeem",
			computerId: "computer-1",
			instanceId: "instance-reset",
			action: "redeem",
			selectionId: "opaque-selection",
		});
		request(controller, owner, {
			type: "quota_reset",
			id: "owner-reset-redeem",
			computerId: "computer-1",
			instanceId: "instance-reset",
			action: "redeem",
			selectionId: "opaque-selection",
		});
		await flush();
		expect(response(frames, guest.connectionId, "error")).toMatchObject({
			id: "guest-reset-redeem",
			code: "owner_required",
		});
		expect(response(frames, owner.connectionId, "quota_reset")).toMatchObject({
			id: "owner-reset-redeem",
			action: "redeem",
			ok: true,
			code: "reset",
		});
		expect(calls).toEqual(["list:owner-identity", "redeem:owner-identity:opaque-selection"]);
		controller.dispose();
	});

	test("keeps private BTW and operation deltas from advancing another subscriber's sequence", async () => {
		let blockText = "shared";
		let ownerBtwTopics: RemoteSessionProjection["btwTopics"] = [];
		let ownerOperations: RemoteSessionProjection["operations"] = [];
		const listeners = new Set<() => void>();
		const frames: RemoteDesktopFrame[] = [];
		const host: RemoteDesktopHost = {
			getSessionId: () => "session-1",
			getStatus: () => status("session-1"),
			getSnapshot: () => ({
				blocks: [{ blockId: "b1", kind: "user", text: blockText }],
				agents: [],
				todos: [],
			}),
			getPrivateSnapshot: actor =>
				actor.deviceId === owner.deviceId ? { btwTopics: ownerBtwTopics, operations: ownerOperations } : {},
			subscribe: listener => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			applyAction: async () => {},
			createSession: async () => undefined,
		};
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "owner-desktop",
			instanceId: "instance-private-seq",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, owner, { type: "subscribe", id: "owner-seq", sessionId: "session-1" });
		request(controller, guest, { type: "subscribe", id: "guest-seq", sessionId: "session-1" });
		ownerBtwTopics = [
			{
				topicId: "private-topic",
				status: "running",
				turns: [{ question: "private question", answer: "Thinking", status: "running" }],
			},
		];
		ownerOperations = [{ operationId: "btw-1", kind: "btw", state: "running" }];
		for (const listener of listeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));

		expect(response(frames, owner.connectionId, "delta")).toMatchObject({
			seq: 1,
			btwTopics: ownerBtwTopics,
			operations: ownerOperations,
		});
		expect(response(frames, guest.connectionId, "delta")).toBeUndefined();
		blockText = "shared update";
		for (const listener of listeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));

		expect(response(frames, guest.connectionId, "delta")).toMatchObject({
			seq: 1,
			blocks: [{ text: "shared update" }],
		});
		expect(response(frames, owner.connectionId, "delta")).toMatchObject({
			seq: 2,
			blocks: [{ text: "shared update" }],
		});
		controller.dispose();
	});

	test("blocks read-only mutations and only grants the requesting device after an owner decision", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, owner, { type: "subscribe", id: "owner-sub", sessionId: "session-1" });
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		expect(response(fixture.frames, guest.connectionId, "snapshot")).toMatchObject({ rights: { mode: "read" } });

		request(fixture.controller, guest, {
			type: "action",
			id: "blocked",
			sessionId: "session-1",
			action: { kind: "send", text: "not allowed" },
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "blocked",
			accepted: false,
			code: "read_only",
		});
		request(fixture.controller, guest, {
			type: "action",
			id: "blocked-btw",
			sessionId: "session-1",
			action: { kind: "btw", operation: "history" },
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "blocked-btw",
			accepted: false,
			code: "read_only",
		});
		expect(fixture.actions).toHaveLength(0);

		request(fixture.controller, guest, {
			type: "control_request",
			id: "request-1",
			sessionId: "session-1",
			action: "send",
		});
		expect(fixture.requests).toEqual([{ requestId: "request-1", actor: guest }]);
		expect(fixture.controller.getControlRequests("session-1")).toMatchObject([{ requestId: "request-1" }]);
		expect(fixture.controller.getControlRequests("session-2")).toBeUndefined();
		expect(response(fixture.frames, owner.connectionId, "control_request")).toMatchObject({
			request: { requestId: "request-1", deviceId: guest.deviceId },
		});
		expect(fixture.controller.decideControlRequest("request-1", "allow_session")).toBe(true);
		expect(response(fixture.frames, guest.connectionId, "rights")).toMatchObject({ rights: { mode: "control" } });

		request(fixture.controller, guest, {
			type: "action",
			id: "allowed",
			sessionId: "session-1",
			action: { kind: "send", text: "hello" },
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({ id: "allowed", accepted: true });
		expect(fixture.actions).toEqual([{ action: { kind: "send", text: "hello" }, actor: guest }]);
		request(fixture.controller, guest, {
			type: "action",
			id: "allowed-btw",
			sessionId: "session-1",
			action: {
				kind: "btw",
				operation: "ask",
				operationId: "question-1",
				question: "What did I miss?",
			},
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "allowed-btw",
			accepted: true,
		});
		expect(fixture.actions.at(-1)).toEqual({
			action: {
				kind: "btw",
				operation: "ask",
				operationId: "question-1",
				question: "What did I miss?",
				images: undefined,
			},
			actor: guest,
		});

		const grantedRights = response(fixture.frames, guest.connectionId, "rights");
		const grantId =
			grantedRights?.type === "rights" && grantedRights.rights.mode === "control"
				? grantedRights.rights.grant.grantId
				: undefined;
		expect(grantId).toBeTruthy();
		expect(fixture.controller.revokeGrant(grantId!)).toBe(true);
		request(fixture.controller, guest, {
			type: "action",
			id: "blocked-again",
			sessionId: "session-1",
			action: { kind: "interrupt" },
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "blocked-again",
			accepted: false,
			code: "read_only",
		});
	});

	test("open-session access is owner-scoped, revocable, and does not replace explicit /new approval", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, owner, { type: "subscribe", id: "owner-sub", sessionId: "session-1" });
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		expect(response(fixture.frames, guest.connectionId, "snapshot")).toMatchObject({
			sessionId: "session-1",
			controlOpen: false,
		});

		request(fixture.controller, guest, {
			type: "control_open",
			id: "guest-open",
			sessionId: "session-1",
			open: true,
		});
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "guest-open",
			accepted: false,
			code: "owner_only",
		});

		request(fixture.controller, owner, {
			type: "control_open",
			id: "owner-open",
			sessionId: "session-1",
			open: true,
		});
		expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
			id: "owner-open",
			accepted: true,
		});
		expect(response(fixture.frames, guest.connectionId, "control_state")).toMatchObject({
			sessionId: "session-1",
			open: true,
		});
		expect(fixture.openStates).toEqual([
			{ sessionId: "session-1", open: false },
			{ sessionId: "session-1", open: true },
		]);

		request(fixture.controller, guest, {
			type: "control_request",
			id: "open-takeover",
			sessionId: "session-1",
			action: "send",
		});
		expect(response(fixture.frames, guest.connectionId, "control_decision")).toMatchObject({
			requestId: "open-takeover",
			decision: "allow_session",
		});
		const openRights = response(fixture.frames, guest.connectionId, "rights");
		expect(openRights).toMatchObject({
			rights: { mode: "control", grant: { source: "open", deviceId: guest.deviceId } },
		});
		expect(response(fixture.frames, owner.connectionId, "control_request")).toBeUndefined();

		request(fixture.controller, guest, {
			type: "action",
			id: "open-new-session",
			sessionId: "session-1",
			action: { kind: "new_session" },
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "open-new-session",
			accepted: false,
			code: "explicit_grant_required",
		});
		expect(fixture.host.getSessionId()).toBe("session-1");

		request(fixture.controller, owner, {
			type: "control_open",
			id: "owner-close",
			sessionId: "session-1",
			open: false,
		});
		expect(response(fixture.frames, guest.connectionId, "control_state")).toMatchObject({
			sessionId: "session-1",
			open: false,
		});
		expect(fixture.openStates).toEqual([
			{ sessionId: "session-1", open: false },
			{ sessionId: "session-1", open: true },
			{ sessionId: "session-1", open: false },
		]);
		expect(response(fixture.frames, guest.connectionId, "rights")).toMatchObject({
			rights: { mode: "read" },
		});

		request(fixture.controller, guest, {
			type: "control_request",
			id: "manual-fallback",
			sessionId: "session-1",
			action: "new_session",
		});
		expect(response(fixture.frames, owner.connectionId, "control_request")).toMatchObject({
			request: { requestId: "manual-fallback" },
		});
		expect(fixture.controlRequestStates.at(-1)).toEqual({
			sessionId: "session-1",
			requests: ["manual-fallback"],
		});
		expect(fixture.controller.decideControlRequest("manual-fallback", "allow_session", "session-2")).toBe(false);
		expect(fixture.controller.decideControlRequest("manual-fallback", "allow_session")).toBe(true);
		expect(fixture.controller.getControlRequests("session-1")).toEqual([]);
		expect(fixture.controlRequestStates.at(-1)).toEqual({ sessionId: "session-1", requests: [] });
		const manualRights = response(fixture.frames, guest.connectionId, "rights");
		expect(manualRights).toMatchObject({ rights: { mode: "control" } });
		expect(
			manualRights?.type === "rights" && manualRights.rights.mode === "control"
				? manualRights.rights.grant.source
				: "not-control",
		).toBeUndefined();

		request(fixture.controller, owner, {
			type: "control_open",
			id: "owner-reopen",
			sessionId: "session-1",
			open: true,
		});
		request(fixture.controller, owner, {
			type: "control_open",
			id: "owner-reclose",
			sessionId: "session-1",
			open: false,
		});
		const rightsAfterManualClose = response(fixture.frames, guest.connectionId, "rights");
		expect(rightsAfterManualClose).toMatchObject({ rights: { mode: "control" } });
		expect(
			rightsAfterManualClose?.type === "rights" && rightsAfterManualClose.rights.mode === "control"
				? rightsAfterManualClose.rights.grant.source
				: "not-control",
		).toBeUndefined();
	});

	test("open control expires on session change and stale manual requests resolve expired", () => {
		const fixture = controllerFixture();
		request(fixture.controller, owner, { type: "subscribe", id: "owner-sub", sessionId: "session-1" });
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_request",
			id: "pending-before-open",
			sessionId: "session-1",
			action: "send",
		});
		request(fixture.controller, owner, {
			type: "control_open",
			id: "open-pending",
			sessionId: "session-1",
			open: true,
		});
		expect(response(fixture.frames, guest.connectionId, "control_decision")).toMatchObject({
			requestId: "pending-before-open",
			decision: "allow_session",
		});
		expect(response(fixture.frames, guest.connectionId, "rights")).toMatchObject({
			rights: { mode: "control", grant: { source: "open" } },
		});

		request(fixture.controller, owner, {
			type: "control_open",
			id: "close-before-change",
			sessionId: "session-1",
			open: false,
		});
		request(fixture.controller, guest, {
			type: "control_request",
			id: "stale-pending",
			sessionId: "session-1",
			action: "send",
		});
		fixture.setSessionId("session-2");
		fixture.emit();
		expect(fixture.controller.getControlOpen("session-1")).toBeUndefined();
		expect(fixture.controller.getControlOpen("session-2")).toBe(false);
		expect(response(fixture.frames, guest.connectionId, "control_decision")).toMatchObject({
			requestId: "stale-pending",
			decision: "expired",
		});
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub-2", sessionId: "session-2" });
		expect(response(fixture.frames, guest.connectionId, "snapshot")).toMatchObject({
			sessionId: "session-2",
			controlOpen: false,
			rights: { mode: "read" },
		});
		request(fixture.controller, guest, {
			type: "control_request",
			id: "stale-pending",
			sessionId: "session-2",
			action: "send",
		});
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "stale-pending",
			accepted: true,
		});
		expect(response(fixture.frames, guest.connectionId, "control_decision")).toMatchObject({
			sessionId: "session-2",
			requestId: "stale-pending",
			decision: "expired",
		});
	});

	test("deduplicates control requests per device and revoke leaves no duplicate grant", () => {
		const fixture = controllerFixture();
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_request",
			id: "request-1",
			sessionId: "session-1",
			action: "send input",
		});
		request(fixture.controller, guest, {
			type: "control_request",
			id: "request-2",
			sessionId: "session-1",
			action: "send another input",
		});
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "request-2",
			accepted: false,
			code: "request_pending",
		});
		expect(fixture.controller.decideControlRequest("request-1", "allow_session")).toBe(true);
		const rights = response(fixture.frames, guest.connectionId, "rights");
		const grantId =
			rights?.type === "rights" && rights.rights.mode === "control" ? rights.rights.grant.grantId : undefined;
		expect(grantId).toBeString();
		request(fixture.controller, guest, {
			type: "control_request",
			id: "request-3",
			sessionId: "session-1",
			action: "send more input",
		});
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "request-3",
			accepted: false,
			code: "already_controlled",
		});
		expect(fixture.controller.revokeGrant(grantId!)).toBe(true);
		expect(response(fixture.frames, guest.connectionId, "rights")).toMatchObject({
			type: "rights",
			rights: { mode: "read" },
		});
	});

	test("rechecks owner-only decisions and deduplicates repeated action IDs", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_decide",
			id: "bad-decision",
			sessionId: "session-1",
			requestId: "unknown",
			decision: "allow_session",
		});
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "bad-decision",
			accepted: false,
			code: "owner_only",
		});

		request(fixture.controller, owner, {
			type: "subscribe",
			id: "owner-sub",
			sessionId: "session-1",
		});
		request(fixture.controller, owner, {
			type: "action",
			id: "owner-action",
			sessionId: "session-1",
			action: { kind: "interrupt" },
		});
		request(fixture.controller, owner, {
			type: "action",
			id: "owner-action",
			sessionId: "session-1",
			action: { kind: "interrupt" },
		});
		await Promise.resolve();
		expect(fixture.actions).toHaveLength(1);
	});

	test("a collaborator-created session inherits only that device's active grant", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_request",
			id: "request-new",
			sessionId: "session-1",
			action: "new_session",
		});
		fixture.controller.decideControlRequest("request-new", "allow_session");
		request(fixture.controller, guest, {
			type: "action",
			id: "new-session",
			sessionId: "session-1",
			action: { kind: "new_session" },
		});
		await flush();
		acknowledgeRegistration(fixture.controller, fixture.frames);
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "new-session",
			accepted: true,
		});
		expect(response(fixture.frames, guest.connectionId, "snapshot")).toMatchObject({
			sessionId: "session-2",
			rights: { mode: "control" },
		});
		request(fixture.controller, guest, {
			type: "action",
			id: "new-session-message",
			sessionId: "session-2",
			action: { kind: "send", text: "same grant" },
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "new-session-message",
			accepted: true,
		});
	});

	test("a local session switch during a pending remote new does not inherit the remote grant", async () => {
		const fixture = controllerFixture();
		const started = Promise.withResolvers<void>();
		const created = Promise.withResolvers<string | undefined>();
		fixture.host.createSession = async () => {
			started.resolve();
			return created.promise;
		};
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_request",
			id: "request-new",
			sessionId: "session-1",
			action: "new_session",
		});
		fixture.controller.decideControlRequest("request-new", "allow_session");
		request(fixture.controller, guest, {
			type: "action",
			id: "new-session",
			sessionId: "session-1",
			action: { kind: "new_session" },
		});
		await started.promise;
		fixture.setSessionId("owner-local-session");
		fixture.emit();
		acknowledgeRegistration(fixture.controller, fixture.frames);
		expect(response(fixture.frames, guest.connectionId, "snapshot")).toMatchObject({
			sessionId: "owner-local-session",
			rights: { mode: "read" },
		});

		created.resolve(undefined);
		await flush();
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "new-session",
			accepted: false,
		});
		expect(response(fixture.frames, guest.connectionId, "snapshot")).toMatchObject({
			sessionId: "owner-local-session",
			rights: { mode: "read" },
		});
	});

	test("owner session switches invalidate grants and stop old detail subscriptions", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_request",
			id: "request-2",
			sessionId: "session-1",
			action: "send",
		});
		fixture.controller.decideControlRequest("request-2", "allow_session");
		fixture.setSessionId("session-2");
		fixture.emit();
		acknowledgeRegistration(fixture.controller, fixture.frames);
		request(fixture.controller, guest, {
			type: "action",
			id: "stale",
			sessionId: "session-1",
			action: { kind: "send", text: "stale target" },
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "error")).toMatchObject({
			id: "stale",
			code: "not_subscribed",
		});
	});

	test("a revoked phone loses grants and owner rights immediately", () => {
		const fixture = controllerFixture();
		request(fixture.controller, owner, { type: "subscribe", id: "owner-sub", sessionId: "session-1" });
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_request",
			id: "revoke-request",
			sessionId: "session-1",
			action: "send",
		});
		fixture.controller.decideControlRequest("revoke-request", "allow_session");
		const before = response(fixture.frames, owner.connectionId, "rights");
		expect(
			before?.type === "rights" && before.rights.mode === "owner" ? before.rights.grant?.deviceId : undefined,
		).toBe(guest.deviceId);

		fixture.controller.receive({
			v: 1,
			type: "device_revoked",
			deviceId: guest.deviceId,
			identityId: guest.identityId,
		});
		const after = response(fixture.frames, owner.connectionId, "rights");
		expect(
			after?.type === "rights" && after.rights.mode === "owner" ? after.rights.grant : undefined,
		).toBeUndefined();
		expect(response(fixture.frames, guest.connectionId, "rights")).toMatchObject({ rights: { mode: "read" } });
		expect(fixture.controller.revokeGrant("missing")).toBe(false);
	});

	test("reconnect confirms current rights without replaying a previously applied action", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_request",
			id: "reconnect-grant",
			sessionId: "session-1",
			action: "send",
		});
		fixture.controller.decideControlRequest("reconnect-grant", "allow_session");
		request(fixture.controller, guest, {
			type: "action",
			id: "once-only",
			sessionId: "session-1",
			action: { kind: "send", text: "one turn" },
		});
		await flush();
		fixture.controller.transportDisconnected();
		fixture.controller.transportReconnected();

		const reconnectedGuest = { ...guest, connectionId: "guest-reconnected", name: "Guest" };
		request(fixture.controller, reconnectedGuest, {
			type: "subscribe",
			id: "guest-resubscribe",
			sessionId: "session-1",
			recoverActionIds: ["once-only"],
		});
		expect(response(fixture.frames, reconnectedGuest.connectionId, "snapshot")).toMatchObject({
			rights: { mode: "control" },
		});
		expect(response(fixture.frames, reconnectedGuest.connectionId, "subscribed")).toMatchObject({
			recoveringActionIds: ["once-only"],
		});
		await flush();
		expect(response(fixture.frames, reconnectedGuest.connectionId, "ack")).toMatchObject({
			id: "once-only",
			accepted: true,
		});
		const subscribedIndex = fixture.frames.findIndex(
			frame =>
				frame.type === "deliver" &&
				frame.to === reconnectedGuest.connectionId &&
				frame.payload.type === "subscribed" &&
				frame.payload.id === "guest-resubscribe",
		);
		const recoveredAckIndex = fixture.frames.findIndex(
			frame =>
				frame.type === "deliver" &&
				frame.to === reconnectedGuest.connectionId &&
				frame.payload.type === "ack" &&
				frame.payload.id === "once-only",
		);
		expect(subscribedIndex).toBeGreaterThanOrEqual(0);
		expect(recoveredAckIndex).toBeGreaterThan(subscribedIndex);
		request(fixture.controller, reconnectedGuest, {
			type: "action",
			id: "once-only",
			sessionId: "session-1",
			action: { kind: "send", text: "one turn" },
		});
		await flush();
		expect(fixture.actions).toHaveLength(1);
	});

	test("resubscribe reports pending action IDs immediately and delivers their result only to the live subscription", async () => {
		const fixture = controllerFixture();
		const pending = Promise.withResolvers<void>();
		let actionCalls = 0;
		fixture.host.applyAction = async () => {
			actionCalls++;
			await pending.promise;
		};
		request(fixture.controller, owner, { type: "subscribe", id: "owner-sub", sessionId: "session-1" });
		request(fixture.controller, owner, {
			type: "action",
			id: "pending-action",
			sessionId: "session-1",
			action: { kind: "interrupt" },
		});
		fixture.controller.transportDisconnected();
		fixture.controller.transportReconnected();

		const reconnectedOwner = { ...owner, connectionId: "owner-reconnected" };
		request(fixture.controller, reconnectedOwner, {
			type: "subscribe",
			id: "owner-resubscribe",
			sessionId: "session-1",
			recoverActionIds: ["pending-action"],
		});
		expect(response(fixture.frames, reconnectedOwner.connectionId, "subscribed")).toMatchObject({
			recoveringActionIds: ["pending-action"],
		});
		expect(response(fixture.frames, reconnectedOwner.connectionId, "ack")).toBeUndefined();

		pending.resolve();
		await flush();
		expect(response(fixture.frames, reconnectedOwner.connectionId, "ack")).toMatchObject({
			id: "pending-action",
			accepted: true,
		});
		expect(actionCalls).toBe(1);
	});

	test("resubscribe distinguishes denied results from missing IDs and never reveals another device's result", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "action",
			id: "denied-action",
			sessionId: "session-1",
			action: { kind: "send", text: "not allowed" },
		});
		await flush();
		fixture.controller.transportDisconnected();
		fixture.controller.transportReconnected();

		const reconnectedGuest = { ...guest, connectionId: "guest-reconnected" };
		request(fixture.controller, reconnectedGuest, {
			type: "subscribe",
			id: "guest-resubscribe",
			sessionId: "session-1",
			recoverActionIds: ["denied-action", "missing-action"],
		});
		expect(response(fixture.frames, reconnectedGuest.connectionId, "subscribed")).toMatchObject({
			recoveringActionIds: ["denied-action"],
		});
		await flush();
		expect(response(fixture.frames, reconnectedGuest.connectionId, "ack")).toMatchObject({
			id: "denied-action",
			accepted: false,
			code: "read_only",
		});
		expect(
			fixture.frames.some(
				frame =>
					frame.type === "deliver" &&
					frame.to === reconnectedGuest.connectionId &&
					frame.payload.type === "ack" &&
					frame.payload.id === "missing-action",
			),
		).toBe(false);

		request(fixture.controller, owner, { type: "subscribe", id: "owner-sub", sessionId: "session-1" });
		request(fixture.controller, owner, {
			type: "action",
			id: "other-device-action",
			sessionId: "session-1",
			action: { kind: "interrupt" },
		});
		await flush();
		request(fixture.controller, reconnectedGuest, {
			type: "subscribe",
			id: "guest-resubscribe-again",
			sessionId: "session-1",
			recoverActionIds: ["other-device-action"],
		});
		expect(response(fixture.frames, reconnectedGuest.connectionId, "subscribed")).toMatchObject({
			recoveringActionIds: [],
		});
	});

	test("stale session results are not reported or delivered after the session changes", async () => {
		const fixture = controllerFixture();
		const pending = Promise.withResolvers<void>();
		let actionCalls = 0;
		fixture.host.applyAction = async () => {
			actionCalls++;
			await pending.promise;
		};
		request(fixture.controller, owner, { type: "subscribe", id: "owner-sub", sessionId: "session-1" });
		request(fixture.controller, owner, {
			type: "action",
			id: "old-session-action",
			sessionId: "session-1",
			action: { kind: "interrupt" },
		});
		fixture.setSessionId("session-2");
		fixture.emit();
		acknowledgeRegistration(fixture.controller, fixture.frames);

		const reconnectedOwner = { ...owner, connectionId: "owner-after-switch" };
		request(fixture.controller, reconnectedOwner, {
			type: "subscribe",
			id: "owner-new-session-sub",
			sessionId: "session-1",
			recoverActionIds: ["old-session-action"],
		});
		expect(response(fixture.frames, reconnectedOwner.connectionId, "subscribed")).toMatchObject({
			sessionId: "session-2",
			recoveringActionIds: [],
		});
		request(fixture.controller, reconnectedOwner, {
			type: "action",
			id: "old-session-action",
			sessionId: "session-2",
			action: { kind: "interrupt" },
		});
		expect(response(fixture.frames, reconnectedOwner.connectionId, "ack")).toMatchObject({
			id: "old-session-action",
			accepted: false,
			code: "action_id_conflict",
		});
		pending.resolve();
		await flush();
		expect(
			fixture.frames.some(
				frame =>
					frame.type === "deliver" &&
					frame.to === reconnectedOwner.connectionId &&
					frame.payload.type === "ack" &&
					frame.payload.id === "old-session-action" &&
					frame.payload.accepted === true,
			),
		).toBe(false);
		expect(actionCalls).toBe(1);
	});

	test("action results are not shared across desktop instances", async () => {
		const ledger = new RemoteDesktopActionLedger();
		const first = controllerFixture(ledger, "instance-1");
		request(first.controller, owner, { type: "subscribe", id: "owner-sub", sessionId: "session-1" });
		request(first.controller, owner, {
			type: "action",
			id: "instance-scoped-action",
			sessionId: "session-1",
			action: { kind: "interrupt" },
		});
		await flush();

		const second = controllerFixture(ledger, "instance-2");
		const otherInstanceOwner = { ...owner, connectionId: "owner-other-instance" };
		request(second.controller, otherInstanceOwner, {
			type: "subscribe",
			id: "other-instance-sub",
			sessionId: "session-1",
			recoverActionIds: ["instance-scoped-action"],
		});
		expect(response(second.frames, otherInstanceOwner.connectionId, "subscribed")).toMatchObject({
			recoveringActionIds: [],
		});
		expect(response(second.frames, otherInstanceOwner.connectionId, "ack")).toBeUndefined();
		expect(second.actions).toHaveLength(0);
	});

	test("recovery input is bounded and rejects duplicate IDs", () => {
		const fixture = controllerFixture();
		for (const [id, recoverActionIds] of [
			["too-many", Array.from({ length: 33 }, (_, index) => `action-${index}`)],
			["duplicate", ["same", "same"]],
			["oversized-id", ["x".repeat(513)]],
		] as const) {
			request(fixture.controller, owner, {
				type: "subscribe",
				id,
				sessionId: "session-1",
				recoverActionIds,
			});
			expect(response(fixture.frames, owner.connectionId, "ack")).toMatchObject({
				id,
				accepted: false,
				code: "invalid_request",
			});
		}
	});

	test("uploads decoded chunks under a grant and consumes each transfer only once", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, guest, { type: "subscribe", id: "guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_request",
			id: "image-grant",
			sessionId: "session-1",
			action: "send",
		});
		fixture.controller.decideControlRequest("image-grant", "allow_session");
		const imageBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);
		request(fixture.controller, guest, {
			type: "image_begin",
			id: "image-begin",
			sessionId: "session-1",
			mime: "image/png",
			size: imageBytes.byteLength,
		});
		const upload = response(fixture.frames, guest.connectionId, "image_upload");
		expect(upload?.type).toBe("image_upload");
		const transferId = upload?.type === "image_upload" ? upload.transferId : "";
		request(fixture.controller, guest, {
			type: "image_chunk",
			id: "image-chunk",
			sessionId: "session-1",
			transferId,
			offset: 0,
			data: Buffer.from(imageBytes).toString("base64"),
		});
		expect(response(fixture.frames, guest.connectionId, "image_upload")).toMatchObject({
			type: "image_upload",
			transferId,
			nextOffset: imageBytes.byteLength,
		});
		request(fixture.controller, guest, {
			type: "action",
			id: "image-action",
			sessionId: "session-1",
			action: { kind: "send", text: "Look at this", images: [{ transferId }] },
		});
		await flush();
		const applied = fixture.actions.at(-1)?.action as { images?: { mime: string; bytes: Uint8Array }[] };
		expect(applied.images?.[0]?.mime).toBe("image/png");
		expect(Buffer.from(applied.images?.[0]?.bytes ?? []).equals(Buffer.from(imageBytes))).toBe(true);

		request(fixture.controller, guest, {
			type: "image_begin",
			id: "btw-image-begin",
			sessionId: "session-1",
			mime: "image/png",
			size: imageBytes.byteLength,
		});
		const btwUpload = response(fixture.frames, guest.connectionId, "image_upload");
		if (btwUpload?.type !== "image_upload") throw new Error("BTW image upload did not begin");
		request(fixture.controller, guest, {
			type: "image_chunk",
			id: "btw-image-chunk",
			sessionId: "session-1",
			transferId: btwUpload.transferId,
			offset: 0,
			data: Buffer.from(imageBytes).toString("base64"),
		});
		request(fixture.controller, guest, {
			type: "action",
			id: "btw-image-action",
			sessionId: "session-1",
			action: {
				kind: "btw",
				operation: "ask",
				operationId: "btw-image-question",
				question: "What is this?",
				images: [{ transferId: btwUpload.transferId }],
			},
		});
		await flush();
		const appliedBtw = fixture.actions.at(-1)?.action as {
			kind: string;
			images?: { mime: string; bytes: Uint8Array }[];
		};
		expect(appliedBtw.kind).toBe("btw");
		expect(appliedBtw.images?.[0]?.mime).toBe("image/png");
		expect(Buffer.from(appliedBtw.images?.[0]?.bytes ?? []).equals(Buffer.from(imageBytes))).toBe(true);

		request(fixture.controller, guest, {
			type: "action",
			id: "image-reuse",
			sessionId: "session-1",
			action: { kind: "send", text: "reuse", images: [{ transferId }] },
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "ack")).toMatchObject({
			id: "image-reuse",
			accepted: false,
			code: "transfer_not_found",
		});
	});

	test("uploads text and binary files and attaches them to normal and steering messages", async () => {
		const fixture = controllerFixture();
		request(fixture.controller, guest, { type: "subscribe", id: "files-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "control_request",
			id: "files-grant",
			sessionId: "session-1",
			action: "send",
		});
		fixture.controller.decideControlRequest("files-grant", "allow_session");

		const upload = async (id: string, name: string, mime: string, bytes: Uint8Array): Promise<string> => {
			request(fixture.controller, guest, {
				type: "file_begin",
				id: `${id}-begin`,
				sessionId: "session-1",
				mime,
				name,
				size: bytes.byteLength,
			});
			await flush();
			const begun = response(fixture.frames, guest.connectionId, "file_upload");
			expect(begun?.type).toBe("file_upload");
			const transferId = begun?.type === "file_upload" ? begun.transferId : "";
			if (bytes.byteLength > 0) {
				request(fixture.controller, guest, {
					type: "file_chunk",
					id: `${id}-chunk`,
					sessionId: "session-1",
					transferId,
					offset: 0,
					data: Buffer.from(bytes).toString("base64"),
				});
				await flush();
				expect(response(fixture.frames, guest.connectionId, "file_upload")).toMatchObject({
					type: "file_upload",
					transferId,
					nextOffset: bytes.byteLength,
				});
			}
			return transferId;
		};

		const textBytes = new TextEncoder().encode("实际文件内容");
		const textTransfer = await upload("text", "中文 notes.txt", "text/plain", textBytes);
		request(fixture.controller, guest, {
			type: "action",
			id: "send-file",
			sessionId: "session-1",
			action: { kind: "send", text: "请阅读附件", files: [{ transferId: textTransfer }] },
		});
		await flush();
		const sent = fixture.actions.at(-1)?.action as {
			kind?: string;
			files?: { name: string; mime: string; bytes: Uint8Array }[];
		};
		expect(sent).toMatchObject({ kind: "send", files: [{ name: "中文 notes.txt", mime: "text/plain" }] });
		expect(sent.files?.[0]?.bytes).toEqual(textBytes);

		const binaryBytes = Uint8Array.from([0, 255, 1, 128]);
		request(fixture.controller, guest, {
			type: "file_begin",
			id: "invalid-file-name",
			sessionId: "session-1",
			mime: "application/octet-stream",
			name: "../records.bin",
			size: binaryBytes.byteLength,
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "error")).toMatchObject({
			id: "invalid-file-name",
			code: "invalid_request",
		});

		const binaryTransfer = await upload("binary", "records.bin", "application/octet-stream", binaryBytes);
		request(fixture.controller, guest, {
			type: "action",
			id: "steer-file",
			sessionId: "session-1",
			action: { kind: "steer", text: "检查这个附件", files: [{ transferId: binaryTransfer }] },
		});
		await flush();
		const steered = fixture.actions.at(-1)?.action as {
			kind?: string;
			files?: { name: string; mime: string; bytes: Uint8Array }[];
		};
		expect(steered).toMatchObject({
			kind: "steer",
			files: [{ name: "records.bin", mime: "application/octet-stream" }],
		});
		expect(steered.files?.[0]?.bytes).toEqual(binaryBytes);

		const emptyTransfer = await upload("empty", "empty.txt", "text/plain", new Uint8Array());
		request(fixture.controller, guest, {
			type: "action",
			id: "queue-empty-file",
			sessionId: "session-1",
			action: { kind: "queue", text: "", files: [{ transferId: emptyTransfer }] },
		});
		await flush();
		const queued = fixture.actions.at(-1)?.action as {
			kind?: string;
			files?: { bytes: Uint8Array }[];
		};
		expect(queued.kind).toBe("queue");
		expect(queued.files?.[0]?.bytes.byteLength).toBe(0);
		fixture.controller.dispose();
	});
});

describe("remote project file browsing", () => {
	test("accepts the phone's quoted @path references for spaces", () => {
		expect(extractFileMentions("@\"src/name with spaces.ts\" @'src/other file.ts'")).toEqual([
			"src/name with spaces.ts",
			"src/other file.ts",
		]);
	});

	test("requires an authorized subscription and drops stale responses", async () => {
		const fixture = controllerFixture();
		const listed: Array<{ path: string; cursor: string | undefined; authorized: boolean }> = [];
		fixture.host.getProjectFiles = async (requestedPath, cursor, authorization) => {
			listed.push({ path: requestedPath, cursor, authorized: authorization.isAuthorized() });
			return { path: requestedPath, entries: [{ name: "src", directory: true }], nextCursor: "100" };
		};
		request(fixture.controller, owner, { type: "subscribe", id: "files-owner-sub", sessionId: "session-1" });
		request(fixture.controller, guest, { type: "subscribe", id: "files-guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "project_files",
			id: "files-read-denied",
			sessionId: "session-1",
			path: "",
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "error")).toMatchObject({
			id: "files-read-denied",
			code: "read_only",
		});
		expect(listed).toHaveLength(0);

		request(fixture.controller, guest, {
			type: "control_request",
			id: "files-control",
			sessionId: "session-1",
			action: "project_files",
		});
		await flush();
		request(fixture.controller, owner, {
			type: "control_decide",
			id: "files-control-allow",
			sessionId: "session-1",
			requestId: "files-control",
			decision: "allow_session",
		});
		await flush();
		request(fixture.controller, guest, {
			type: "project_files",
			id: "files-guest-result",
			sessionId: "session-1",
			path: "",
			cursor: "100",
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "project_files_result")).toMatchObject({
			id: "files-guest-result",
			sessionId: "session-1",
			path: "",
			entries: [{ name: "src", directory: true }],
			nextCursor: "100",
		});
		expect(response(fixture.frames, owner.connectionId, "project_files_result")).toBeUndefined();
		expect(listed).toEqual([{ path: "", cursor: "100", authorized: true }]);

		let finishListing!: (page: { path: string; entries: { name: string; directory: boolean }[] }) => void;
		fixture.host.getProjectFiles = () =>
			new Promise(resolve => {
				finishListing = resolve;
			});
		request(fixture.controller, owner, {
			type: "project_files",
			id: "files-stale-result",
			sessionId: "session-1",
			path: "src",
		});
		await flush();
		fixture.setSessionId("session-2");
		fixture.emit();
		finishListing({ path: "src", entries: [] });
		await flush();
		expect(response(fixture.frames, owner.connectionId, "error")).toMatchObject({
			id: "files-stale-result",
			code: "session_changed",
		});
		fixture.controller.dispose();
	});

	test("accepts parent entries only for the owner", async () => {
		const fixture = controllerFixture();
		fixture.host.getProjectFiles = async requestedPath => ({
			path: requestedPath,
			entries: [{ name: "..", directory: true }],
		});
		request(fixture.controller, owner, { type: "subscribe", id: "owner-parent-sub", sessionId: "session-1" });
		request(fixture.controller, guest, { type: "subscribe", id: "guest-parent-sub", sessionId: "session-1" });
		request(fixture.controller, owner, {
			type: "project_files",
			id: "owner-parent",
			sessionId: "session-1",
			path: "..",
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "project_files_result")).toMatchObject({
			id: "owner-parent",
			path: "..",
			entries: [{ name: "..", directory: true }],
		});

		request(fixture.controller, guest, {
			type: "control_request",
			id: "guest-parent-control",
			sessionId: "session-1",
			action: "project_files",
		});
		await flush();
		fixture.controller.decideControlRequest("guest-parent-control", "allow_session");
		await flush();
		request(fixture.controller, guest, {
			type: "project_files",
			id: "guest-parent",
			sessionId: "session-1",
			path: "..",
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "error")).toMatchObject({
			id: "guest-parent",
			code: "project_files_unavailable",
		});
		fixture.controller.dispose();
	});

	test("only the owner can read a local file reference from the host", async () => {
		const fixture = controllerFixture();
		const reads: string[] = [];
		fixture.host.getLocalFile = async requestedPath => {
			reads.push(requestedPath);
			return {
				name: "meeting.bin",
				mime: "application/octet-stream",
				size: 3,
				version: "synthetic-version",
				bytes: Uint8Array.of(0, 128, 255),
			};
		};
		request(fixture.controller, owner, { type: "subscribe", id: "download-owner-sub", sessionId: "session-1" });
		request(fixture.controller, guest, { type: "subscribe", id: "download-guest-sub", sessionId: "session-1" });
		request(fixture.controller, guest, {
			type: "file_download",
			id: "guest-download",
			sessionId: "session-1",
			path: "/outside/private.bin",
			offset: 0,
		});
		await flush();
		expect(response(fixture.frames, guest.connectionId, "error")).toMatchObject({
			id: "guest-download",
			code: "owner_only",
		});
		expect(reads).toEqual([]);

		request(fixture.controller, owner, {
			type: "file_download",
			id: "owner-download",
			sessionId: "session-1",
			path: "../outside/meeting.bin",
			offset: 0,
		});
		await flush();
		expect(response(fixture.frames, owner.connectionId, "file_download_chunk")).toMatchObject({
			id: "owner-download",
			path: "../outside/meeting.bin",
			name: "meeting.bin",
			mime: "application/octet-stream",
			size: 3,
			version: "synthetic-version",
			offset: 0,
			data: "AID/",
		});
		expect(reads).toEqual(["../outside/meeting.bin"]);
		fixture.controller.dispose();
	});

	test("lets owners browse above cwd while confining collaborators and hiding project memory", async () => {
		const project = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-files-"));
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-files-outside-"));
		const agentDir = path.join(project, "private-agent");
		const memoryRoot = getMemoriesDir(agentDir);
		try {
			await fs.mkdir(path.join(project, ".omp", "agent", "memory"), { recursive: true });
			await fs.writeFile(path.join(project, ".omp", "agent", "memory", "private.md"), "synthetic private memory");
			await fs.mkdir(memoryRoot, { recursive: true });
			await fs.writeFile(path.join(memoryRoot, "stored.md"), "synthetic stored project memory");
			await fs.mkdir(path.join(project, "src"));
			await fs.writeFile(path.join(project, "src", "name with spaces.ts"), "synthetic source");
			await fs.writeFile(path.join(project, "bad\u0001name.ts"), "");
			await fs.writeFile(path.join(outside, "secret.txt"), "synthetic outside secret");
			await fs.symlink(outside, path.join(project, "escape"));
			for (let index = 0; index < 101; index += 1) {
				await fs.writeFile(path.join(project, `item-${String(index).padStart(3, "0")}.txt`), "");
			}

			const session = {
				sessionManager: { getSessionId: () => "session-files", getCwd: () => project },
				settings: { getAgentDir: () => agentDir },
			} as unknown as AgentSession;
			const host = createRemoteDesktopHost(session, {
				getAsk: () => undefined,
				answerAsk: () => false,
				getAgents: () => [],
				getTodos: () => [],
			});
			const ownerAuthorization: RemoteActionAuthorization = {
				isOwner: true,
				isAuthorized: () => true,
				onRevoke: () => () => {},
			};
			const guestAuthorization: RemoteActionAuthorization = {
				isOwner: false,
				isAuthorized: () => true,
				onRevoke: () => () => {},
			};
			const deniedAuthorization: RemoteActionAuthorization = {
				isOwner: false,
				isAuthorized: () => false,
				onRevoke: () => () => {},
			};
			const ownerPage = await host.getProjectFiles?.("", undefined, ownerAuthorization);
			expect(ownerPage?.entries.some(entry => entry.name === ".omp")).toBe(true);
			expect(ownerPage?.entries.some(entry => entry.name === "private-agent")).toBe(true);
			expect(ownerPage?.entries[0]).toEqual({ name: "..", directory: true });
			expect(ownerPage?.entries.some(entry => entry.name === "escape")).toBe(false);

			const guestFirst = await host.getProjectFiles?.("", undefined, guestAuthorization);
			expect(guestFirst?.entries).toHaveLength(100);
			expect(guestFirst?.nextCursor).toBe("100");
			expect(guestFirst?.entries[0]).toEqual({ name: "src", directory: true });
			expect(
				guestFirst?.entries.some(
					entry =>
						entry.name === ".omp" ||
						entry.name === "private-agent" ||
						entry.name === ".." ||
						entry.name === "escape" ||
						/[\u0000-\u001f\u007f-\u009f]/.test(entry.name),
				),
			).toBe(false);
			const guestSecond = await host.getProjectFiles?.("", guestFirst?.nextCursor, guestAuthorization);
			expect(guestSecond?.entries.length).toBeGreaterThan(0);
			expect(guestSecond?.nextCursor).toBeUndefined();
			const ownerOutside = await host.getProjectFiles?.(
				path.relative(project, outside),
				undefined,
				ownerAuthorization,
			);
			expect(ownerOutside?.entries).toContainEqual({ name: "secret.txt", directory: false });
			expect(
				await host.getProjectFiles?.(path.relative(project, outside), undefined, guestAuthorization),
			).toBeUndefined();
			expect(await host.getProjectFiles?.("escape", undefined, guestAuthorization)).toBeUndefined();
			expect(await host.getProjectFiles?.(".omp", undefined, guestAuthorization)).toBeUndefined();
			expect(
				await host.getProjectFiles?.(path.relative(project, memoryRoot), undefined, guestAuthorization),
			).toBeUndefined();
			expect(await host.getProjectFiles?.("", undefined, deniedAuthorization)).toBeUndefined();
		} finally {
			await fs.rm(project, { recursive: true, force: true });
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	test("reads relative and outside-cwd local files in bounded binary chunks", async () => {
		const project = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-download-"));
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-download-outside-"));
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-download-home-"));
		const homeDirectory = spyOn(os, "homedir").mockReturnValue(home);
		try {
			await fs.writeFile(path.join(project, "meeting.txt"), Buffer.from("transcript"));
			const outsideFile = path.join(outside, "arbitrary.bin");
			const outsideContents = Uint8Array.from({ length: 128 * 1024 + 3 }, (_, index) => index % 256);
			await fs.writeFile(outsideFile, outsideContents);
			await fs.writeFile(path.join(project, "empty.data"), new Uint8Array());
			await fs.mkdir(path.join(home, "Downloads"));
			await fs.writeFile(path.join(home, "Downloads", "中文会议.txt"), "home file");
			const session = {
				sessionManager: { getSessionId: () => "session-local-download", getCwd: () => project },
				settings: { getAgentDir: () => path.join(project, "agent") },
			} as unknown as AgentSession;
			const host = createRemoteDesktopHost(session, {
				getAsk: () => undefined,
				answerAsk: () => false,
				getAgents: () => [],
				getTodos: () => [],
			});

			const relativeChunk = await host.getLocalFile?.("meeting.txt", 0, 128 * 1024);
			expect(relativeChunk).toMatchObject({
				name: "meeting.txt",
				mime: "application/octet-stream",
				size: 10,
			});
			expect(relativeChunk?.bytes).toEqual(new Uint8Array(Buffer.from("transcript")));
			const outsideChunk = await host.getLocalFile?.(outsideFile, 0, 128 * 1024);
			expect(outsideChunk).toMatchObject({
				name: "arbitrary.bin",
				size: outsideContents.length,
			});
			expect(outsideChunk?.bytes).toEqual(outsideContents.subarray(0, 128 * 1024));
			const outsideTail = await host.getLocalFile?.(path.relative(project, outsideFile), 128 * 1024, 128 * 1024);
			expect(outsideTail?.bytes).toEqual(outsideContents.subarray(128 * 1024));
			const emptyChunk = await host.getLocalFile?.("empty.data", 0, 128 * 1024);
			expect(emptyChunk).toMatchObject({
				name: "empty.data",
				size: 0,
			});
			expect(emptyChunk?.bytes).toEqual(new Uint8Array());
			const downloadsChunk = await host.getLocalFile?.("~/Downloads/中文会议.txt", 0, 128 * 1024);
			expect(downloadsChunk?.name).toBe("中文会议.txt");
			expect(downloadsChunk?.bytes).toEqual(new Uint8Array(Buffer.from("home file")));
			expect(await host.getLocalFile?.(project, 0, 128 * 1024)).toBeUndefined();
		} finally {
			homeDirectory.mockRestore();
			await fs.rm(project, { recursive: true, force: true });
			await fs.rm(outside, { recursive: true, force: true });
			await fs.rm(home, { recursive: true, force: true });
		}
	});
});

describe("remote resume sessions", () => {
	test("lists only restorable sessions recorded in the current cwd and resolves phone IDs locally", async () => {
		const project = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-resume-"));
		const sessionsDir = path.join(project, "session-files");
		const otherProject = path.join(project, "other-project");
		const storage = new FileSessionStorage();
		let currentSessionId = "current-session";
		let busy = false;
		let busyDuringResume = false;
		let resumedPath: string | undefined;
		try {
			await fs.mkdir(sessionsDir, { recursive: true });
			await fs.mkdir(otherProject, { recursive: true });
			const writeSession = async (
				id: string,
				cwd: string,
				title: string,
				prompt: string,
				modifiedAt: number,
			): Promise<string> => {
				const timestamp = new Date(modifiedAt).toISOString();
				const sessionPath = path.join(sessionsDir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
				const header = { type: "session", version: 3, id, timestamp, cwd, title };
				const userMessage = {
					type: "message",
					id: `${id}-user`,
					parentId: null,
					timestamp,
					message: {
						role: "user",
						content: [{ type: "text", text: prompt }],
						timestamp: modifiedAt,
					},
				};
				const assistantMessage = {
					type: "message",
					id: `${id}-assistant`,
					parentId: `${id}-user`,
					timestamp,
					message: {
						role: "assistant",
						content: [{ type: "text", text: "已完成" }],
						timestamp: modifiedAt,
					},
				};
				await Bun.write(
					sessionPath,
					`${JSON.stringify(header)}\n${JSON.stringify(userMessage)}\n${JSON.stringify(assistantMessage)}\n`,
				);
				await fs.utimes(sessionPath, new Date(modifiedAt), new Date(modifiedAt));
				return sessionPath;
			};
			const olderPath = await writeSession("resume-older", project, "旧会话", "旧会话摘要", 1_800_000_000_000);
			const newerPath = await writeSession(
				"resume-newer",
				project,
				"最新会话",
				"需要恢复的独立任务",
				1_800_000_100_000,
			);
			await writeSession("resume-other-cwd", otherProject, "不可见会话", "外部工作区私密内容", 1_800_000_200_000);
			const sessionManager = {
				getSessionId: () => currentSessionId,
				getCwd: () => project,
				getSessionDir: () => sessionsDir,
				getStorage: () => storage,
				branchNavigationRevision: 0,
			};
			const session = {
				sessionManager,
				isStreaming: false,
				isRunActive: false,
			} as unknown as AgentSession;
			const host = createRemoteDesktopHost(session, {
				getAsk: () => undefined,
				answerAsk: () => false,
				getAgents: () => [],
				getTodos: () => [],
				resumeSession: async (selectedPath, canResume) => {
					resumedPath = selectedPath;
					if (busyDuringResume) {
						busy = true;
						(session as { isStreaming: boolean }).isStreaming = busy;
						return canResume?.() ?? true;
					}
					currentSessionId = "resume-newer";
					return true;
				},
			});

			const listed = await host.listResumeSessions?.("current-session");
			expect(listed?.map(item => item.id)).toEqual(["resume-newer", "resume-older"]);
			expect(listed?.[0]).toMatchObject({
				id: "resume-newer",
				title: "最新会话",
				preview: "需要恢复的独立任务",
			});
			expect(JSON.stringify(listed)).not.toContain(project);
			expect(await host.resumeSession?.("current-session", "resume-newer")).toBe(true);
			expect(resumedPath).toBe(newerPath);
			expect(resumedPath).not.toBe(olderPath);

			busyDuringResume = true;
			expect(await host.resumeSession?.("resume-newer", "resume-older")).toBe(false);
			expect(resumedPath).toBe(olderPath);
			busyDuringResume = false;
			busy = false;
			(session as { isStreaming: boolean }).isStreaming = false;

			busy = true;
			(session as { isStreaming: boolean }).isStreaming = busy;
			expect(await host.resumeSession?.("resume-newer", "resume-older")).toBe(false);
			currentSessionId = "changed-again";
			busy = false;
			(session as { isStreaming: boolean }).isStreaming = busy;
			expect(await host.resumeSession?.("resume-newer", "resume-older")).toBe(false);
			expect(resumedPath).toBe(olderPath);
		} finally {
			await fs.rm(project, { recursive: true, force: true });
		}
	});
});

describe("remote session action adapter", () => {
	test("reports pending asks as waiting and active runs as working between streams", () => {
		let isStreaming = false;
		let isRunActive = false;
		let ask: RemoteAsk | undefined;
		const session = {
			sessionManager: {
				getSessionId: () => "session-1",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "Test session" }),
				getUsageStatistics: () => ({
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
				}),
			},
			get isStreaming() {
				return isStreaming;
			},
			get isRunActive() {
				return isRunActive;
			},
			isCompacting: false,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => ask,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});

		expect(host.getStatus().state).toBe("idle");

		isStreaming = true;
		expect(host.getStatus().state).toBe("working");

		isRunActive = true;
		// A run remains active while waiting for background work between model streams.
		isStreaming = false;
		expect(host.getStatus().state).toBe("working");

		isStreaming = true;
		ask = { askId: "ask-1", questions: [] };
		expect(host.getStatus().state).toBe("waiting");

		isStreaming = false;
		isRunActive = false;
		ask = { askId: "ask-2", questions: [] };
		expect(host.getStatus().state).toBe("waiting");

		ask = undefined;
		expect(host.getStatus().state).toBe("idle");
	});

	test("binds reset selections to one owner device and consumes each once", async () => {
		const redeemedTargets: unknown[] = [];
		const longAccountLabel = "账户".repeat(100);
		let currentCreditId = "private-credit-id";
		let resetStatuses: ResetCreditAccountStatus[] = [
			{
				provider: "openai-codex",
				credentialId: 42,
				email: longAccountLabel,
				availableCount: 1,
				redeemableCount: 1,
				credits: [
					{
						id: "already-redeemed-credit",
						remainingCount: 0,
						status: "redeemed",
						expiresAt: new Date(Date.now() + 1_000).toISOString(),
					},
					{
						id: "private-credit-id",
						remainingCount: 1,
						status: "available",
						usable: true,
						expiresAt: new Date(Date.now() + 60_000).toISOString(),
					},
				],
				active: true,
			},
		];
		const session = {
			sessionManager: { getSessionId: () => "session-reset" },
			listResetCredits: async () => resetStatuses,
			redeemResetCredit: async (target: unknown) => {
				redeemedTargets.push(target);
				const creditId = (target as { creditId?: string }).creditId;
				return creditId === currentCreditId ? { ok: true, code: "reset" } : { ok: false, code: "offer_changed" };
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const options = await host.listQuotaResetOptions?.(owner);
		expect(options).toHaveLength(1);
		expect(JSON.stringify(options)).not.toContain("credentialId");
		expect(JSON.stringify(options)).not.toContain("private-credit-id");
		expect(Buffer.byteLength(options?.[0]?.label ?? "", "utf8")).toBeLessThanOrEqual(256);
		expect(options?.[0]?.redeemableCount).toBe(1);
		const selectionId = options?.[0]?.selectionId;
		expect(selectionId).toBeTruthy();

		const otherOwnerDevice = { ...owner, deviceId: "other-owner-phone" };
		expect(await host.redeemQuotaReset?.(otherOwnerDevice, selectionId!)).toEqual({
			ok: false,
			code: "selection_unavailable",
		});
		expect(await host.redeemQuotaReset?.(owner, selectionId!)).toEqual({
			ok: true,
			code: "reset",
		});
		expect(await host.redeemQuotaReset?.(owner, selectionId!)).toEqual({
			ok: false,
			code: "selection_expired",
		});
		expect(redeemedTargets).toEqual([
			{
				provider: "openai-codex",
				credentialId: 42,
				email: longAccountLabel,
				creditId: "private-credit-id",
			},
		]);

		resetStatuses = [
			{
				provider: "openai-codex",
				credentialId: 43,
				email: "second account",
				availableCount: 1,
				redeemableCount: 1,
				credits: [
					{
						id: "stale-credit-id",
						remainingCount: 1,
						status: "available",
						expiresAt: new Date(Date.now() + 60_000).toISOString(),
					},
					{
						id: "next-credit-id",
						remainingCount: 1,
						status: "available",
						expiresAt: new Date(Date.now() + 120_000).toISOString(),
					},
				],
				active: false,
			},
		];
		const staleOptions = await host.listQuotaResetOptions?.(owner);
		const staleSelectionId = staleOptions?.[0]?.selectionId;
		expect(staleSelectionId).toBeTruthy();
		expect(JSON.stringify(staleOptions)).not.toContain("stale-credit-id");
		currentCreditId = "next-credit-id";
		expect(await host.redeemQuotaReset?.(owner, staleSelectionId!)).toEqual({
			ok: false,
			code: "offer_changed",
		});
		expect(redeemedTargets[1]).toMatchObject({
			credentialId: 43,
			creditId: "stale-credit-id",
		});
		expect(await host.redeemQuotaReset?.(owner, staleSelectionId!)).toEqual({
			ok: false,
			code: "selection_expired",
		});

		resetStatuses = [
			{
				provider: "openai-codex",
				credentialId: 44,
				availableCount: 1,
				redeemableCount: 1,
				credits: [],
				active: false,
			},
		];
		const unpinned = await host.listQuotaResetOptions?.(owner);
		expect(unpinned?.[0]?.selectionId).toBeUndefined();
		expect(unpinned?.[0]?.redeemableCount).toBe(0);
	});

	test("sends cached Git and ModelDial status and session-wide API cost", async () => {
		let gitStatus: { staged: number; unstaged: number; untracked: number } | null | undefined;
		let modelDialRate: number | undefined;
		let treeTokens = 8;
		let treeReads = 0;
		const uiListeners = new Set<() => void>();
		const sessionListeners = new Set<(event: AgentSessionEvent) => void>();
		const session = {
			sessionManager: {
				getSessionId: () => "session-status",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "Status test" }),
				getBranch: () => [],
				getUsageStatistics: () => ({
					input: 1,
					output: 2,
					cacheRead: 3,
					cacheWrite: 4,
					totalTokens: 10,
					subagentTokens: 4,
					cost: 10,
					subagentCost: 4,
				}),
			},
			messages: [],
			getSubagentTreeSpend: () => {
				treeReads++;
				return { cost: 6, tokens: 8, aiu: { nano: 0, unknownCalls: 0 } };
			},
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
			isStreaming: false,
			isRunActive: false,
			isCompacting: false,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				sessionListeners.add(listener);
				return () => sessionListeners.delete(listener);
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
			getGitStatus: () => gitStatus,
			getModelDialRate: () => modelDialRate,
			getSubagentTreeCost: () => 6,
			getSubagentTreeTokens: () => treeTokens,
			subscribe: listener => {
				uiListeners.add(listener);
				return () => uiListeners.delete(listener);
			},
		});
		const frames: RemoteDesktopFrame[] = [];
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "status-desktop",
			instanceId: "instance-status",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);

		gitStatus = { staged: 1, unstaged: 2, untracked: 3 };
		modelDialRate = 0.25;
		for (const listener of uiListeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));

		const firstStatus = frames.findLast(frame => frame.type === "status");
		expect(firstStatus?.type === "status" ? firstStatus.status : undefined).toMatchObject({
			gitStatus: { staged: 1, unstaged: 2, untracked: 3 },
			modelDialRate: 0.25,
			cost: 10,
			sessionCost: 12,
			cacheRead: 3,
			cacheWrite: 4,
			sessionTokens: 14,
			subagentTokens: 8,
		});
		expect(treeReads).toBe(0);

		gitStatus = null;
		modelDialRate = undefined;
		treeTokens = 13;
		for (const listener of uiListeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));
		const latestStatus = frames.findLast(frame => frame.type === "status");
		expect(latestStatus?.type === "status" ? latestStatus.status : undefined).toMatchObject({
			gitStatus: null,
			sessionCost: 12,
			sessionTokens: 19,
			subagentTokens: 13,
		});
		expect(latestStatus?.type === "status" ? latestStatus.status.modelDialRate : undefined).toBeUndefined();
		controller.dispose();
	});

	test("rechecks new-session authorization at the host session boundary", async () => {
		let sessionId = "session-1";
		let newSessions = 0;
		const session = {
			sessionManager: { getSessionId: () => sessionId },
			newSession: async (options: {
				beforeSessionCreated?: () => boolean;
				onSessionCreated?: (sessionId: string) => void;
			}) => {
				if (options.beforeSessionCreated && !options.beforeSessionCreated()) return false;
				newSessions++;
				sessionId = "session-2";
				options.onSessionCreated?.(sessionId);
				return true;
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const authorization: RemoteActionAuthorization = {
			isAuthorized: () => false,
			onRevoke: () => () => {},
		};

		expect(await host.createSession(guest, authorization)).toBeUndefined();
		expect(newSessions).toBe(0);
	});

	test("attaches the username to remote user inputs without creating custom sender rows", async () => {
		const calls: Array<{ kind: string; value?: unknown }> = [];
		const goalActions: Array<{ action: unknown; authorized: boolean; sender: string | undefined }> = [];
		const model = { provider: "openai", id: "gpt-test" };
		let sessionId = "session-1";
		let imagineModeEnabled = false;
		const session = {
			agentKind: "main",
			sessionManager: { getSessionId: () => sessionId },
			get imagineModeEnabled() {
				return imagineModeEnabled;
			},
			setImagineMode: async (enabled: boolean) => {
				imagineModeEnabled = enabled;
				calls.push({ kind: "imagine", value: enabled });
			},
			sendUserMessage: async (content: unknown, options: unknown) => {
				calls.push({ kind: "send", value: { content, options } });
			},
			steer: async (text: string, images: unknown, options: unknown) => {
				calls.push({ kind: "steer", value: { text, images, options } });
			},
			followUp: async (text: string, images: unknown, options: unknown) => {
				calls.push({ kind: "queue", value: { text, images, options } });
			},
			abort: async (options: unknown) => {
				calls.push({ kind: "interrupt", value: options });
			},
			newSession: async (options: { onSessionCreated?: (sessionId: string) => void }) => {
				sessionId = "session-2";
				options.onSessionCreated?.(sessionId);
				calls.push({ kind: "new_session" });
				return true;
			},
			getAvailableModels: () => [model],
			setModelTemporary: async (selected: unknown) => {
				calls.push({ kind: "model", value: selected });
			},
			getAvailableEffortSelectors: () => ["high"],
			setThinkingLevel: (effort: unknown) => {
				calls.push({ kind: "effort", value: effort });
			},
		} as unknown as AgentSession;
		const ui: RemoteSessionUi = {
			getAsk: () => undefined,
			answerAsk: (askId: string, answers: Record<string, string | string[]>) => {
				calls.push({ kind: "ask", value: { askId, answers } });
				return true;
			},
			getAgents: () => [],
			getTodos: () => [],
			handleGoalAction: async (action, context) => {
				goalActions.push({
					action,
					authorized: context.isAuthorized(),
					sender: context.remoteSender,
				});
			},
		};
		const host = createRemoteDesktopHost(session, ui);

		await host.applyAction({ kind: "send", text: "hello" }, guest);
		const steerBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
		const expectedSteerImage = Buffer.from(steerBytes).toString("base64");
		await host.applyAction(
			{ kind: "steer", text: "change direction", images: [{ mime: "image/png", bytes: steerBytes }] },
			guest,
		);
		const queueBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x03, 0x04]);
		const expectedQueueImage = Buffer.from(queueBytes).toString("base64");
		await host.applyAction(
			{ kind: "queue", text: "next", images: [{ mime: "image/png", bytes: queueBytes }] },
			guest,
		);
		await host.applyAction({ kind: "interrupt" }, guest);
		await host.applyAction({ kind: "ask", askId: "ask-1", answers: { choice: "yes" } }, guest);
		await host.applyAction({ kind: "model", model: "openai/gpt-test" }, guest);
		await host.applyAction({ kind: "effort", effort: "high" }, guest);
		await expect(host.applyAction({ kind: "set_imagine", enabled: true }, guest)).rejects.toThrow(
			"Only the computer owner can change Imagine mode.",
		);
		await host.applyAction({ kind: "set_imagine", enabled: true }, owner, {
			isOwner: true,
			isAuthorized: () => true,
			onRevoke: () => () => {},
		});
		await host.applyAction({ kind: "goal", op: "set", objective: "Remote objective" }, guest, {
			isOwner: false,
			isAuthorized: () => true,
			onRevoke: () => () => {},
		});
		expect(await host.createSession(guest)).toBe("session-2");

		expect(calls.filter(call => call.kind === "send")).toHaveLength(1);
		expect(calls.find(call => call.kind === "send")?.value).toMatchObject({
			content: "hello",
			options: {
				attribution: "user",
				remoteSender: guest.name,
				remoteSenderIdentityId: guest.identityId,
			},
		});
		expect(calls.find(call => call.kind === "steer")?.value).toMatchObject({
			text: "change direction",
			images: [{ type: "image", mimeType: "image/png", data: expectedSteerImage }],
			options: {
				attribution: "user",
				remoteSender: guest.name,
				remoteSenderIdentityId: guest.identityId,
			},
		});
		expect(calls.find(call => call.kind === "queue")?.value).toMatchObject({
			text: "next",
			images: [{ type: "image", mimeType: "image/png", data: expectedQueueImage }],
			options: {
				attribution: "user",
				remoteSender: guest.name,
				remoteSenderIdentityId: guest.identityId,
			},
		});
		expect(calls.some(call => call.kind === "attribution")).toBe(false);
		expect(JSON.stringify(calls)).not.toContain(guest.deviceId);
		expect(calls.some(call => call.kind === "interrupt")).toBe(true);
		expect(calls.some(call => call.kind === "ask")).toBe(true);
		expect(calls.some(call => call.kind === "model")).toBe(true);
		expect(calls.find(call => call.kind === "effort")?.value).toBe("high");
		expect(imagineModeEnabled).toBe(true);
		expect(calls.find(call => call.kind === "imagine")?.value).toBe(true);
		expect(calls.some(call => call.kind === "new_session")).toBe(true);
		expect(goalActions).toEqual([
			{
				action: { kind: "goal", op: "set", objective: "Remote objective" },
				authorized: true,
				sender: guest.name,
			},
		]);

		const rejected = {
			isAuthorized: () => false,
			onRevoke: () => () => {},
		} satisfies RemoteActionAuthorization;
		await expect(host.applyAction({ kind: "send", text: "rejected input" }, guest, rejected)).rejects.toThrow(
			"Remote control is no longer active.",
		);
		expect(calls.filter(call => call.kind === "send")).toHaveLength(1);
	});

	test("stores phone text and binary attachments in session-local artifacts for send and steer", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-attached-files-"));
		const cwd = path.join(root, "project");
		const artifactsDir = path.join(root, "session-artifacts");
		const calls: Array<{ kind: string; value: unknown }> = [];
		try {
			await fs.mkdir(cwd, { recursive: true });
			const session = {
				sessionManager: {
					getSessionId: () => "session-file-attach",
					getCwd: () => cwd,
					getArtifactsDir: () => artifactsDir,
				},
				sendUserMessage: async (content: unknown, options: unknown) => {
					calls.push({ kind: "send", value: { content, options } });
				},
				steer: async (text: string, images: unknown, options: unknown) => {
					calls.push({ kind: "steer", value: { text, images, options } });
				},
			} as unknown as AgentSession;
			const host = createRemoteDesktopHost(session, {
				getAsk: () => undefined,
				answerAsk: () => false,
				getAgents: () => [],
				getTodos: () => [],
			});
			const authorization: RemoteActionAuthorization = {
				isOwner: false,
				isAuthorized: () => true,
				onRevoke: () => () => {},
			};
			await host.applyAction(
				{
					kind: "send",
					text: "请阅读",
					files: [
						{ name: "中文 notes.txt", mime: "text/plain", bytes: new TextEncoder().encode("phone text") },
						{ name: "read me.md", mime: "text/markdown", bytes: new TextEncoder().encode("# second file") },
					],
				},
				guest,
				authorization,
			);
			const binaryBytes = Uint8Array.from([0, 255, 0x41, 0x80]);
			await host.applyAction(
				{
					kind: "steer",
					text: "检查二进制附件",
					files: [
						{
							name: "payload.bin",
							mime: "application/octet-stream",
							bytes: Uint8Array.from(binaryBytes),
						},
					],
				},
				guest,
				authorization,
			);
			await host.applyAction(
				{
					kind: "send",
					text: "",
					files: [{ name: "@file.txt", mime: "text/plain", bytes: new Uint8Array() }],
				},
				guest,
				authorization,
			);
			const longDocumentName = `${"长".repeat(100)}.docx`;
			await host.applyAction(
				{
					kind: "send",
					text: "inspect the document",
					files: [
						{
							name: longDocumentName,
							mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
							bytes: Uint8Array.from([0, 255, 0x41]),
						},
					],
				},
				guest,
				authorization,
			);

			const sentValue = calls[0]?.value as
				| { content?: string; options?: { prependMessages?: AgentMessage[] } }
				| undefined;
			const sentOptions = sentValue?.options;
			const textAttachments = (sentOptions?.prependMessages ?? [])
				.filter(
					(message): message is Extract<AgentMessage, { role: "fileMention" }> => message.role === "fileMention",
				)
				.flatMap(message => message.files);
			expect(textAttachments.map(file => file.path)).toEqual(["中文 notes.txt", "read me.md"]);
			const textAttachmentContent = textAttachments[0]?.content ?? "";
			expect(textAttachmentContent).toContain("phone text");
			const textPath = textAttachmentContent.match(
				/Original attachment is stored at (.+) and can be read in full\./,
			)?.[1];
			expect(textPath).toBeDefined();
			expect(await fs.readFile(textPath!, "utf8")).toBe("phone text");
			const sentText = sentValue?.content;
			expect(sentText).toBe("请阅读\n\n附件：\n- 中文 notes.txt\n- read me.md");
			expect(sentText).not.toContain(artifactsDir);

			const steeredValue = calls[1]?.value as { options?: { prependMessages?: AgentMessage[] } } | undefined;
			const steeredOptions = steeredValue?.options;
			const binaryAttachment = (steeredOptions?.prependMessages ?? []).find(
				message => message.role === "fileMention",
			);
			const binaryInfo = binaryAttachment?.role === "fileMention" ? binaryAttachment.files[0] : undefined;
			expect(binaryInfo).toMatchObject({ path: "payload.bin", skippedReason: "binary" });
			const binaryContent = binaryInfo?.content ?? "";
			const storedPath = binaryContent.match(/Original attachment is stored at (.+) and can be read in full\./)?.[1];
			expect(storedPath).toBeDefined();
			expect(path.dirname(storedPath ?? "")).toBe(path.join(artifactsDir, "local", "remote-uploads"));
			expect([...(await fs.readFile(storedPath!))]).toEqual([...binaryBytes]);

			const emptySendValue = calls[2]?.value as { content?: string } | undefined;
			expect(emptySendValue?.content).toBe("附件：\u2060@file.txt");
			const longValue = calls[3]?.value as { options?: { prependMessages?: AgentMessage[] } } | undefined;
			const longOptions = longValue?.options;
			const longAttachment = (longOptions?.prependMessages ?? []).find(message => message.role === "fileMention");
			const longInfo = longAttachment?.role === "fileMention" ? longAttachment.files[0] : undefined;
			const longContent = longInfo?.content ?? "";
			const longStoredPath = longContent.match(
				/Original attachment is stored at (.+) and can be read in full\./,
			)?.[1];
			expect(longStoredPath).toBeDefined();
			expect(path.extname(longStoredPath ?? "")).toBe(".docx");
			expect(Buffer.byteLength(path.basename(longStoredPath ?? "").slice(37), "utf8")).toBeLessThanOrEqual(180);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("removes files staged before a remote grant is revoked", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-rejected-files-"));
		const cwd = path.join(root, "project");
		const artifactsDir = path.join(root, "session-artifacts");
		let sent = false;
		let authorizationChecks = 0;
		try {
			await fs.mkdir(cwd, { recursive: true });
			const session = {
				sessionManager: {
					getSessionId: () => "session-rejected-file",
					getCwd: () => cwd,
					getArtifactsDir: () => artifactsDir,
				},
				sendUserMessage: async () => {
					sent = true;
				},
			} as unknown as AgentSession;
			const host = createRemoteDesktopHost(session, {
				getAsk: () => undefined,
				answerAsk: () => false,
				getAgents: () => [],
				getTodos: () => [],
			});
			const revokedAfterPreparation: RemoteActionAuthorization = {
				isOwner: false,
				isAuthorized: () => ++authorizationChecks === 1,
				onRevoke: () => () => {},
			};
			await expect(
				host.applyAction(
					{
						kind: "send",
						text: "read this",
						files: [
							{ name: "rejected.txt", mime: "text/plain", bytes: new TextEncoder().encode("not delivered") },
						],
					},
					guest,
					revokedAfterPreparation,
				),
			).rejects.toThrow("Remote control is no longer active.");
			expect(sent).toBe(false);
			expect(await fs.readdir(path.join(artifactsDir, "local", "remote-uploads"))).toEqual([]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("cleans files for explicit pre-delivery drops but retains them when delivery is uncertain", async () => {
		for (const outcome of ["dropped", "unknown"] as const) {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-drop-files-"));
			const cwd = path.join(root, "project");
			const artifactsDir = path.join(root, "session-artifacts");
			try {
				await fs.mkdir(cwd, { recursive: true });
				const session = {
					sessionManager: {
						getSessionId: () => `session-${outcome}`,
						getCwd: () => cwd,
						getArtifactsDir: () => artifactsDir,
					},
					sendUserMessage: async () => {
						throw outcome === "dropped" ? new PromptDroppedError() : new Error("delivery outcome unknown");
					},
				} as unknown as AgentSession;
				const host = createRemoteDesktopHost(session, {
					getAsk: () => undefined,
					answerAsk: () => false,
					getAgents: () => [],
					getTodos: () => [],
				});
				const authorization: RemoteActionAuthorization = {
					isOwner: false,
					isAuthorized: () => true,
					onRevoke: () => () => {},
				};
				await expect(
					host.applyAction(
						{
							kind: "send",
							text: "read this file",
							files: [{ name: `${outcome}.txt`, mime: "text/plain", bytes: new TextEncoder().encode(outcome) }],
						},
						guest,
						authorization,
					),
				).rejects.toThrow(
					outcome === "dropped" ? "Prompt dropped before provider dispatch." : "delivery outcome unknown",
				);
				const files = await fs.readdir(path.join(artifactsDir, "local", "remote-uploads"));
				expect(files.length).toBe(outcome === "dropped" ? 0 : 1);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	});

	test("projects full redacted Advisor card content in a system block", () => {
		const secret = "REMOTE_ADVISOR_SECRET_991177";
		const advisorMessage = {
			role: "custom",
			customType: "advisor",
			content: `Review summary\n<advisory severity="nit">\nKeep the note intact: ${secret}\n</advisory>\n`,
			display: true,
			timestamp: 1,
		} as unknown as AgentMessage;
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const projection = projectRemoteMessages({
			sessionId: "session-1",
			messages: [advisorMessage],
			obfuscator,
		});

		expect(projection.blocks).toHaveLength(1);
		const block = projection.blocks[0]!;
		expect(block).toMatchObject({ blockId: "m:0", kind: "system" });
		const lines = block.text.split("\n");
		expect(lines).toHaveLength(5);
		expect(lines.slice(0, 2)).toEqual(["[advisor] Review summary", '<advisory severity="nit">']);
		expect(lines[2]).toMatch(/^Keep the note intact: .+$/);
		expect(lines.slice(3)).toEqual(["</advisory>", ""]);
		expect(block.text).not.toContain(secret);
	});

	test("projects exact editable text and sender identity only on the target user block", () => {
		const input = {
			role: "user",
			content: [
				{ type: "text", text: "  keep this exactly\n" },
				{ type: "image", mimeType: "image/png", data: "AQ==" },
			],
			remoteSender: "Guest",
			remoteSenderIdentityId: guest.identityId,
			timestamp: 1,
		} as unknown as AgentMessage;
		const projection = projectRemoteMessages({ sessionId: "session-1", messages: [input] });

		expect(projection.blocks).toHaveLength(1);
		expect(projection.blocks[0]).toMatchObject({
			kind: "user",
			text: "keep this exactly",
			editableText: "  keep this exactly\n",
			sender: "Guest",
			senderIdentityId: guest.identityId,
			attachments: [{ mime: "image/png", size: 1 }],
		});
		expect(projection.attachments.size).toBe(1);
	});

	test("redacts Ask/TODO/Goal snapshot fields and blocks answers whose choices contain secrets", async () => {
		const secret = "REMOTE_ASK_SECRET_778899";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		let answerCalls = 0;
		const ask = {
			askId: "ask-1",
			title: `Choose ${secret}`,
			questions: [
				{
					id: "choice",
					label: `Pick ${secret}`,
					kind: "single" as const,
					choices: [{ value: secret, label: `Option ${secret}` }],
				},
			],
		};
		const session = {
			sessionManager: {
				getSessionId: () => "session-1",
				getCwd: () => `/tmp/${secret}`,
				getHeader: () => ({ title: `Title ${secret}` }),
				getBranch: () => [],
				getEntry: () => undefined,
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			messages: [],
			isStreaming: false,
			isRunActive: true,
			obfuscator,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => ({
				goal: {
					objective: `Goal ${secret}`,
					status: "active",
					tokensUsed: 12,
					tokenBudget: 99,
					timeUsedSeconds: 30,
				},
			}),
			sendCustomMessage: async () => false,
		} as unknown as AgentSession;
		const ui = {
			getAsk: () => ask,
			answerAsk: () => {
				answerCalls++;
				return true;
			},
			getAgents: () => [
				{
					id: "scout-2",
					title: "scout",
					status: "running" as const,
					name: "scout-2",
					role: "scout",
					model: `Model ${secret}`,
					effort: "high",
					tool: "read",
					intent: `Inspect ${secret}`,
				},
				{
					id: "scout-3",
					title: "scout",
					status: "idle" as const,
					name: "scout-3",
					role: "scout",
					tool: "task",
					intent: "stale intent",
				},
			],
			getTodos: () => [
				{ id: "todo", text: `Todo ${secret}`, phase: `Phase ${secret}`, status: "completed" as const },
			],
		};
		const host = createRemoteDesktopHost(session, ui);
		const serialized = JSON.stringify({ status: host.getStatus(), snapshot: host.getSnapshot() });
		expect(serialized).not.toContain(secret);
		expect(host.getSnapshot().agents).toMatchObject([
			{
				id: "scout-2",
				name: "scout-2",
				role: "scout",
				status: "running",
				tool: "read",
			},
			{
				id: "scout-3",
				name: "scout-3",
				role: "scout",
				status: "idle",
			},
		]);
		expect(host.getSnapshot().agents[0]?.intent).not.toContain(secret);
		expect(host.getSnapshot().agents[0]?.model).not.toContain(secret);
		expect(host.getSnapshot().agents[1]?.tool).toBeUndefined();
		expect(host.getSnapshot().agents[1]?.intent).toBeUndefined();
		expect(host.getSnapshot().todos).toMatchObject([{ status: "completed" }]);
		expect(host.getSnapshot().goal).toMatchObject({
			status: "active",
			tokensUsed: 12,
			tokenBudget: 99,
			timeUsedSeconds: 30,
		});
		expect(host.getStatus().state).toBe("waiting");
		expect(host.getSnapshot().ask?.unsupported).toBe(true);
		await expect(
			host.applyAction({ kind: "ask", askId: "ask-1", answers: { choice: secret } }, guest),
		).rejects.toThrow("The Ask form is no longer available or its answers are invalid.");
		expect(answerCalls).toBe(0);
	});

	test("projects live TODO phase and status changes through the host subscription", () => {
		let todos: RemoteSessionProjection["todos"] = [
			{ id: "0:0", text: "Inspect the diff", phase: "Review", status: "pending" },
		];
		const uiListeners = new Set<() => void>();
		const session = {
			sessionManager: {
				getSessionId: () => "session-1",
				getBranch: () => [],
				getEntry: () => undefined,
			},
			messages: [],
			isStreaming: false,
			isRunActive: false,
			obfuscator: undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
			subscribe: () => () => {},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => todos,
			subscribe: listener => {
				uiListeners.add(listener);
				return () => uiListeners.delete(listener);
			},
		});
		const snapshots: RemoteSessionProjection["todos"][] = [];
		const unsubscribe = host.subscribe(() => snapshots.push(host.getSnapshot().todos));

		todos = [{ id: "0:0", text: "Inspect the diff", phase: "Review", status: "completed" }];
		for (const listener of uiListeners) listener();

		expect(snapshots.at(-1)).toEqual(todos);
		unsubscribe();
	});
});

describe("remote live session projection", () => {
	test("keeps child task deliveries out of Main snapshots, history, and live updates", async () => {
		const childReport = "CHILD_REPORT_SENTINEL_B5f2";
		const taskCall = {
			role: "assistant",
			content: [{ type: "toolCall", id: "task-call", name: "task", arguments: { task: "inspect" } }],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const taskToolResult = {
			role: "toolResult",
			toolCallId: "task-call",
			toolName: "task",
			content: [{ type: "text", text: childReport }],
			details: { results: [{ id: "researcher", agent: "scout", exitCode: 0, output: childReport }] },
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage;
		const taskDelivery = {
			role: "custom",
			customType: "async-result",
			content: childReport,
			display: true,
			details: { jobs: [{ jobId: "task-job", type: "task" }] },
			timestamp: 3,
		} as unknown as AgentMessage;
		const mainReply = {
			role: "assistant",
			content: [{ type: "text", text: "Main's answer." }],
			timestamp: 4,
			stopReason: "stop",
		} as unknown as AgentMessage;
		let messages: AgentMessage[] = [taskCall, taskToolResult, taskDelivery, mainReply];
		let sessionListener: ((event: AgentSessionEvent) => void) | undefined;
		const child = {
			id: "researcher",
			title: "Researcher",
			status: "idle",
			activity: "Read the project files.",
			result: childReport,
		} as const;
		const session = {
			sessionManager: {
				getSessionId: () => "session-1",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "Main" }),
				getBranch: () => [],
				getEntry: () => undefined,
			},
			get messages() {
				return messages;
			},
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			isStreaming: false,
			isRunActive: false,
			obfuscator: undefined,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				sessionListener = listener;
				return () => {
					sessionListener = undefined;
				};
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [child],
			getTodos: () => [],
		});
		const unsubscribe = host.subscribe(() => {});

		const assertMainProjection = async (): Promise<void> => {
			const snapshot = host.getSnapshot();
			expect(snapshot.blocks.map(block => block.text).join("\n")).toContain("Main's answer.");
			expect(snapshot.blocks.map(block => block.text).join("\n")).not.toContain(childReport);
			expect(snapshot.agents).toEqual([child]);
			expect(snapshot.agents[0]?.result).toBe(childReport);
			const history = await host.getHistory?.(undefined, 50);
			expect(history?.blocks.map(block => block.text).join("\n")).toContain("Main's answer.");
			expect(history?.blocks.map(block => block.text).join("\n")).not.toContain(childReport);
		};

		await assertMainProjection();
		const liveTaskDelivery = {
			...taskDelivery,
			content: "Live child transcript must not appear in Main chat either.",
			timestamp: 5,
		} as AgentMessage;
		messages = [...messages, liveTaskDelivery];
		sessionListener?.({ type: "message_start", message: liveTaskDelivery });
		await assertMainProjection();

		const intersessionIrc = {
			role: "custom",
			customType: "irc:incoming",
			content: "IRC incoming prompt from another session.",
			display: false,
			details: {
				id: "intersession-irc-1",
				from: "other-main",
				fromLabel: "Other Main",
				message: "Please check the shared change.",
				fromParent: true,
			},
			timestamp: 6,
		} as unknown as AgentMessage;
		messages = [...messages, intersessionIrc];
		sessionListener?.({ type: "irc_message", message: intersessionIrc } as AgentSessionEvent);
		expect(host.getSnapshot().transients).toMatchObject([
			{
				kind: "irc",
				direction: "incoming",
				originLabel: "Other Main",
				text: "Please check the shared change.",
			},
		]);
		await assertMainProjection();
		unsubscribe();
	});

	test("keeps a stable block ID while a persisted system entry becomes rewindable", () => {
		const message = {
			role: "custom",
			customType: "test:system",
			content: "A user-visible system note",
			display: true,
			timestamp: 1,
		} as unknown as AgentMessage;
		let messages: AgentMessage[] = [message];
		const state: { persisted?: Record<string, unknown> } = {};
		const session = {
			sessionManager: {
				getSessionId: () => "session-1",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "system message" }),
				getBranch: () => (state.persisted ? [state.persisted] : []),
				getEntry: (entryId: string) => (state.persisted?.id === entryId ? state.persisted : undefined),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			get messages() {
				return messages;
			},
			obfuscator: undefined,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const transient = host.getSnapshot();
		const blockId = transient.blocks[0]?.blockId;
		expect(transient.rewindPoints?.[0]).toMatchObject({ navigable: false });

		state.persisted = {
			type: "custom_message",
			id: "system-entry-1",
			parentId: null,
			customType: "test:system",
			content: message.role === "custom" ? message.content : "",
			display: true,
			timestamp: new Date(1).toISOString(),
		};
		messages = [message];
		const committed = host.getSnapshot();
		expect(committed.blocks[0]?.blockId).toBe(blockId);
		expect(committed.rewindPoints?.[0]).toMatchObject({
			blockId,
			navigable: true,
			targetKind: "system",
		});
	});

	test("preserves explicit PUA titles and uses only the terminal directory name as fallback", () => {
		const state: { terminalTitle?: string } = {};
		const session = {
			sessionManager: {
				getSessionId: () => "session-1",
				getCwd: () => "/private/workspaces/Terminal Ω",
				getHeader: () => (state.terminalTitle ? { title: state.terminalTitle } : undefined),
				getBranch: () => [],
				getEntry: () => undefined,
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			obfuscator: undefined,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		expect(host.getStatus().title).toBe("Terminal Ω");
		state.terminalTitle = "\uE0B0 Terminal";
		expect(host.getStatus().title).toBe(state.terminalTitle);
		expect(JSON.stringify(host.getStatus())).not.toContain("/private/workspaces/Terminal Ω");
	});

	test("does not expose the local steering preference in remote status", () => {
		const session = {
			isStreaming: false,
			isRunActive: false,
			sessionManager: {
				getSessionId: () => "session-1",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "session" }),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		expect("steeringTarget" in host.getStatus()).toBe(false);
	});

	test("retains persisted block IDs for simple assistant messages", () => {
		const assistant = {
			role: "assistant",
			content: [{ type: "text", text: "A simple reply." }],
			timestamp: 1,
		} as unknown as AgentMessage;
		const entry = { type: "message", id: "assistant-entry", message: assistant };
		const session = {
			sessionManager: {
				getSessionId: () => "session-1",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "simple" }),
				getBranch: () => [entry],
				getEntry: (entryId: string) => (entryId === entry.id ? entry : undefined),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			messages: [assistant],
			isStreaming: false,
			isRunActive: false,
			obfuscator: undefined,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		expect(host.getSnapshot().blocks[0]?.blockId).toBe("assistant-entry");
	});

	test.each(["soft", "remote"] as const)(
		"serves the full display transcript and pages across a %s compaction without leaking hidden content",
		async method => {
			const entries: SessionEntry[] = [];
			const append = (entry: Record<string, unknown>): void => {
				const previous = entries.at(-1);
				entries.push({
					id: `entry-${entries.length}`,
					parentId: previous?.id ?? null,
					timestamp: new Date(entries.length + 1).toISOString(),
					...entry,
				} as SessionEntry);
			};
			for (let index = 0; index < 101; index++) {
				append({
					type: "message",
					message: { role: "user", content: `before-${index}`, timestamp: index } as AgentMessage,
				});
			}
			append({
				type: "custom_message",
				customType: "private:internal",
				content: "HIDDEN_CUSTOM_TRANSCRIPT_CONTENT",
				display: false,
			});
			append({
				type: "compaction",
				summary: `inline-compaction-${method}`,
				firstKeptEntryId: "entry-100",
				tokensBefore: 1234,
				method,
				...(method === "remote"
					? {
							preserveData: {
								openaiRemoteCompaction: {
									provider: "openai",
									replacementHistory: [{ role: "user", content: "PRIVATE_PROVIDER_REPLAY_CONTENT" }],
								},
							},
						}
					: {}),
			});
			for (let index = 0; index < 10; index++) {
				append({
					type: "message",
					message: { role: "user", content: `after-${index}`, timestamp: 200 + index } as AgentMessage,
				});
			}
			const sessionId = "session-compacted";
			let sessionListener: ((event: AgentSessionEvent) => void) | undefined;
			const session = {
				sessionManager: {
					getSessionId: () => sessionId,
					getCwd: () => "/tmp/project",
					getHeader: () => ({ title: "compacted" }),
					getBranch: () => entries,
					getEntry: (entryId: string) => entries.find(entry => entry.id === entryId),
					getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
				},
				// The live prompt contains only the retained tail; older branch
				// messages are projected only when a history page is requested.
				messages: [{ role: "user", content: "RUNTIME_CONTEXT_ONLY" } as AgentMessage],
				isStreaming: false,
				isRunActive: false,
				obfuscator: undefined,
				agent: {
					state: { messages: [] },
					peekSteeringQueue: () => [],
					peekFollowUpQueue: () => [],
					peekUndeliveredQueuedMessages: () => [],
				},
				tokenRate: { rate: () => null },
				getContextUsage: () => undefined,
				configuredThinkingLevel: () => undefined,
				getAvailableModels: () => [],
				getAvailableEffortSelectors: () => [],
				getGoalModeState: () => undefined,
				subscribe: (listener: (event: AgentSessionEvent) => void) => {
					sessionListener = listener;
					return () => {
						sessionListener = undefined;
					};
				},
			} as unknown as AgentSession;
			const host = createRemoteDesktopHost(session, {
				getAsk: () => undefined,
				answerAsk: () => false,
				getAgents: () => [],
				getTodos: () => [],
			});
			const unsubscribe = host.subscribe(() => {});

			const snapshot = host.getSnapshot();
			expect(snapshot.blocks).toHaveLength(99);
			expect(snapshot.blocks.some(block => block.text === "after-9")).toBe(true);
			expect(snapshot.blocks.some(block => block.text === "before-100")).toBe(true);
			expect(snapshot.blocks.some(block => block.text.includes(`inline-compaction-${method}`))).toBe(true);
			expect(snapshot.before).toBeDefined();
			expect(snapshot.before!.length).toBeLessThanOrEqual(512);

			let liveAssistant = {
				role: "assistant",
				content: [{ type: "text", text: "LIVE_UPDATE_AFTER_COMPACTION" }],
				timestamp: Date.now(),
			} as unknown as AgentMessage;
			sessionListener?.({ type: "message_update", message: liveAssistant, assistantMessageEvent: {} as never });
			expect(host.getSnapshot().blocks.some(block => block.text === "LIVE_UPDATE_AFTER_COMPACTION")).toBe(true);
			const livePage = await host.getHistory?.(undefined, 50);
			expect(livePage?.before).toBeDefined();
			expect(livePage?.before!.length).toBeLessThanOrEqual(512);
			liveAssistant = {
				...liveAssistant,
				content: [{ type: "text", text: "LIVE_UPDATE_AFTER_COMPACTION, next delta" }],
			} as AgentMessage;
			sessionListener?.({ type: "message_update", message: liveAssistant, assistantMessageEvent: {} as never });
			const pageDuringLiveUpdate = await host.getHistory?.(livePage?.before, 50);
			expect(pageDuringLiveUpdate?.stale).not.toBe(true);
			expect(pageDuringLiveUpdate?.blocks).toHaveLength(50);
			expect(
				pageDuringLiveUpdate?.blocks.some(block =>
					livePage?.blocks.some(currentBlock => currentBlock.blockId === block.blockId),
				),
			).toBe(false);

			const olderPages: Array<
				Pick<RemoteSessionProjection, "blocks" | "before" | "rewindPoints" | "branchRevision">
			> = [];
			let cursor = snapshot.before;
			const seenCursors = new Set<string>();
			while (cursor) {
				expect(seenCursors.has(cursor)).toBe(false);
				seenCursors.add(cursor);
				const page = await host.getHistory?.(cursor, 50);
				expect(page).toBeDefined();
				expect(page?.blocks.length).toBeGreaterThan(0);
				expect(page?.before).not.toBe(cursor);
				olderPages.unshift(page!);
				cursor = page?.before;
			}

			const allBlocks = [...olderPages.flatMap(page => page.blocks), ...snapshot.blocks];
			expect(allBlocks).toHaveLength(112);
			expect(new Set(allBlocks.map(block => block.blockId)).size).toBe(allBlocks.length);
			expect(allBlocks.filter(block => block.text.includes(`inline-compaction-${method}`))).toHaveLength(1);
			expect(allBlocks.some(block => block.text === "before-0")).toBe(true);
			expect(allBlocks.some(block => block.text === "after-0")).toBe(true);
			const serialized = JSON.stringify(allBlocks);
			expect(serialized).not.toContain("HIDDEN_CUSTOM_TRANSCRIPT_CONTENT");
			expect(serialized).not.toContain("PRIVATE_PROVIDER_REPLAY_CONTENT");
			expect(serialized).not.toContain("RUNTIME_CONTEXT_ONLY");
			expect(await host.getHistory?.("", 50)).toMatchObject({ stale: true });
			expect(await host.getHistory?.(`${sessionId}:0:100`, 50)).toMatchObject({ stale: true });
			expect(await host.getHistory?.(`${sessionId}:0:10000`, 50)).toMatchObject({ stale: true });

			const liveSnapshot = host.getSnapshot();
			expect(liveSnapshot.blocks.some(block => block.text === "LIVE_UPDATE_AFTER_COMPACTION, next delta")).toBe(
				true,
			);
			sessionListener?.({ type: "message_end", message: liveAssistant });
			expect(
				host.getSnapshot().blocks.some(block => block.text === "LIVE_UPDATE_AFTER_COMPACTION, next delta"),
			).toBe(true);
			unsubscribe();
		},
	);

	test("keeps cold history stowed until a bounded older page is requested", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-cold-"));
		const cold = ColdStore.open(tempDir);
		if (!cold) throw new Error("Could not create test cold store");
		try {
			const entries: SessionEntry[] = [];
			const oldMessages: AgentMessage[] = [];
			const coldReads = Array<number>(169).fill(0);
			for (let index = 0; index < 170; index++) {
				const message = {
					role: "user",
					content: `cold-${index}-${"x".repeat(2_050)}`,
					timestamp: index,
				} as AgentMessage;
				oldMessages.push(message);
				if (index < 169) {
					if (!cold.stow(message, "content")) throw new Error("Could not stow test message");
					const descriptor = Object.getOwnPropertyDescriptor(message, "content");
					const loadContent = descriptor?.get;
					if (!loadContent) throw new Error("Cold test message was not stowed");
					Object.defineProperty(message, "content", {
						get: () => {
							coldReads[index]!++;
							return loadContent.call(message);
						},
						set: descriptor.set ? value => descriptor.set!.call(message, value) : undefined,
						enumerable: true,
						configurable: true,
					});
				}
				entries.push({
					id: `cold-entry-${index}`,
					parentId: entries.at(-1)?.id ?? null,
					timestamp: new Date(index + 1).toISOString(),
					type: "message",
					message,
				} as SessionEntry);
			}
			expect(Object.getOwnPropertyDescriptor(oldMessages[168]!, "content")?.get).toBeDefined();
			entries.push({
				id: "cold-compaction",
				parentId: entries.at(-1)?.id ?? null,
				timestamp: new Date(171).toISOString(),
				type: "compaction",
				summary: "Cold history boundary",
				firstKeptEntryId: "cold-entry-169",
				tokensBefore: 1000,
				method: "soft",
			} as SessionEntry);
			const retained = {
				role: "user",
				content: "retained hot context",
				timestamp: 171,
			} as AgentMessage;
			entries.push({
				id: "cold-entry-170",
				parentId: "cold-compaction",
				timestamp: new Date(172).toISOString(),
				type: "message",
				message: retained,
			} as SessionEntry);
			const session = {
				sessionManager: {
					getSessionId: () => "cold-session",
					getCwd: () => "/tmp/project",
					getHeader: () => ({ title: "cold history" }),
					getBranch: () => entries,
					getEntry: (entryId: string) => entries.find(entry => entry.id === entryId),
					getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
				},
				messages: [
					{
						role: "compactionSummary",
						summary: "Cold history boundary",
						tokensBefore: 1000,
						timestamp: 171,
						method: "soft",
					} as unknown as AgentMessage,
					oldMessages[169]!,
					retained,
				],
				isStreaming: false,
				isRunActive: false,
				obfuscator: undefined,
				agent: {
					state: { messages: [] },
					peekSteeringQueue: () => [],
					peekFollowUpQueue: () => [],
					peekUndeliveredQueuedMessages: () => [],
				},
				tokenRate: { rate: () => null },
				getContextUsage: () => undefined,
				configuredThinkingLevel: () => undefined,
				getAvailableModels: () => [],
				getAvailableEffortSelectors: () => [],
				getGoalModeState: () => undefined,
			} as unknown as AgentSession;
			const host = createRemoteDesktopHost(session, {
				getAsk: () => undefined,
				answerAsk: () => false,
				getAgents: () => [],
				getTodos: () => [],
			});

			const snapshot = host.getSnapshot();
			expect(snapshot.blocks.map(block => block.text).join("\n")).not.toContain("cold-0-");
			expect(snapshot.blocks.some(block => block.text.startsWith("cold-169-"))).toBe(true);
			expect(snapshot.before).toBeDefined();
			expect(Object.getOwnPropertyDescriptor(oldMessages[0]!, "content")?.get).toBeDefined();
			expect(coldReads.slice(0, 72).every(count => count === 0)).toBe(true);
			expect(coldReads.slice(72).every(count => count > 0)).toBe(true);

			const page = await host.getHistory?.(snapshot.before, 50);
			expect(page?.blocks).toHaveLength(50);
			expect(page?.blocks.some(block => block.text.startsWith("cold-71-"))).toBe(true);
			expect(page?.before).toBeDefined();
			expect(coldReads.slice(0, 8).every(count => count === 0)).toBe(true);
			expect(coldReads.slice(8, 72).every(count => count > 0)).toBe(true);
			expect(Object.getOwnPropertyDescriptor(oldMessages[0]!, "content")?.get).toBeDefined();
			expect(Object.getOwnPropertyDescriptor(oldMessages[168]!, "content")?.get).toBeDefined();
		} finally {
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	test("keeps tool-call results paired when an older page boundary splits their entries", async () => {
		const entries: SessionEntry[] = [];
		const append = (message: AgentMessage): void => {
			entries.push({
				type: "message",
				id: `pair-${entries.length}`,
				parentId: entries.at(-1)?.id ?? null,
				timestamp: new Date(entries.length + 1).toISOString(),
				message,
			} as SessionEntry);
		};
		for (let index = 0; index < 40; index++) {
			append({ role: "user", content: `older-${index}`, timestamp: index } as AgentMessage);
		}
		append({
			role: "assistant",
			content: [{ type: "toolCall", id: "cross-page-call", name: "read", arguments: { path: "page.ts" } }],
			timestamp: 40,
			stopReason: "toolUse",
		} as unknown as AgentMessage);
		append({
			role: "toolResult",
			toolCallId: "cross-page-call",
			toolName: "read",
			content: [{ type: "text", text: "cross-boundary tool result" }],
			isError: false,
			timestamp: 41,
		} as unknown as AgentMessage);
		for (let index = 0; index < 99; index++) {
			append({ role: "user", content: `newer-${index}`, timestamp: 42 + index } as AgentMessage);
		}
		const session = {
			sessionManager: {
				getSessionId: () => "tool-page-session",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "tool page boundary" }),
				getBranch: () => entries,
				getEntry: (entryId: string) => entries.find(entry => entry.id === entryId),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			messages: [],
			isStreaming: false,
			isRunActive: false,
			obfuscator: undefined,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const snapshot = host.getSnapshot();
		expect(snapshot.blocks).toHaveLength(99);
		expect(snapshot.blocks.some(block => block.text.includes("cross-boundary tool result"))).toBe(false);
		const older = await host.getHistory?.(snapshot.before, 50);
		expect(older?.blocks).toHaveLength(41);
		expect(older?.blocks.filter(block => block.title === "read")).toHaveLength(1);
		expect(older?.blocks.find(block => block.title === "read")).toMatchObject({ state: "done" });
		expect(older?.blocks.find(block => block.title === "read")?.text).toContain("cross-boundary tool result");
	});

	test("does not inspect older assistant bodies when page tool results are already paired", () => {
		const entries: SessionEntry[] = [];
		let olderAssistantContentReads = 0;
		const append = (message: AgentMessage): void => {
			entries.push({
				type: "message",
				id: `pair-scan-${entries.length}`,
				parentId: entries.at(-1)?.id ?? null,
				timestamp: new Date(entries.length + 1).toISOString(),
				message,
			} as SessionEntry);
		};
		for (let index = 0; index < 19; index++) {
			append({ role: "user", content: `older-${index}`, timestamp: index } as AgentMessage);
		}
		const olderAssistant = { role: "assistant", timestamp: 19 } as AgentMessage;
		Object.defineProperty(olderAssistant, "content", {
			get: () => {
				olderAssistantContentReads++;
				return [{ type: "toolCall", id: "older-unrelated-call", name: "read", arguments: {} }];
			},
			enumerable: true,
			configurable: true,
		});
		append(olderAssistant);
		for (let index = 0; index < 30; index++) {
			append({ role: "user", content: `middle-${index}`, timestamp: 20 + index } as AgentMessage);
		}
		append({
			role: "assistant",
			content: [{ type: "toolCall", id: "paired-current-call", name: "read", arguments: {} }],
			timestamp: 50,
			stopReason: "toolUse",
		} as unknown as AgentMessage);
		append({
			role: "toolResult",
			toolCallId: "paired-current-call",
			toolName: "read",
			content: [{ type: "text", text: "paired page result" }],
			isError: false,
			timestamp: 51,
		} as unknown as AgentMessage);
		for (let index = 0; index < 68; index++) {
			append({ role: "user", content: `newer-${index}`, timestamp: 52 + index } as AgentMessage);
		}
		const session = {
			sessionManager: {
				getSessionId: () => "paired-scan-session",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "paired scan" }),
				getBranch: () => entries,
				getEntry: (entryId: string) => entries.find(entry => entry.id === entryId),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			messages: [],
			isStreaming: false,
			isRunActive: false,
			obfuscator: undefined,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});

		expect(host.getSnapshot().blocks.some(block => block.text.includes("paired page result"))).toBe(true);
		expect(olderAssistantContentReads).toBe(0);
	});

	test("keeps older long text fetchable after a fresh snapshot replaces page sources", async () => {
		const longText = `older-long-${"x".repeat(12_000)}`;
		const entries: SessionEntry[] = Array.from({ length: 220 }, (_, index) => {
			const message = {
				role: "user",
				content: index === 119 ? longText : `message-${index}`,
				timestamp: index,
			} as AgentMessage;
			return {
				type: "message",
				id: `text-entry-${index}`,
				parentId: index > 0 ? `text-entry-${index - 1}` : null,
				timestamp: new Date(index + 1).toISOString(),
				message,
			} as SessionEntry;
		});
		let runtimeMessages: AgentMessage[] = [];
		const session = {
			sessionManager: {
				getSessionId: () => "long-history-session",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "long history" }),
				getBranch: () => entries,
				getEntry: (entryId: string) => entries.find(entry => entry.id === entryId),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			get messages() {
				return runtimeMessages;
			},
			isStreaming: false,
			isRunActive: false,
			obfuscator: undefined,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});

		const snapshot = host.getSnapshot();
		const page = await host.getHistory?.(snapshot.before, 50);
		expect(page?.blocks.some(block => block.blockId === "text-entry-119")).toBe(true);
		expect(host.getBlockText?.("text-entry-119", "text")).toBe(longText);

		runtimeMessages = [{ role: "user", content: "fresh runtime context", timestamp: 221 } as AgentMessage];
		host.getSnapshot();
		expect(host.getBlockText?.("text-entry-119", "text")).toBe(longText);
	});

	test("does not cross /clear or retain a live assistant overlay across branch navigation and reload", async () => {
		const entry = (id: string, message: AgentMessage, parentId: string | null): SessionEntry =>
			({
				type: "message",
				id,
				parentId,
				timestamp: new Date(1).toISOString(),
				message,
			}) as SessionEntry;
		const oldMessages = Array.from(
			{ length: 101 },
			(_, index) => ({ role: "user", content: `before-clear-${index}`, timestamp: index }) as AgentMessage,
		);
		const oldBranch: SessionEntry[] = [];
		for (const [index, message] of oldMessages.entries()) {
			oldBranch.push(entry(`old-entry-${index}`, message, oldBranch.at(-1)?.id ?? null));
		}
		const clearMessage = { role: "user", content: "after clear", timestamp: 2 } as AgentMessage;
		let branch = oldBranch;
		let runtimeMessages: AgentMessage[] = oldMessages;
		let branchRevision = 0;
		let streaming = false;
		let sessionListener: ((event: AgentSessionEvent) => void) | undefined;
		const session = {
			sessionManager: {
				getSessionId: () => "branch-session",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "branch changes" }),
				getBranch: () => branch,
				getEntry: (entryId: string) => branch.find(entry => entry.id === entryId),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
				get branchNavigationRevision() {
					return branchRevision;
				},
			},
			get messages() {
				return runtimeMessages;
			},
			get isStreaming() {
				return streaming;
			},
			isRunActive: false,
			obfuscator: undefined,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				sessionListener = listener;
				return () => {
					sessionListener = undefined;
				};
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const unsubscribe = host.subscribe(() => {});

		const beforeClear = host.getSnapshot();
		expect(beforeClear.before).toBeDefined();
		const beforeClearBlockId = beforeClear.blocks[0]!.blockId;
		expect(host.getBlockText?.(beforeClearBlockId, "text")).toBeDefined();
		branch = [
			...oldBranch,
			{
				type: "reset_boundary",
				id: "reset-entry",
				parentId: oldBranch.at(-1)!.id,
				timestamp: new Date(102).toISOString(),
			} as SessionEntry,
			entry("clear-message", clearMessage, "reset-entry"),
		];
		runtimeMessages = [clearMessage];
		expect(host.getSnapshot().blocks.map(block => block.text)).toEqual(["after clear"]);
		expect(host.getSnapshot().before).toBeUndefined();
		expect(host.getBlockText?.(beforeClearBlockId, "text")).toBeUndefined();
		expect(await host.getHistory?.(beforeClear.before, 50)).toMatchObject({ stale: true });

		const abandonedAssistant = {
			role: "assistant",
			content: [{ type: "text", text: "abandoned old-branch reply" }],
			timestamp: 3,
		} as unknown as AgentMessage;
		streaming = true;
		sessionListener?.({
			type: "message_update",
			message: abandonedAssistant,
			assistantMessageEvent: {} as never,
		});
		expect(host.getSnapshot().blocks.some(block => block.text.includes("abandoned old-branch reply"))).toBe(true);

		const newBranchMessage = { role: "user", content: "new branch", timestamp: 4 } as AgentMessage;
		branch = [entry("new-branch-entry", newBranchMessage, null)];
		runtimeMessages = [newBranchMessage];
		branchRevision++;
		streaming = true;
		const newBranchAssistant = {
			role: "assistant",
			content: [{ type: "text", text: "first update on new branch" }],
			timestamp: 4,
		} as unknown as AgentMessage;
		sessionListener?.({
			type: "message_update",
			message: newBranchAssistant,
			assistantMessageEvent: {} as never,
		});
		const newBranchSnapshot = host.getSnapshot();
		expect(newBranchSnapshot.blocks.some(block => block.text === "new branch")).toBe(true);
		expect(newBranchSnapshot.blocks.some(block => block.text.includes("first update on new branch"))).toBe(true);
		expect(newBranchSnapshot.blocks.some(block => block.text.includes("abandoned old-branch reply"))).toBe(false);

		const reloadedMessage = { role: "user", content: "reloaded body", timestamp: 5 } as AgentMessage;
		branch = [entry("new-branch-entry", reloadedMessage, null)];
		runtimeMessages = [reloadedMessage];
		streaming = false;
		expect(host.getSnapshot().blocks.map(block => block.text)).toEqual(["reloaded body"]);
		unsubscribe();
	});

	test("keeps mixed live block IDs through persistence and reconnect while preserving entry-specific rewinds", async () => {
		const call = { type: "toolCall", id: "read-live-1", name: "read", arguments: { path: "sample.ts" } };
		const longText = `${"中".repeat(3_000)}\n\n历史正文结束`;
		const liveAssistant = {
			role: "assistant",
			content: [{ type: "text", text: "Before." }, call, { type: "text", text: longText }],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const persistedAssistant = { ...liveAssistant } as AgentMessage;
		const result = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			content: [{ type: "text", text: "Read complete." }],
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage;
		const state: { branch: Record<string, unknown>[] } = { branch: [] };
		let messages: AgentMessage[] = [];
		let streaming = true;
		let sessionListener: ((event: AgentSessionEvent) => void) | undefined;
		const runToolCallIds = new Set([call.id]);
		const session = {
			sessionManager: {
				getSessionId: () => "session-1",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "mixed" }),
				getBranch: () => state.branch,
				getEntry: (entryId: string) => state.branch.find(entry => entry.id === entryId),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			get messages() {
				return messages;
			},
			get isStreaming() {
				return streaming;
			},
			runToolCallIds,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			obfuscator: undefined,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				sessionListener = listener;
				return () => {
					sessionListener = undefined;
				};
			},
		} as unknown as AgentSession;
		const ui = {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		};
		const host = createRemoteDesktopHost(session, ui);
		const unsubscribe = host.subscribe(() => host.getSnapshot());
		const ids = () => host.getSnapshot().blocks.map(block => block.blockId);
		const emit = (event: AgentSessionEvent): void => sessionListener?.(event);

		emit({ type: "message_update", message: liveAssistant, assistantMessageEvent: {} as never });
		const liveIds = ["m:0", "m:0:tool:read-live-1", "m:0:text:2"];
		expect(ids()).toEqual(liveIds);

		const assistantEntry = { type: "message", id: "assistant-entry", message: persistedAssistant };
		messages = [persistedAssistant];
		state.branch = [assistantEntry];
		emit({ type: "message_end", message: persistedAssistant });
		expect(ids()).toEqual(liveIds);

		const resultEntry = { type: "message", id: "result-entry", message: result };
		messages = [persistedAssistant, result];
		state.branch = [assistantEntry, resultEntry];
		streaming = false;
		emit({ type: "message_end", message: result });
		expect(ids()).toEqual(liveIds);
		expect(host.getSnapshot().blocks[1]).toMatchObject({ state: "done" });
		const rewindPoints = host.getSnapshot().rewindPoints ?? [];
		expect(rewindPoints.map(point => point.blockId)).toEqual([
			"m:0",
			"m:0:tool:read-live-1",
			"m:0:tool:read-live-1",
			"m:0:text:2",
		]);
		expect(new Set(rewindPoints.map(point => point.pointId)).size).toBe(4);
		expect(rewindPoints.every(point => point.navigable)).toBe(true);

		const reconnected = createRemoteDesktopHost(session, ui).getSnapshot();
		expect(reconnected.blocks.map(block => block.blockId)).toEqual(liveIds);
		expect(reconnected.rewindPoints?.map(point => point.blockId)).toEqual(rewindPoints.map(point => point.blockId));
		const page = await host.getHistory?.(undefined, 1, owner);
		expect(page?.blocks.map(block => block.blockId)).toEqual(["m:0:text:2"]);
		expect(host.getBlockText?.("m:0:text:2", "text")).toBe(longText);
		const olderPage = await host.getHistory?.(page?.before, 1, owner);
		expect(olderPage?.blocks.map(block => block.blockId)).toEqual(["m:0:tool:read-live-1"]);
		unsubscribe();
	});

	test("streams two assistant updates and partial tool output through the actual host adapter", () => {
		let sessionId = "session-1";
		let messages: AgentMessage[] = [];
		let sessionListener: ((event: AgentSessionEvent) => void) | undefined;
		const session = {
			sessionManager: {
				getSessionId: () => sessionId,
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "streaming" }),
				getBranch: () => [],
				getEntry: () => undefined,
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			messages,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			isStreaming: true,
			isRunActive: true,
			obfuscator: undefined,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				sessionListener = listener;
				return () => {
					sessionListener = undefined;
				};
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const unsubscribe = host.subscribe(() => {});
		const readBlock = () => host.getSnapshot().blocks.at(-1);
		const emit = (event: AgentSessionEvent): void => sessionListener?.(event);

		const firstText = { type: "text", text: "first delta" };
		const firstDelta = {
			role: "assistant",
			content: [firstText],
			timestamp: 1,
			stopReason: "stop",
		} as unknown as AgentMessage;
		emit({ type: "message_update", message: firstDelta, assistantMessageEvent: {} as never });
		expect(readBlock()?.text).toContain("first delta");
		expect(host.getBlockText?.("m:0", "text")).toContain("first delta");
		firstText.text = "fixed delta";
		emit({ type: "message_update", message: firstDelta, assistantMessageEvent: {} as never });
		expect(readBlock()?.text).toBe("fixed delta");
		expect(host.getBlockText?.("m:0", "text")).toBe("fixed delta");
		const secondDelta = {
			...firstDelta,
			content: [{ type: "text", text: "first delta, second delta" }],
		} as AgentMessage;
		emit({ type: "message_update", message: secondDelta, assistantMessageEvent: {} as never });
		expect(readBlock()?.text).toContain("first delta, second delta");
		expect(host.getBlockText?.("m:0", "text")).toContain("first delta, second delta");

		messages = [secondDelta];
		(session as unknown as { messages: AgentMessage[] }).messages = messages;
		emit({ type: "message_end", message: secondDelta });
		const toolCall = {
			role: "assistant",
			content: [{ type: "toolCall", id: "browser-1", name: "browser", arguments: { action: "open" } }],
			timestamp: 2,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		emit({ type: "message_update", message: toolCall, assistantMessageEvent: {} as never });
		emit({ type: "tool_execution_start", toolCallId: "browser-1", toolName: "browser", args: {} });
		emit({
			type: "tool_execution_update",
			toolCallId: "browser-1",
			toolName: "browser",
			args: {},
			partialResult: { content: [{ type: "text", text: "browser is waiting on a page" }], isError: false },
		});
		expect(readBlock()).toMatchObject({ title: "browser", state: "running" });
		expect(readBlock()?.text).toContain("browser is waiting on a page");
		expect(host.getBlockText?.(readBlock()!.blockId, "text")).toBeUndefined();
		emit({
			type: "tool_execution_end",
			toolCallId: "browser-1",
			toolName: "browser",
			result: { content: [{ type: "text", text: "Browser finished." }], isError: false },
		});
		expect(readBlock()).toMatchObject({ title: "browser", state: "done" });
		expect(readBlock()?.text).toContain("Browser finished.");
		emit({
			type: "tool_execution_update",
			toolCallId: "browser-1",
			toolName: "browser",
			args: {},
			partialResult: { content: [{ type: "text", text: "late browser progress" }], isError: false },
		});
		expect(readBlock()).toMatchObject({ title: "browser", state: "done" });
		expect(readBlock()?.text).toContain("Browser finished.");
		const ircCreatedAt = Date.now();
		emit({
			type: "irc_message",
			message: {
				role: "custom",
				customType: "irc:relay",
				content: "[IRC `child-a` → `child-b`]\n\nPlease check the branch.",
				display: true,
				details: { from: "child-a", fromLabel: "Scout", to: "child-b", body: "Please check the branch." },
				timestamp: ircCreatedAt,
			},
		});
		expect(host.getSnapshot().transients).toMatchObject([
			{
				kind: "irc",
				direction: "relay",
				originLabel: "Scout",
				recipientLabel: "child-b",
				text: "Please check the branch.",
			},
		]);
		emit({ type: "agent_end", messages: [] });
		expect(host.getSnapshot().transients).toHaveLength(1);
		messages = [];
		(session as unknown as { messages: AgentMessage[] }).messages = messages;
		sessionId = "session-2";
		emit({ type: "agent_end", messages: [] });
		expect(host.getSnapshot().blocks).toEqual([]);
		unsubscribe();
	});

	test("streams read and wait once across result events and restored host snapshots", () => {
		let messages: AgentMessage[] = [];
		let sessionListener: ((event: AgentSessionEvent) => void) | undefined;
		let streaming = true;
		const session = {
			sessionManager: {
				getSessionId: () => "session-read-wait",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "read and wait" }),
				getBranch: () => [],
				getEntry: () => undefined,
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			get messages() {
				return messages;
			},
			get isStreaming() {
				return streaming;
			},
			isRunActive: true,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			obfuscator: undefined,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				sessionListener = listener;
				return () => {
					sessionListener = undefined;
				};
			},
		} as unknown as AgentSession;
		const ui = {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		};
		const host = createRemoteDesktopHost(session, ui);
		const unsubscribe = host.subscribe(() => {});
		const emit = (event: AgentSessionEvent): void => sessionListener?.(event);
		const assistant = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "read-1",
					name: "read",
					arguments: { path: "src/file.ts" },
					intent: "读取文件",
				},
				{
					type: "toolCall",
					id: "wait-1",
					name: "wait",
					arguments: {},
					intent: "等待回执",
				},
			],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		emit({ type: "message_update", message: assistant, assistantMessageEvent: {} as never });
		emit({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: {} });
		emit({
			type: "tool_execution_update",
			toolCallId: "read-1",
			toolName: "read",
			args: {},
			partialResult: { content: [{ type: "text", text: "partial read output" }], isError: false },
		});
		emit({
			type: "tool_execution_end",
			toolCallId: "read-1",
			toolName: "read",
			result: { content: [{ type: "text", text: "final read output" }], isError: false },
		});
		emit({ type: "tool_execution_start", toolCallId: "wait-1", toolName: "wait", args: {} });
		emit({
			type: "tool_execution_update",
			toolCallId: "wait-1",
			toolName: "wait",
			args: {},
			partialResult: { content: [{ type: "text", text: "wait progress" }], isError: false },
		});

		const live = host.getSnapshot().blocks;
		expect(live).toHaveLength(2);
		expect(live.map(block => [block.title, block.state])).toEqual([
			["read", "done"],
			["wait", "running"],
		]);
		expect(live[0]?.text).toContain("final read output");
		expect(live[1]?.text).toContain("wait progress");
		const liveIds = live.map(block => block.blockId);

		const readResult = {
			role: "toolResult",
			toolCallId: "read-1",
			toolName: "read",
			content: [{ type: "text", text: "final read output" }],
			isError: false,
			timestamp: 2,
		};
		const waitResult = {
			role: "toolResult",
			toolCallId: "wait-1",
			toolName: "wait",
			content: [{ type: "text", text: "wait completed" }],
			details: { op: "wait", jobs: [{ id: "worker", status: "completed" }] },
			isError: false,
			timestamp: 3,
		};
		messages = [assistant, readResult, waitResult] as unknown as AgentMessage[];
		streaming = false;
		emit({ type: "message_end", message: assistant });
		emit({ type: "message_end", message: readResult as unknown as AgentMessage });
		emit({ type: "message_end", message: waitResult as unknown as AgentMessage });

		const completed = host.getSnapshot().blocks;
		expect(completed).toHaveLength(2);
		expect(completed.map(block => [block.title, block.state])).toEqual([
			["read", "done"],
			["wait", "done"],
		]);
		expect(completed.map(block => block.blockId)).toEqual(liveIds);
		expect(completed[0]?.text).toContain("final read output");
		expect(completed[1]?.summary).toBe("等待结果：1 项完成");
		expect(createRemoteDesktopHost(session, ui).getSnapshot().blocks).toEqual(completed);
		unsubscribe();
	});

	test("reuses unchanged snapshot/history blocks through streaming updates", async () => {
		const bodyReads = Array<number>(131).fill(0);
		let lastAssistantBody = "stable assistant body 130";
		const entries: SessionEntry[] = Array.from({ length: bodyReads.length }, (_, index) => {
			const message = {
				role: index === bodyReads.length - 1 ? "assistant" : "user",
				timestamp: index,
			} as AgentMessage;
			Object.defineProperty(message, "content", {
				get: () => {
					bodyReads[index]!++;
					return index === bodyReads.length - 1
						? [{ type: "text", text: lastAssistantBody }]
						: `stable body ${index}`;
				},
				enumerable: true,
				configurable: true,
			});
			return {
				type: "message",
				id: `stable-entry-${index}`,
				parentId: index > 0 ? `stable-entry-${index - 1}` : null,
				timestamp: new Date(index + 1).toISOString(),
				message,
			} as SessionEntry;
		});
		let activeEntries: readonly SessionEntry[] = entries;
		let runtimeMessages: AgentMessage[] = [];
		let streaming = false;
		let sessionListener: ((event: AgentSessionEvent) => void) | undefined;
		const session = {
			sessionManager: {
				getSessionId: () => "stable-projection-session",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "stable projection" }),
				getBranch: () => activeEntries.slice(),
				getBranchView: () => activeEntries,
				getResetStartIndex: () => 0,
				getLatestCompactionIndex: () => -1,
				getEntry: (entryId: string) => activeEntries.find(entry => entry.id === entryId),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
				get branchNavigationRevision() {
					return 0;
				},
			},
			get messages() {
				return runtimeMessages;
			},
			get isStreaming() {
				return streaming;
			},
			isRunActive: false,
			obfuscator: undefined,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				sessionListener = listener;
				return () => {
					sessionListener = undefined;
				};
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const unsubscribe = host.subscribe(() => {});

		const snapshot = host.getSnapshot();
		expect(snapshot.blocks).toHaveLength(100);
		expect(snapshot.before).toBeDefined();
		expect(bodyReads.slice(0, 31)).toEqual(Array(31).fill(0));

		const older = await host.getHistory?.(snapshot.before, 50);
		expect(older?.blocks).toHaveLength(31);
		expect(bodyReads.slice(0, 31).every(count => count > 0)).toBe(true);
		const olderReads = bodyReads.slice(0, 31);
		const repeatedOlder = await host.getHistory?.(snapshot.before, 50);
		expect(repeatedOlder?.blocks).toEqual(older?.blocks);
		expect(bodyReads.slice(0, 31)).toEqual(olderReads);
		const readsBeforeStreaming = [...bodyReads];

		streaming = true;
		const liveAssistant = {
			role: "assistant",
			content: [{ type: "text", text: "new live response" }],
			timestamp: 132,
		} as unknown as AgentMessage;
		runtimeMessages = [liveAssistant];
		sessionListener?.({ type: "message_update", message: liveAssistant, assistantMessageEvent: {} as never });
		const liveSnapshot = host.getSnapshot();
		expect(liveSnapshot.blocks.at(-1)?.text).toContain("new live response");
		expect(bodyReads).toEqual(readsBeforeStreaming);

		lastAssistantBody = "reloaded assistant body 130";
		activeEntries = [entries.at(-1)!];
		streaming = false;
		const reloadedSnapshot = host.getSnapshot();
		expect(reloadedSnapshot.blocks.map(block => block.text)).toEqual(["reloaded assistant body 130"]);
		unsubscribe();
	});

	test("keeps live tool state and attachments when the same active branch view is rememoized", async () => {
		const userMessage = {
			role: "user",
			content: [
				{ type: "text", text: "attached" },
				{ type: "image", mimeType: "image/png", data: "AQIDBA==" },
			],
			timestamp: 1,
		} as unknown as AgentMessage;
		const userEntry = {
			type: "message",
			id: "active-user-entry",
			parentId: null,
			timestamp: new Date(1).toISOString(),
			message: userMessage,
		} as SessionEntry;
		let branch: readonly SessionEntry[] = [userEntry];
		let listener: ((event: AgentSessionEvent) => void) | undefined;
		const toolCallId = "off-branch-bash";
		const liveAssistant = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: toolCallId,
					name: "bash",
					arguments: { command: "still running" },
				},
			],
			timestamp: 2,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const session = {
			sessionManager: {
				getSessionId: () => "off-branch-session",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "off-branch" }),
				getBranch: () => [...branch],
				getBranchView: () => branch,
				getResetStartIndex: () => 0,
				getLatestCompactionIndex: () => -1,
				getEntry: (entryId: string) => branch.find(entry => entry.id === entryId),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			messages: [],
			isStreaming: true,
			isRunActive: true,
			runToolCallIds: new Set([toolCallId]),
			obfuscator: undefined,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
			subscribe: (callback: (event: AgentSessionEvent) => void) => {
				listener = callback;
				return () => {
					listener = undefined;
				};
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const unsubscribe = host.subscribe(() => {});
		listener?.({ type: "message_update", message: liveAssistant, assistantMessageEvent: {} as never });
		listener?.({ type: "tool_execution_start", toolCallId, toolName: "bash", args: {} });

		const first = host.getSnapshot();
		const attachmentId = first.blocks[0]?.attachments?.[0]?.attachmentId;
		expect(first.blocks.find(block => block.title === "bash")?.state).toBe("running");
		expect(attachmentId).toBeDefined();
		expect((await host.getAttachment?.(attachmentId!, 0, 4))?.bytes).toEqual(new Uint8Array([1, 2, 3, 4]));

		branch = [...branch];
		const afterOffBranchAppend = host.getSnapshot();
		expect(afterOffBranchAppend.blocks.find(block => block.title === "bash")?.state).toBe("running");
		expect(afterOffBranchAppend.blocks[0]?.attachments?.[0]?.attachmentId).toBe(attachmentId);
		expect((await host.getAttachment?.(attachmentId!, 0, 4))?.bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
		unsubscribe();
	});

	test("preserves a real SnapCompact rescue successor across a history page boundary", async () => {
		const entries: SessionEntry[] = [];
		const append = (entry: Record<string, unknown>): void => {
			const previous = entries.at(-1);
			entries.push({
				id: `compact-entry-${entries.length}`,
				parentId: previous?.id ?? null,
				timestamp: new Date(entries.length + 1).toISOString(),
				...entry,
			} as SessionEntry);
		};
		for (let index = 0; index < 139; index++) {
			append({
				type: "message",
				message: { role: "user", content: `before-${index}`, timestamp: index } as AgentMessage,
			});
		}
		const firstKeptEntryId = entries[138]!.id;
		append({
			type: "compaction",
			summary: "source SnapCompact summary",
			firstKeptEntryId,
			tokensBefore: 1000,
			method: "snapcompact",
		});
		append({
			type: "compaction",
			summary: "rescue replacement summary",
			firstKeptEntryId,
			tokensBefore: 1000,
			method: "snapcompact",
		});
		for (let index = 141; index < 200; index++) {
			append({
				type: "message",
				message: { role: "user", content: `middle-${index}`, timestamp: index } as AgentMessage,
			});
		}
		append({
			type: "compaction",
			summary: "later compaction",
			firstKeptEntryId,
			tokensBefore: 2000,
			method: "soft",
		});
		for (let index = 201; index < 240; index++) {
			append({
				type: "message",
				message: { role: "user", content: `after-${index}`, timestamp: index } as AgentMessage,
			});
		}
		const session = {
			sessionManager: {
				getSessionId: () => "snapcompact-boundary-session",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "snapcompact boundary" }),
				getBranch: () => entries.slice(),
				getBranchView: () => entries,
				getResetStartIndex: () => 0,
				getLatestCompactionIndex: () => entries.findLastIndex(entry => entry.type === "compaction"),
				getEntry: (entryId: string) => entries.find(entry => entry.id === entryId),
				getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			},
			messages: [],
			isStreaming: false,
			isRunActive: false,
			obfuscator: undefined,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});

		const snapshot = host.getSnapshot();
		expect(snapshot.before).toBeDefined();
		expect(snapshot.blocks.filter(block => block.blockId === "compact-entry-140")).toHaveLength(1);
		expect(snapshot.blocks.find(block => block.blockId === "compact-entry-140")?.text).toContain(
			"Superseded compaction summary",
		);
		expect(snapshot.blocks.find(block => block.blockId === "compact-entry-200")?.text).toContain("later compaction");
		const page = await host.getHistory?.(snapshot.before, 50);
		expect(page?.blocks).toHaveLength(50);
		expect(page?.blocks.some(block => block.blockId === "compact-entry-139")).toBe(false);
	});
});

describe("remote visible transcript projection", () => {
	test("projects live TUI TODO phases, labels, text, and task statuses", () => {
		expect(
			projectRemoteTodos([
				{
					name: "Review",
					tasks: [
						{ content: "Inspect the diff", status: "in_progress" },
						{ content: "Run tests", status: "pending" },
					],
				},
				{
					name: "Finish",
					tasks: [
						{ content: "Report result", status: "completed" },
						{ content: "Drop obsolete branch", status: "abandoned" },
					],
				},
			]),
		).toEqual([
			{ id: "0:0", text: "Inspect the diff", status: "in_progress", phase: "Review" },
			{ id: "0:1", text: "Run tests", status: "pending", phase: "Review" },
			{ id: "1:0", text: "Report result", status: "completed", phase: "Finish" },
			{ id: "1:1", text: "Drop obsolete branch", status: "abandoned", phase: "Finish" },
		]);
	});

	test("keeps completed tool calls terminal while a later call in the same turn is pending", () => {
		const assistant = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Review" } },
				{ type: "toolCall", id: "wait-1", name: "wait", arguments: {} },
			],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const todoResult = {
			role: "toolResult",
			toolCallId: "todo-1",
			toolName: "todo",
			content: [{ type: "text", text: "Todo completed." }],
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage;
		const projection = projectRemoteMessages({
			sessionId: "s1",
			messages: [assistant, todoResult],
			streaming: true,
			runningToolCallIds: new Set(["todo-1", "wait-1"]),
		});

		expect(projection.blocks.filter(block => block.kind === "tool").map(block => [block.title, block.state])).toEqual(
			[
				["todo", "done"],
				["wait", "running"],
			],
		);
		const historyPage = projectRemoteMessages({
			sessionId: "s1",
			messages: [assistant, todoResult],
			streaming: true,
			runningToolCallIds: new Set(["todo-1", "wait-1"]),
			before: 1,
		});
		expect(historyPage.blocks.map(block => [block.title, block.state])).toEqual([["todo", "done"]]);
		const partialProjection = projectRemoteMessages({
			sessionId: "s1",
			messages: [assistant, todoResult],
			streaming: true,
			runningToolCallIds: new Set(["todo-1", "wait-1"]),
			partialToolCallIds: new Set(["todo-1"]),
		});
		expect(
			partialProjection.blocks.filter(block => block.kind === "tool").map(block => [block.title, block.state]),
		).toEqual([
			["todo", "running"],
			["wait", "running"],
		]);
	});

	test("projects a wait timeout as a distinct terminal tool state", () => {
		const assistant = {
			role: "assistant",
			content: [{ type: "toolCall", id: "wait-timeout", name: "wait", arguments: {} }],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const timeoutResult = {
			role: "toolResult",
			toolCallId: "wait-timeout",
			toolName: "wait",
			content: [{ type: "text", text: "No job finished." }],
			details: {
				op: "wait",
				timedOut: true,
				jobs: [{ id: "job-1", status: "running" }],
			},
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage;

		const projection = projectRemoteMessages({ sessionId: "s1", messages: [assistant, timeoutResult] });

		expect(projection.blocks.filter(block => block.kind === "tool")).toMatchObject([
			{ title: "wait", state: "timeout" },
		]);
	});

	test("keeps meaningful orphan tool results visible without generic empty rows", () => {
		const projection = projectRemoteMessages({
			sessionId: "s1",
			messages: [
				{
					role: "toolResult",
					toolCallId: "orphan-read",
					toolName: "read",
					content: [{ type: "text", text: "Read completed with useful output." }],
					isError: false,
					timestamp: 1,
				},
				{
					role: "toolResult",
					toolCallId: "orphan-wait",
					toolName: "wait",
					content: [{ type: "text", text: "One job finished." }],
					details: { op: "wait", timedOut: true },
					isError: false,
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "unnamed-result",
					content: [{ type: "text", text: "Valid unnamed result content." }],
					isError: false,
					timestamp: 3,
				},
				{
					role: "toolResult",
					toolCallId: "empty-unnamed-result",
					toolName: "",
					content: [],
					isError: false,
					timestamp: 4,
				},
			] as unknown as AgentMessage[],
		});

		expect(projection.blocks.map(({ title, summary, state }) => [title, summary, state])).toEqual([
			["read", "Read completed with useful output.", "done"],
			["wait", "One job finished.", "timeout"],
			[undefined, "Valid unnamed result content.", "done"],
		]);
	});

	test("keeps attachments and live/error status on unnamed tool results", () => {
		const image = {
			role: "toolResult",
			toolCallId: "image-result",
			toolName: "",
			content: [{ type: "image", mimeType: "image/png", data: "AQ==" }],
			isError: false,
			timestamp: 1,
		};
		const partial = {
			role: "toolResult",
			toolCallId: "partial-result",
			toolName: "",
			content: [{ type: "text", text: "Partial output." }],
			isError: false,
			timestamp: 2,
		};
		const failed = {
			role: "toolResult",
			toolCallId: "failed-result",
			toolName: "",
			content: [],
			isError: true,
			timestamp: 3,
		};
		const projection = projectRemoteMessages({
			sessionId: "s1",
			messages: [image, partial, failed] as unknown as AgentMessage[],
			partialToolCallIds: new Set(["partial-result"]),
		});

		expect(projection.blocks.map(({ summary, state, attachments }) => [summary, state, attachments?.length])).toEqual(
			[
				["[image]", "done", 1],
				["Partial output.", "running", undefined],
				[undefined, "error", undefined],
			],
		);
		expect(projection.attachments.size).toBe(1);
	});

	test("names bash and Python execution blocks instead of leaving generic tool rows", () => {
		const projection = projectRemoteMessages({
			sessionId: "s1",
			messages: [
				{
					role: "bashExecution",
					command: "printf ok",
					output: "ok",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: 1,
				},
				{
					role: "pythonExecution",
					code: "raise ValueError()",
					output: "ValueError",
					exitCode: 1,
					cancelled: false,
					truncated: false,
					timestamp: 2,
				},
			] as unknown as AgentMessage[],
		});

		expect(projection.blocks.map(({ title, summary, state }) => [title, summary, state])).toMatchObject([
			["bash", expect.stringContaining("user-bash!"), "done"],
			["python", expect.stringContaining("user-python!"), "error"],
		]);
	});

	test("projects structured tool intent for live, completed, and historical calls", () => {
		const secret = "REMOTE_TOOL_INTENT_SECRET_4187";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const assistant = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "finished-intent",
					name: "read",
					arguments: { path: "src/index.ts" },
					intent: "Review the changed source",
				},
				{
					type: "toolCall",
					id: "live-intent",
					name: "grep",
					arguments: { pattern: "private input" },
					intent: `Inspect matches for ${secret}\u001b[31m hidden\u001b[0m\nwithout echoing args`,
				},
			],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const finishedResult = {
			role: "toolResult",
			toolCallId: "finished-intent",
			toolName: "read",
			content: [{ type: "text", text: "Source loaded." }],
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage;
		const options = {
			sessionId: "s1",
			messages: [assistant, finishedResult],
			obfuscator,
			streaming: true,
			runningToolCallIds: new Set(["finished-intent", "live-intent"]),
		};
		const projection = projectRemoteMessages(options);
		const tools = projection.blocks.filter(block => block.kind === "tool");

		expect(tools.map(block => [block.intent, block.state])).toEqual([
			["Review the changed source", "done"],
			[expect.stringContaining("Inspect matches for"), "running"],
		]);
		expect(tools[1]?.intent).not.toContain(secret);
		expect(tools[1]?.intent).not.toContain("\u001b");
		expect(tools[1]?.intent).not.toContain("\n");
		expect(Array.from(tools[1]?.intent ?? "").length).toBeLessThanOrEqual(112);

		const historicalPage = projectRemoteMessages({ ...options, before: 1, limit: 1 });
		expect(historicalPage.blocks).toHaveLength(1);
		expect(historicalPage.blocks[0]).toMatchObject({
			intent: "Review the changed source",
			state: "done",
		});
	});

	test("settles background task/bash receipts and earlier waits without settling the live wait", () => {
		const assistant = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "task-launch", name: "task", arguments: { task: "background work" } },
				{ type: "toolCall", id: "bash-launch", name: "bash", arguments: { command: "npm test &" } },
				{ type: "toolCall", id: "wait-finished", name: "wait", arguments: { i: "check previous jobs" } },
				{ type: "toolCall", id: "wait-live", name: "wait", arguments: { i: "check again" } },
			],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const taskReceipt = {
			role: "toolResult",
			toolCallId: "task-launch",
			toolName: "task",
			content: [{ type: "text", text: "Background task launched." }],
			details: { results: [{ id: "task-job", agent: "Scout", status: "running" }] },
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage;
		const bashReceipt = {
			role: "toolResult",
			toolCallId: "bash-launch",
			toolName: "bash",
			content: [{ type: "text", text: "Started background job bash-job." }],
			details: { jobId: "bash-job", state: "running" },
			isError: false,
			timestamp: 3,
		} as unknown as AgentMessage;
		const completedWait = {
			role: "toolResult",
			toolCallId: "wait-finished",
			toolName: "wait",
			content: [{ type: "text", text: "16 lines of output." }],
			details: { op: "wait", jobs: [{ id: "bash-job", status: "completed" }] },
			isError: false,
			timestamp: 4,
		} as unknown as AgentMessage;
		const projection = projectRemoteMessages({
			sessionId: "s1",
			messages: [assistant, taskReceipt, bashReceipt, completedWait],
			taskResultMode: "receipt",
			streaming: true,
			runningToolCallIds: new Set(["task-launch", "bash-launch", "wait-finished", "wait-live"]),
		});

		expect(projection.blocks.filter(block => block.kind === "tool").map(block => [block.title, block.state])).toEqual(
			[
				["task", "done"],
				["bash", "done"],
				["wait", "done"],
				["wait", "running"],
			],
		);
		expect(projection.blocks[1]?.text).toContain("Started background job");
		expect(projection.blocks[2]?.text).toContain("16 lines of output.");
	});

	test("keeps persisted IRC messages out of durable blocks and rewind targets", () => {
		const messages = [
			{
				role: "custom",
				customType: "irc:incoming",
				content: "IRC incoming prompt",
				display: true,
				timestamp: 1,
			},
			{
				role: "user",
				content: "Parent IRC steer",
				parentIrc: { from: "other-main", body: "Parent message" },
				timestamp: 2,
			},
		] as unknown as AgentMessage[];
		const projection = projectRemoteMessages({
			sessionId: "s1",
			messages,
			rewindPointForEntry: () => ({ pointId: "should-not-exist", navigable: true }),
		});
		expect(projection.blocks).toEqual([]);
		expect(projection.rewindPoints).toEqual([]);
	});

	test("compacts Main task results and rewind previews but keeps child details and non-task jobs", () => {
		const childReport = "CHILD_TASK_REPORT_SENTINEL_63a9";
		const imageData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]).toString("base64");
		const taskCall = {
			role: "assistant",
			content: [{ type: "toolCall", id: "task-1", name: "task", arguments: { task: "inspect" } }],
			timestamp: 2,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const taskToolResult = {
			role: "toolResult",
			toolCallId: "task-1",
			toolName: "task",
			content: [
				{ type: "text", text: childReport },
				{ type: "image", mimeType: "image/png", data: imageData },
			],
			details: {
				results: [
					{ id: "child-task-1", agent: "scout", exitCode: 0, output: childReport },
					{ id: "child-task-2", agent: "reviewer", exitCode: 1, error: "partial failure", output: childReport },
				],
			},
			isError: false,
			timestamp: 3,
		} as unknown as AgentMessage;
		const messages = [
			{ role: "user", content: "Main request", timestamp: 1 },
			taskCall,
			taskToolResult,
			{
				role: "custom",
				customType: "async-result",
				content: "Child task transcript that belongs in the agent card.",
				display: true,
				details: { jobs: [{ jobId: "task-job", type: "task" }] },
				timestamp: 4,
			},
			{
				role: "custom",
				customType: "async-result",
				content: "Non-task job result belongs in Main.",
				display: true,
				details: { jobs: [{ jobId: "shell-job", type: "bash" }] },
				timestamp: 5,
			},
			{
				role: "custom",
				customType: "async-result",
				content: "Mixed task and shell result belongs in Main.",
				display: true,
				details: {
					jobs: [
						{ jobId: "task-job-2", type: "task" },
						{ jobId: "shell-job-2", type: "bash" },
					],
				},
				timestamp: 6,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Main's own reply." }],
				timestamp: 7,
				stopReason: "stop",
			},
		] as unknown as AgentMessage[];

		const projection = projectRemoteMessages({
			sessionId: "s1",
			messages,
			taskResultMode: "receipt",
			messageEntryIds: new Map([
				[taskCall, "task-call-entry"],
				[taskToolResult, "task-result-entry"],
			]),
			rewindPointForEntry: entryId => ({ pointId: entryId ?? "unknown", navigable: true }),
		});
		const text = projection.blocks.map(block => block.text).join("\n");
		expect(text).toContain("Main request");
		expect(text).toContain("task");
		expect(projection.blocks.some(block => block.kind === "tool")).toBe(true);
		expect(text).toContain("[task] scout (child-task-1) done");
		expect(text).toContain("reviewer (child-task-2) failed");
		expect(text).toContain("Main's own reply.");
		expect(text).not.toContain(childReport);
		expect(projection.attachments.size).toBe(0);
		const resultRewind = projection.rewindPoints.find(point => point.pointId === "task-result-entry");
		expect(resultRewind?.preview).toContain("[task] scout (child-task-1) done");
		expect(resultRewind?.preview).not.toContain(childReport);
		expect(text).not.toContain("task-job");
		expect(text).toContain("[async-result] shell-job");
		expect(text).toContain("[async-result] shell-job-2");
		expect(text).not.toContain("task-job-2");

		const childDetails = projectRemoteMessages({ sessionId: "child", messages: [taskCall, taskToolResult] });
		expect(childDetails.blocks.map(block => block.text).join("\n")).toContain(childReport);
		expect(childDetails.attachments.size).toBe(1);
	});

	test("projects content-less compaction summaries without assuming content is an array", () => {
		const summary = {
			role: "compactionSummary",
			summary: "The first tasks were completed.",
			timestamp: 1,
		} as unknown as AgentMessage;
		const projection = projectRemoteMessages({
			sessionId: "s1",
			messages: [summary],
			messageIds: new Map([[summary, "summary-entry"]]),
			rewindPointForEntry: () => ({ pointId: "summary-point", navigable: true }),
		});
		expect(projection.blocks[0]?.text).toContain("The first tasks were completed.");
		expect(projection.rewindPoints[0]).toMatchObject({
			pointId: "summary-point",
			targetKind: "system",
			contentKinds: ["text"],
		});
	});

	test("projects user and assistant Markdown without synthetic role headers", () => {
		const secret = "REMOTE_MARKDOWN_SECRET_9384";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const messages = [
			{
				role: "user",
				content: `## User-authored heading\n\nUse ${secret} and keep this Markdown.`,
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "# Assistant-authored heading\n\nKeep this reply." }],
				timestamp: 2,
			},
		] as unknown as AgentMessage[];
		const projection = projectRemoteMessages({ sessionId: "s1", messages, obfuscator });
		expect(projection.blocks.map(block => block.text)).toEqual([
			`## User-authored heading\n\nUse ${obfuscator.obfuscate(secret)} and keep this Markdown.`,
			"# Assistant-authored heading\n\nKeep this reply.",
		]);
		expect(projection.blocks.map(block => block.text).join("\n")).not.toContain(secret);
	});

	test("projects remote usernames on each input and suppresses legacy sender cards without pairing", () => {
		const messages = [
			{
				role: "user",
				content: "first",
				remoteSender: "alice",
				timestamp: 1,
			},
			{
				role: "custom",
				customType: "local-excluded",
				content: "This excluded row must stay hidden.",
				display: true,
				excludeFromContext: true,
				timestamp: 2,
			},
			{
				role: "custom",
				customType: "remote:sender",
				content: "Remote steer requested by old-user (device phone-secret)",
				display: true,
				details: { name: "old-user", deviceId: "phone-secret", action: "steer" },
				attribution: "user",
				excludeFromContext: true,
				timestamp: 3,
			},
			{
				role: "user",
				content: "second",
				remoteSender: "bob",
				timestamp: 4,
			},
		] as unknown as AgentMessage[];

		const projection = projectRemoteMessages({ sessionId: "s1", messages });

		expect(projection.blocks.map(({ kind, text, sender }) => ({ kind, text, sender }))).toEqual([
			{ kind: "user", text: "first", sender: "alice" },
			{ kind: "user", text: "second", sender: "bob" },
		]);
		expect(JSON.stringify(projection.blocks)).not.toContain("phone-secret");
		expect(JSON.stringify(projection.blocks)).not.toContain("excluded row");
	});

	test("keeps mixed assistant prose and matched tool results in their original block order", () => {
		const secret = "REMOTE_MIXED_SECRET_8492";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const imageData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x08]).toString("base64");
		const assistant = {
			role: "assistant",
			content: [
				{ type: "text", text: `Before the lookup, keep ${secret} redacted.` },
				{ type: "thinking", thinking: `private reasoning ${secret}` },
				{ type: "toolCall", id: "read-mixed-1", name: "read", arguments: { path: "sample.ts" } },
				{ type: "text", text: "After the lookup, continue here." },
			],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const result = {
			role: "toolResult",
			toolCallId: "read-mixed-1",
			toolName: "read",
			content: [
				{ type: "text", text: `Unique read output with ${secret}.` },
				{ type: "image", mimeType: "image/png", data: imageData },
			],
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage;
		const options = {
			sessionId: "s1",
			messages: [assistant, result],
			messageIds: new Map([
				[assistant, "assistant-entry"],
				[result, "tool-result-entry"],
			]),
			messageEntryIds: new Map([
				[assistant, "assistant-entry"],
				[result, "tool-result-entry"],
			]),
			rewindPointForEntry: (entryId: string | undefined, blockId: string) => ({
				pointId: `${entryId}:${blockId}`,
				navigable: true,
			}),
			obfuscator,
		};
		const projection = projectRemoteMessages(options);
		const [before, tool, after] = projection.blocks;
		const projectedText = projection.blocks.map(block => block.text).join("\n");
		expect(projection.blocks.map(block => block.kind)).toEqual(["assistant", "tool", "assistant"]);
		expect(projection.blocks.map(block => block.blockId)).toEqual([
			"assistant-entry",
			"assistant-entry:tool:read-mixed-1",
			"assistant-entry:text:3",
		]);
		expect(before?.text).toContain("Before the lookup");
		expect(tool).toMatchObject({ kind: "tool", title: "read", state: "done" });
		expect(tool?.text).toContain("Unique read output");
		expect(after?.text).toBe("After the lookup, continue here.");
		expect(after?.text).not.toContain("Unique read output");
		expect(projectedText).not.toContain(secret);
		expect(projectedText).not.toContain("private reasoning");
		expect(projection.blocks.filter(block => block.kind === "tool")).toHaveLength(1);
		expect(projectedText.match(/Unique read output/g)?.length).toBe(1);
		expect(tool?.attachments).toEqual([
			{
				attachmentId: "s1:assistant-entry:tool:read-mixed-1:0",
				mime: "image/png",
				size: Buffer.from(imageData, "base64").byteLength,
			},
		]);
		expect(projection.attachments.get("s1:assistant-entry:tool:read-mixed-1:0")?.data).toBe(imageData);
		expect(projection.rewindPoints.map(point => [point.blockId, point.targetKind])).toEqual([
			["assistant-entry", "assistant"],
			["assistant-entry:tool:read-mixed-1", "assistant"],
			["assistant-entry:tool:read-mixed-1", "tool"],
			["assistant-entry:text:3", "assistant"],
		]);
		expect(new Set(projection.rewindPoints.map(point => point.pointId)).size).toBe(4);

		const lastPage = projectRemoteMessages({ ...options, limit: 2 });
		const firstPage = projectRemoteMessages({ ...options, before: 2, limit: 2 });
		expect(lastPage.blocks.map(block => block.blockId)).toEqual([
			"assistant-entry:tool:read-mixed-1",
			"assistant-entry:text:3",
		]);
		expect(lastPage.before).toBe("s1:1");
		expect(firstPage.blocks.map(block => block.blockId)).toEqual([
			"assistant-entry",
			"assistant-entry:tool:read-mixed-1",
		]);
		expect(firstPage.attachments.size).toBe(1);
	});

	test("projects concise redacted tool summaries without exposing arbitrary or child output", () => {
		const secret = "REMOTE_TOOL_SUMMARY_SECRET_9451";
		const childOutput = "REMOTE_CHILD_RESULT_7543";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const calls = [
			{
				type: "toolCall",
				id: "read-summary",
				name: "read",
				arguments: { path: "src/session.ts", offset: 5, limit: 3 },
			},
			{
				type: "toolCall",
				id: "write-summary",
				name: "write",
				arguments: { path: "src/report.md", i: `Save ${secret} report`, content: secret },
			},
			{
				type: "toolCall",
				id: "write-agent-summary",
				name: "write",
				arguments: { path: "agent://reviewer", content: secret },
			},
			{
				type: "toolCall",
				id: "bash-summary",
				name: "bash",
				arguments: { i: "检查项目", command: `bun run check --token=${secret}` },
			},
			{
				type: "toolCall",
				id: "task-summary",
				name: "task",
				arguments: { agent: "reviewer", task: `Inspect ${secret} without repeating it` },
			},
			{
				type: "toolCall",
				id: "todo-summary",
				name: "todo",
				arguments: { op: "append", items: [`Keep ${secret} private`] },
			},
			{
				type: "toolCall",
				id: "wait-summary",
				name: "wait",
				arguments: {},
			},
			{
				type: "toolCall",
				id: "unsafe-path-summary",
				name: "read",
				arguments: { path: "../../etc/shadow" },
			},
			{
				type: "toolCall",
				id: "unsafe-agent-summary",
				name: "write",
				arguments: { path: `agent://reviewer?token=${secret}`, content: secret },
			},
		];
		const assistant = {
			role: "assistant",
			content: calls,
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const result = (toolCallId: string, toolName: string, details?: unknown, isError = false): AgentMessage =>
			({
				role: "toolResult",
				toolCallId,
				toolName,
				content: [{ type: "text", text: childOutput }],
				details,
				isError,
				timestamp: 2,
			}) as unknown as AgentMessage;
		const messages = [
			assistant,
			result("read-summary", "read"),
			result("write-summary", "write"),
			result("write-agent-summary", "write"),
			result("bash-summary", "bash", { exitCode: 2 }, true),
			result("task-summary", "task", {
				results: [{ agent: "reviewer", status: "failed", output: childOutput }],
			}),
			result("todo-summary", "todo", {
				op: "append",
				phases: [{ name: "Plan", tasks: [{ content: secret, status: "pending" }] }],
			}),
			result("wait-summary", "wait", {
				op: "wait",
				jobs: [{ id: "private-job-id", type: "task", status: "failed", label: secret, resultText: childOutput }],
			}),
		] as AgentMessage[];
		const projection = projectRemoteMessages({
			sessionId: "s1",
			messages,
			obfuscator,
			taskResultMode: "receipt",
			runningToolCallIds: new Set(["unsafe-path-summary", "unsafe-agent-summary"]),
		});
		const tools = projection.blocks.filter(block => block.kind === "tool");
		const summaries = tools.map(block => block.summary ?? "");
		expect(tools.map(block => block.title)).toEqual([
			"read",
			"write",
			"write",
			"bash",
			"task",
			"todo",
			"wait",
			"read",
			"write",
		]);
		expect(tools.map(block => block.intent)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
		]);
		expect(summaries[0]).toBe("src/session.ts:5-7");
		expect(summaries[1]).toBe("src/report.md");
		expect(summaries[1]).not.toContain(secret);
		expect(summaries[2]).toBe("agent://reviewer");
		expect(summaries[3]).toBe("退出码 2");
		expect(summaries[3]).not.toContain("bun run check");
		expect(summaries[3]).not.toContain(secret);
		expect(summaries[4]).toBe("委派给 reviewer（1 项任务）");
		expect(summaries[4]).not.toContain(childOutput);
		expect(summaries[5]).toBe("添加待办（1 项）");
		expect(summaries[6]).toBe("等待结果：1 项失败");
		expect(summaries[6]).not.toContain(childOutput);
		expect(summaries[7]).toBe("");
		expect(summaries[8]).toBe("");
		expect(summaries.join("\n")).not.toContain(secret);
		expect(summaries.join("\n")).not.toContain(childOutput);
		expect(summaries.join("\n")).not.toContain("private-job-id");
	});

	test("omits Windows drive and UNC paths from compact tool summaries", () => {
		const paths = [
			"C:/SyntheticPrivate/relative-looking.txt",
			String.raw`C:\SyntheticPrivate\windows.txt`,
			String.raw`\\server\share\private.txt`,
			"//server/share/private.txt",
		];
		const calls = paths.map((path, index) => ({
			type: "toolCall",
			id: `unsafe-windows-path-${index}`,
			name: "read",
			arguments: { path },
		}));
		const assistant = {
			role: "assistant",
			content: calls,
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const projection = projectRemoteMessages({
			sessionId: "s1",
			messages: [assistant],
			runningToolCallIds: new Set(calls.map(call => call.id)),
		});
		expect(projection.blocks.map(block => block.summary)).toEqual([undefined, undefined, undefined, undefined]);
	});

	test("preserves streaming IDs as mixed assistant content grows and tool state changes", () => {
		const call = {
			type: "toolCall",
			id: "read-stream-1",
			name: "read",
			arguments: { path: "sample.ts" },
		};
		const project = (assistant: AgentMessage, result?: AgentMessage, running = false, streaming = true) => {
			const messageIds = new Map<AgentMessage, string>([[assistant, "stream-entry"]]);
			const messageEntryIds = new Map<AgentMessage, string>([[assistant, "stream-entry"]]);
			if (result) {
				messageIds.set(result, "stream-result");
				messageEntryIds.set(result, "stream-result");
			}
			return projectRemoteMessages({
				sessionId: "s1",
				messages: result ? [assistant, result] : [assistant],
				messageIds,
				messageEntryIds,
				rewindPointForEntry: (entryId, blockId) => ({
					pointId: `${entryId}:${blockId}`,
					navigable: true,
				}),
				streaming,
				runningToolCallIds: running ? new Set([call.id]) : new Set(),
			});
		};
		const first = {
			role: "assistant",
			content: [{ type: "text", text: "Before." }],
			timestamp: 1,
		} as unknown as AgentMessage;
		const initial = project(first);
		const mixed = {
			role: "assistant",
			content: [{ type: "text", text: "Before." }, call, { type: "text", text: "After." }],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const running = project(mixed, undefined, true);
		const result = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			content: [{ type: "text", text: "Read complete." }],
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage;
		const completed = project(mixed, result, false, false);
		const failedResult = { ...result, isError: true } as AgentMessage;
		const failed = project(mixed, failedResult, false, false);

		expect(initial.blocks[0]?.blockId).toBe("stream-entry");
		expect(running.blocks.map(block => block.blockId)).toEqual([
			"stream-entry",
			"stream-entry:tool:read-stream-1",
			"stream-entry:text:2",
		]);
		expect(running.blocks[1]).toMatchObject({ title: "read", summary: "sample.ts", state: "running" });
		expect(completed.blocks.map(block => block.blockId)).toEqual(running.blocks.map(block => block.blockId));
		expect(completed.blocks[1]).toMatchObject({ summary: "sample.ts", state: "done" });
		expect(failed.blocks.map(block => block.blockId)).toEqual(running.blocks.map(block => block.blockId));
		expect(failed.blocks[1]).toMatchObject({ summary: "sample.ts", state: "error" });
	});

	test("keeps assistant images between prose and tool cards on their own block", () => {
		const imageData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x09]).toString("base64");
		const assistant = {
			role: "assistant",
			content: [
				{ type: "text", text: "Before the image." },
				{ type: "image", mimeType: "image/png", data: imageData },
				{ type: "toolCall", id: "read-after-image", name: "read", arguments: { path: "sample.ts" } },
				{ type: "text", text: "After the tool." },
			],
			timestamp: 1,
		} as unknown as AgentMessage;
		const projection = projectRemoteMessages({ sessionId: "s1", messages: [assistant] });
		expect(projection.blocks.map(block => block.text)).toEqual([
			"Before the image.",
			"",
			"→ read(sample.ts) ⇒ pending",
			"After the tool.",
		]);
		expect(projection.blocks[1]?.attachments).toEqual([
			{
				attachmentId: "s1:m:0:image:1:0",
				mime: "image/png",
				size: Buffer.from(imageData, "base64").byteLength,
			},
		]);
		expect(projection.blocks[2]?.attachments).toBeUndefined();
		expect(projection.attachments.get("s1:m:0:image:1:0")?.data).toBe(imageData);
	});

	test("keeps pure-image attachment data without adding synthetic prose", () => {
		const imageBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x03, 0x04]);
		const imageData = Buffer.from(imageBytes).toString("base64");
		const messages = [
			{
				role: "user",
				content: [{ type: "image", mimeType: "image/png", data: imageData }],
				timestamp: 1,
			},
		] as unknown as AgentMessage[];
		const projection = projectRemoteMessages({ sessionId: "s1", messages });
		expect(projection.blocks).toHaveLength(1);
		expect(projection.blocks[0]?.text).toBe("");
		expect(projection.blocks[0]?.attachments).toEqual([
			{ attachmentId: "s1:m:0:0", mime: "image/png", size: imageBytes.byteLength },
		]);
		expect(projection.attachments.get("s1:m:0:0")?.data).toBe(imageData);
	});

	test("omits hidden developer/custom/thinking content and redacts visible secrets", () => {
		const secret = "SUPER_SECRET_REMOTE_TOKEN_12345";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const messages = [
			{
				role: "user",
				content: [{ type: "text", text: `Use ${secret} only here.` }],
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: `private reasoning ${secret}` },
					{ type: "text", text: "Visible response." },
				],
				timestamp: 2,
			},
			{
				role: "custom",
				customType: "internal",
				content: `hidden custom ${secret}`,
				display: false,
				timestamp: 3,
			},
			{ role: "developer", content: "Hidden developer prompt.", timestamp: 4 },
		] as unknown as AgentMessage[];
		const projection = projectRemoteMessages({ sessionId: "s1", messages, obfuscator });
		const text = projection.blocks.map(block => block.text).join("\n");
		expect(text).toContain("Use");
		expect(text).toContain("Visible response.");
		expect(text).not.toContain(secret);
		expect(text).not.toContain("private reasoning");
		expect(text).not.toContain("hidden custom");
		expect(text).not.toContain("Hidden developer prompt.");
		const messageIds = new Map<AgentMessage, string>();
		messages.forEach((message, index) => messageIds.set(message, `entry-${index}`));
		const privateLookup = projectRemoteMessages({
			sessionId: "s1",
			messages,
			messageIds,
			obfuscator,
			targetBlockId: "entry-3",
		});
		expect(privateLookup.blocks).toEqual([]);
		const visibleLookup = projectRemoteMessages({
			sessionId: "s1",
			messages,
			messageIds,
			obfuscator,
			targetBlockId: "entry-0",
		});
		expect(visibleLookup.blocks[0]?.blockId).toBe("entry-0");
		expect(visibleLookup.blocks[0]?.text).not.toContain(secret);
	});

	test("keeps screenshot attachments from a tool result on its merged tool block", () => {
		const imageBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
		const imageData = Buffer.from(imageBytes).toString("base64");
		const messages = [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "browser-shot", name: "browser", arguments: { action: "screenshot" } }],
				timestamp: 1,
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: "browser-shot",
				toolName: "browser",
				content: [{ type: "image", mimeType: "image/png", data: imageData }],
				isError: false,
				timestamp: 2,
			},
		] as unknown as AgentMessage[];
		const projection = projectRemoteMessages({ sessionId: "s1", messages });
		expect(projection.blocks).toHaveLength(1);
		expect(projection.blocks[0]?.kind).toBe("tool");
		expect(projection.blocks[0]?.attachments).toEqual([
			{ attachmentId: "s1:m:0:0", mime: "image/png", size: imageBytes.byteLength },
		]);
		expect(projection.attachments.get("s1:m:0:0")?.data).toBe(imageData);
	});

	test("serves repeated image reads across live streaming projections", async () => {
		const sizes = [121, 94, 118, 91, 72].map(size => size * 1024);
		const images = sizes.map((size, index) => {
			const bytes = Buffer.alloc(size, (index + 1) * 19);
			bytes.set([0xff, 0xd8, 0xff], 0);
			return bytes;
		});
		const messages: AgentMessage[] = [];
		const session = {
			sessionManager: {
				getSessionId: () => "image-session",
				getCwd: () => "/tmp/project",
				getHeader: () => ({ title: "Image session" }),
				getBranch: () => [],
				branchNavigationRevision: 7,
				getEntry: () => undefined,
				getUsageStatistics: () => ({
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
				}),
			},
			get messages() {
				return messages;
			},
			isStreaming: true,
			isRunActive: true,
			isCompacting: false,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
			subscribe: () => () => {},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const frames: RemoteDesktopFrame[] = [];
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "owner-desktop",
			instanceId: "image-instance",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		request(controller, owner, {
			type: "subscribe",
			id: "image-subscribe",
			sessionId: "image-session",
		});
		await flush();

		for (let index = 0; index < images.length; index++) {
			messages.push({
				role: "user",
				content: [
					{
						type: "image",
						mimeType: "image/jpeg",
						data: images[index]!.toString("base64"),
					},
				],
				timestamp: index + 1,
			} as unknown as AgentMessage);
			const snapshot = host.getSnapshot();
			expect(snapshot.branchRevision).toBe(7);
			let attachmentRead = 0;
			for (const block of snapshot.blocks) {
				for (const attachment of block.attachments ?? []) {
					const expected = images[Number(block.blockId.slice(2))]!;
					expect(attachment.size).toBe(expected.byteLength);
					const requestId = `image-read-${index}-${attachmentRead++}`;
					request(controller, owner, {
						type: "attachment",
						id: requestId,
						sessionId: "image-session",
						attachmentId: attachment.attachmentId,
						offset: 0,
					});
					await flush();
					const chunk = response(frames, owner.connectionId, "attachment_chunk");
					expect(chunk).toMatchObject({
						type: "attachment_chunk",
						id: requestId,
						attachmentId: attachment.attachmentId,
						size: expected.byteLength,
						offset: 0,
					});
					expect(chunk?.type).toBe("attachment_chunk");
					if (chunk?.type === "attachment_chunk") {
						expect(Buffer.from(chunk.data, "base64")).toEqual(expected);
					}
				}
			}
		}
		controller.dispose();
	});
});
