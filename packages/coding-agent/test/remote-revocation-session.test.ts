import { afterEach, describe, expect, it } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type } from "@oh-my-pi/omptype";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { RemoteDesktopController } from "../src/remote/desktop-controller";
import { createRemoteDesktopHost } from "../src/remote/session-host";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { AgentSession } from "../src/session/agent-session";
import type { RemoteActor, RemoteDesktopFrame } from "../src/remote/protocol";

const collaborator: RemoteActor = {
	connectionId: "collaborator-connection",
	identityId: "collaborator-identity",
	deviceId: "collaborator-device",
	name: "Collaborator",
};

const desktopOwner: RemoteActor = {
	connectionId: "desktop-owner-connection",
	identityId: "desktop-owner",
	deviceId: "desktop-device",
	name: "Desktop owner",
};

function textInModelCalls(mock: MockModel): string {
	return JSON.stringify(mock.calls.map(call => call.context.messages));
}

function acknowledgeRegistration(controller: RemoteDesktopController, frames: RemoteDesktopFrame[]): void {
	const registration = frames.findLast(frame => frame.type === "register");
	if (registration?.type === "register") controller.receive({ v: 1, type: "ok", id: registration.id });
}

describe("remote queued authorization with a real AgentSession", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	it("acknowledges a send through the real host and controller", async () => {
		tempDir = TempDir.createSync("omp-remote-action-ack-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			handler: { content: ["Synthetic desktop received the message."] },
		});
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: mock, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: new Map(),
		});
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const ack = Promise.withResolvers<boolean>();
		const frames: RemoteDesktopFrame[] = [];
		const controller = new RemoteDesktopController({
			host,
			identityId: desktopOwner.identityId,
			deviceId: desktopOwner.deviceId,
			instanceId: "instance-real-action-ack",
			send: frame => {
				frames.push(frame);
				if (
					frame.type === "deliver" &&
					frame.to === desktopOwner.connectionId &&
					frame.payload.type === "ack" &&
					frame.payload.id === "send-through-host"
				) {
					ack.resolve(frame.payload.accepted);
				}
			},
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		try {
			controller.receive({
				v: 1,
				type: "request",
				from: desktopOwner,
				payload: { type: "subscribe", id: "subscribe-real-action-ack", sessionId: host.getSessionId() },
			});
			controller.receive({
				v: 1,
				type: "request",
				from: desktopOwner,
				payload: {
					type: "action",
					id: "send-through-host",
					sessionId: host.getSessionId(),
					action: { kind: "send", text: "A real remote desktop send." },
				},
			});

			expect(await ack.promise).toBe(true);
			expect(textInModelCalls(mock)).toContain("A real remote desktop send.");
			expect(host.getSnapshot().blocks.at(-1)?.text).toContain("Synthetic desktop received the message.");
		} finally {
			controller.dispose();
		}
	});

	it("withdraws a collaborator follow-up when its grant is revoked before dispatch", async () => {
		tempDir = TempDir.createSync("omp-remote-revoke-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		const slowStarted = Promise.withResolvers<void>();
		const releaseSlowTool = Promise.withResolvers<void>();
		const slowTool: AgentTool = {
			name: "slow",
			label: "Slow",
			description: "A blocked tool for remote queue revocation testing.",
			parameters: type({}),
			execute: async () => {
				slowStarted.resolve();
				await releaseSlowTool.promise;
				return { content: [{ type: "text", text: "released" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses: [{ content: [{ type: "toolCall", id: "slow-1", name: "slow", arguments: {} }] }],
			handler: { content: ["Done"] },
		});
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: mock, systemPrompt: ["Test"], tools: [slowTool], messages: [] },
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: new Map([["slow", slowTool]]),
		});

		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const frames: RemoteDesktopFrame[] = [];
		const controller = new RemoteDesktopController({
			host,
			identityId: "owner-identity",
			deviceId: "owner-desktop",
			instanceId: "instance-1",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		controller.receive({
			v: 1,
			type: "request",
			from: collaborator,
			payload: { type: "subscribe", id: "subscribe-1", sessionId: host.getSessionId() },
		});
		const run = session.prompt("start");
		try {
			await slowStarted.promise;
			controller.receive({
				v: 1,
				type: "request",
				from: collaborator,
				payload: {
					type: "control_request",
					id: "approval-1",
					sessionId: host.getSessionId(),
					action: "queue input",
				},
			});
			await new Promise(resolve => setTimeout(resolve, 0));
			expect(controller.decideControlRequest("approval-1", "allow_session")).toBe(true);
			controller.receive({
				v: 1,
				type: "request",
				from: collaborator,
				payload: {
					type: "action",
					id: "queued-input-1",
					sessionId: host.getSessionId(),
					action: { kind: "queue", text: "REMOTE_FUTURE_INPUT_SHOULD_BE_WITHDRAWN" },
				},
			});
			await new Promise(resolve => setTimeout(resolve, 0));
			expect(
				frames.some(
					frame =>
						frame.type === "deliver" &&
						frame.to === collaborator.connectionId &&
						frame.payload.type === "ack" &&
						frame.payload.id === "queued-input-1" &&
						frame.payload.accepted,
				),
			).toBe(true);
			expect(
				session.agent.peekFollowUpQueue().some(message => JSON.stringify(message).includes("REMOTE_FUTURE_INPUT")),
			).toBe(true);

			const rights = frames.find(
				frame =>
					frame.type === "deliver" && frame.to === collaborator.connectionId && frame.payload.type === "rights",
			);
			const grantId =
				rights?.type === "deliver" && rights.payload.type === "rights" && rights.payload.rights.mode === "control"
					? rights.payload.rights.grant?.grantId
					: undefined;
			expect(grantId).toBeString();
			expect(controller.revokeGrant(grantId!)).toBe(true);
			expect(
				session.agent.peekFollowUpQueue().some(message => JSON.stringify(message).includes("REMOTE_FUTURE_INPUT")),
			).toBe(false);

			releaseSlowTool.resolve();
			await run;
			expect(textInModelCalls(mock)).not.toContain("REMOTE_FUTURE_INPUT_SHOULD_BE_WITHDRAWN");
		} finally {
			releaseSlowTool.resolve();
			controller.dispose();
			await run.catch(() => {});
		}
	});

	it("drops dequeued remote text and images before dispatch and from the next provider context", async () => {
		tempDir = TempDir.createSync("omp-remote-boundary-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		const slowStarted = Promise.withResolvers<void>();
		const releaseSlowTool = Promise.withResolvers<void>();
		const boundaryStarted = Promise.withResolvers<void>();
		const releaseBoundary = Promise.withResolvers<void>();
		const imageBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0xab, 0xcd]);
		const imageData = Buffer.from(imageBytes).toString("base64");
		const privateText = "REMOTE_FINAL_BOUNDARY_TEXT";
		const slowTool: AgentTool = {
			name: "slow",
			label: "Slow",
			description: "A blocked tool for remote queue revocation testing.",
			parameters: type({}),
			execute: async () => {
				slowStarted.resolve();
				await releaseSlowTool.promise;
				return { content: [{ type: "text", text: "released" }] };
			},
		};
		let modelCallCount = 0;
		const laterPreparedContexts: string[] = [];
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses: [{ content: [{ type: "toolCall", id: "slow-1", name: "slow", arguments: {} }] }],
			handler: { content: ["Done"] },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [slowTool], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		agent.addBeforeModelCall(async context => {
			modelCallCount++;
			if (modelCallCount === 3) {
				const prepared = JSON.stringify(context.messages);
				expect(prepared).toContain(privateText);
				expect(prepared).toContain(imageData);
				boundaryStarted.resolve();
				await releaseBoundary.promise;
			} else if (modelCallCount > 3) {
				laterPreparedContexts.push(JSON.stringify(context.messages));
			}
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: new Map([["slow", slowTool]]),
		});

		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const frames: RemoteDesktopFrame[] = [];
		const controller = new RemoteDesktopController({
			host,
			identityId: "owner-identity",
			deviceId: "owner-desktop",
			instanceId: "instance-1",
			send: frame => frames.push(frame),
		});
		controller.start();
		acknowledgeRegistration(controller, frames);
		controller.receive({
			v: 1,
			type: "request",
			from: collaborator,
			payload: { type: "subscribe", id: "subscribe-2", sessionId: host.getSessionId() },
		});
		const run = session.prompt("start");
		try {
			await slowStarted.promise;
			controller.receive({
				v: 1,
				type: "request",
				from: collaborator,
				payload: {
					type: "control_request",
					id: "approval-2",
					sessionId: host.getSessionId(),
					action: "queue input",
				},
			});
			await new Promise(resolve => setTimeout(resolve, 0));
			expect(controller.decideControlRequest("approval-2", "allow_session")).toBe(true);
			controller.receive({
				v: 1,
				type: "request",
				from: collaborator,
				payload: {
					type: "image_begin",
					id: "image-begin-2",
					sessionId: host.getSessionId(),
					mime: "image/png",
					size: imageBytes.byteLength,
				},
			});
			const upload = frames.find(
				frame =>
					frame.type === "deliver" &&
					frame.to === collaborator.connectionId &&
					frame.payload.type === "image_upload",
			);
			const transferId =
				upload?.type === "deliver" && upload.payload.type === "image_upload"
					? upload.payload.transferId
					: undefined;
			expect(transferId).toBeString();
			controller.receive({
				v: 1,
				type: "request",
				from: collaborator,
				payload: {
					type: "image_chunk",
					id: "image-chunk-2",
					sessionId: host.getSessionId(),
					transferId: transferId!,
					offset: 0,
					data: imageData,
				},
			});
			controller.receive({
				v: 1,
				type: "request",
				from: collaborator,
				payload: {
					type: "action",
					id: "queued-input-2",
					sessionId: host.getSessionId(),
					action: { kind: "queue", text: privateText, images: [{ transferId: transferId! }] },
				},
			});
			await new Promise(resolve => setTimeout(resolve, 0));
			releaseSlowTool.resolve();
			await boundaryStarted.promise;

			const rights = frames.find(
				frame =>
					frame.type === "deliver" &&
					frame.to === collaborator.connectionId &&
					frame.payload.type === "rights" &&
					frame.payload.rights.mode === "control",
			);
			const grantId =
				rights?.type === "deliver" && rights.payload.type === "rights" && rights.payload.rights.mode === "control"
					? rights.payload.rights.grant?.grantId
					: undefined;
			expect(grantId).toBeString();
			expect(controller.revokeGrant(grantId!)).toBe(true);
			releaseBoundary.resolve();
			await run;

			expect(textInModelCalls(mock)).not.toContain(privateText);
			expect(textInModelCalls(mock)).not.toContain(imageData);
			expect(
				laterPreparedContexts.every(context => !context.includes(privateText) && !context.includes(imageData)),
			).toBe(true);
			expect(session.agent.state.messages.some(message => JSON.stringify(message).includes(privateText))).toBe(
				false,
			);
		} finally {
			releaseSlowTool.resolve();
			releaseBoundary.resolve();
			controller.dispose();
			await run.catch(() => {});
		}
	});
});
