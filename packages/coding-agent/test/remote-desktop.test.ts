import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { RemoteDesktopController } from "../src/remote/desktop-controller";
import { createRemoteDesktopHost } from "../src/remote/session-host";
import type {
	RemoteActionAuthorization,
	RemoteActor,
	RemoteDesktopFrame,
	RemoteDesktopHost,
	RemoteInstanceStatus,
	RemoteSessionProjection,
	RemoteSessionResponse,
} from "../src/remote/protocol";
import type { AgentSession, AgentSessionEvent } from "../src/session/agent-session";
import { projectRemoteMessages } from "../src/remote/session-projection";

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

function controllerFixture() {
	let sessionId = "session-1";
	const listeners = new Set<() => void>();
	const frames: RemoteDesktopFrame[] = [];
	const actions: Array<{ action: unknown; actor: RemoteActor }> = [];
	const requests: Array<{ requestId: string; actor: RemoteActor }> = [];
	const host: RemoteDesktopHost = {
		getSessionId: () => sessionId,
		getStatus: () => status(sessionId),
		getSnapshot: () => ({ blocks: [{ blockId: "b1", kind: "user", text: "visible" }], agents: [], todos: [] }),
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
	};
	const controller = new RemoteDesktopController({
		host,
		identityId: "owner-identity",
		deviceId: "owner-desktop",
		instanceId: "instance-1",
		send: frame => frames.push(frame),
	});
	controller.start();
	return {
		controller,
		host,
		frames,
		actions,
		requests,
		setSessionId: (id: string) => (sessionId = id),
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

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("remote desktop controller", () => {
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

	test("sends a fresh snapshot with current effort choices when the selected model changes", async () => {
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
		request(controller, guest, { type: "subscribe", id: "model-sub", sessionId: "session-1" });
		currentStatus = { ...currentStatus, model: "openai/reasoning", effort: "high" };
		currentProjection = { ...currentProjection, efforts: ["auto", "high", "max"] };
		for (const listener of listeners) listener();
		await new Promise(resolve => setTimeout(resolve, 60));

		expect(response(frames, guest.connectionId, "snapshot")).toMatchObject({
			status: { model: "openai/reasoning", effort: "high" },
			models: ["openai/fast", "openai/reasoning"],
			efforts: ["auto", "high", "max"],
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
		expect(fixture.actions).toHaveLength(0);

		request(fixture.controller, guest, {
			type: "control_request",
			id: "request-1",
			sessionId: "session-1",
			action: "send",
		});
		expect(fixture.requests).toEqual([{ requestId: "request-1", actor: guest }]);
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
		});
		expect(response(fixture.frames, reconnectedGuest.connectionId, "snapshot")).toMatchObject({
			rights: { mode: "control" },
		});
		request(fixture.controller, reconnectedGuest, {
			type: "action",
			id: "once-only",
			sessionId: "session-1",
			action: { kind: "send", text: "one turn" },
		});
		await flush();
		expect(fixture.actions).toHaveLength(1);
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
});

describe("remote session action adapter", () => {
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

	test("invokes normal session operations and records the actual remote sender", async () => {
		const calls: Array<{ kind: string; value?: unknown }> = [];
		const model = { provider: "openai", id: "gpt-test" };
		let sessionId = "session-1";
		const session = {
			sessionManager: { getSessionId: () => sessionId },
			sendCustomMessage: async (message: unknown) => {
				calls.push({ kind: "attribution", value: message });
				return false;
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
		const ui = {
			getAsk: () => undefined,
			answerAsk: (askId: string, answers: Record<string, string | string[]>) => {
				calls.push({ kind: "ask", value: { askId, answers } });
				return true;
			},
			getAgents: () => [],
			getTodos: () => [],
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
		expect(await host.createSession(guest)).toBe("session-2");

		expect(calls.filter(call => call.kind === "send")).toHaveLength(1);
		expect(calls.find(call => call.kind === "send")?.value).toMatchObject({
			content: "hello",
			options: { attribution: "user" },
		});
		expect(calls.find(call => call.kind === "steer")?.value).toMatchObject({
			text: "change direction",
			images: [{ type: "image", mimeType: "image/png", data: expectedSteerImage }],
			options: { attribution: "user" },
		});
		expect(calls.find(call => call.kind === "queue")?.value).toMatchObject({
			text: "next",
			images: [{ type: "image", mimeType: "image/png", data: expectedQueueImage }],
			options: { attribution: "user" },
		});
		expect(calls.filter(call => call.kind === "attribution")).toHaveLength(8);
		expect(calls[0]?.value).toMatchObject({
			customType: "remote:sender",
			content: `Remote send requested by ${guest.name} (device ${guest.deviceId})`,
			excludeFromContext: true,
		});
		expect(calls.some(call => call.kind === "interrupt")).toBe(true);
		expect(calls.some(call => call.kind === "ask")).toBe(true);
		expect(calls.some(call => call.kind === "model")).toBe(true);
		expect(calls.find(call => call.kind === "effort")?.value).toBe("high");
		expect(calls.some(call => call.kind === "new_session")).toBe(true);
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
			getGoalModeState: () => ({ goal: { objective: `Goal ${secret}`, status: "active" } }),
			sendCustomMessage: async () => false,
		} as unknown as AgentSession;
		const ui = {
			getAsk: () => ask,
			answerAsk: () => {
				answerCalls++;
				return true;
			},
			getAgents: () => [],
			getTodos: () => [{ id: "todo", text: `Todo ${secret}`, status: "pending" }],
		};
		const host = createRemoteDesktopHost(session, ui);
		const serialized = JSON.stringify({ status: host.getStatus(), snapshot: host.getSnapshot() });
		expect(serialized).not.toContain(secret);
		expect(host.getStatus().state).toBe("waiting");
		expect(host.getSnapshot().ask?.unsupported).toBe(true);
		await expect(
			host.applyAction({ kind: "ask", askId: "ask-1", answers: { choice: secret } }, guest),
		).rejects.toThrow("The Ask form is no longer available or its answers are invalid.");
		expect(answerCalls).toBe(0);
	});
});

describe("remote live session projection", () => {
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

		const firstDelta = {
			role: "assistant",
			content: [{ type: "text", text: "first delta" }],
			timestamp: 1,
			stopReason: "stop",
		} as unknown as AgentMessage;
		emit({ type: "message_update", message: firstDelta, assistantMessageEvent: {} as never });
		expect(readBlock()?.text).toContain("first delta");
		const secondDelta = {
			...firstDelta,
			content: [{ type: "text", text: "first delta, second delta" }],
		} as AgentMessage;
		emit({ type: "message_update", message: secondDelta, assistantMessageEvent: {} as never });
		expect(readBlock()?.text).toContain("first delta, second delta");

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
		messages = [];
		(session as unknown as { messages: AgentMessage[] }).messages = messages;
		sessionId = "session-2";
		emit({ type: "agent_end", messages: [] });
		expect(host.getSnapshot().blocks).toEqual([]);
		unsubscribe();
	});
});

describe("remote visible transcript projection", () => {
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
});
