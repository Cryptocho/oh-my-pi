import { describe, expect, test } from "bun:test";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { AgentSession } from "../src/session/agent-session";
import { createRemoteDesktopHost } from "../src/remote/session-host";
import { RemoteDesktopController } from "../src/remote/desktop-controller";
import type { RemoteAction, RemoteActor, RemoteDesktopFrame, RemoteSessionResponse } from "../src/remote/protocol";
import { useSessionHarness } from "./helpers/agent-session-9";

const owner: RemoteActor = {
	connectionId: "phone-connection",
	identityId: "owner-identity",
	deviceId: "phone-device",
	name: "Owner",
};

const testModel = buildModel({
	id: "remote-action-admission-test",
	name: "Remote action admission test",
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4096,
	maxTokens: 1024,
} as ModelSpec<Api>) as Model<Api>;

type ActionAck = Extract<RemoteSessionResponse, { type: "ack" }>;

function remoteFixture(session: AgentSession) {
	const frames: RemoteDesktopFrame[] = [];
	const ackWaiters = new Map<string, (ack: ActionAck) => void>();
	const host = createRemoteDesktopHost(session, {
		getAsk: () => undefined,
		answerAsk: () => false,
		getAgents: () => [],
		getTodos: () => [],
	});
	const controller = new RemoteDesktopController({
		host,
		identityId: owner.identityId,
		deviceId: "desktop-device",
		instanceId: "instance-1",
		send: frame => {
			frames.push(frame);
			if (frame.type !== "deliver" || frame.to !== owner.connectionId || frame.payload.type !== "ack") return;
			ackWaiters.get(frame.payload.id)?.(frame.payload);
		},
	});
	controller.start();
	const registration = frames.findLast(frame => frame.type === "register");
	if (registration?.type === "register") controller.receive({ v: 1, type: "ok", id: registration.id });

	const sessionId = session.sessionManager.getSessionId();
	controller.receive({
		v: 1,
		type: "request",
		from: owner,
		payload: { type: "subscribe", id: "subscribe", sessionId },
	});

	return {
		controller,
		frames,
		sessionId,
		sendAction(id: string, action: RemoteAction) {
			controller.receive({
				v: 1,
				type: "request",
				from: owner,
				payload: { type: "action", id, sessionId, action },
			});
		},
		waitForAck(id: string): Promise<ActionAck> {
			const existing = frames.findLast(
				frame =>
					frame.type === "deliver" &&
					frame.to === owner.connectionId &&
					frame.payload.type === "ack" &&
					frame.payload.id === id,
			);
			if (existing?.type === "deliver" && existing.payload.type === "ack") return Promise.resolve(existing.payload);
			const ack = Promise.withResolvers<ActionAck>();
			ackWaiters.set(id, ack.resolve);
			return withTimeout(ack.promise, 2_000, `No receipt for ${id}`).finally(() => ackWaiters.delete(id));
		},
	};
}

function userTexts(session: AgentSession): string[] {
	return session.messages.flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return [message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("")];
	});
}

describe("remote prompt acceptance receipts", () => {
	const harness = useSessionHarness();

	test("acks an idle remote message after the model turn starts, before it finishes", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let finished = false;
		const { session, mock } = harness.create({
			model: testModel,
			mock: {
				handler: async () => {
					started.resolve();
					await release.promise;
					finished = true;
					return { content: ["done"] };
				},
			},
		});
		const fixture = remoteFixture(session);
		try {
			fixture.sendAction("idle-send", { kind: "send", text: "long remote task" });
			await withTimeout(started.promise, 2_000, "remote turn did not reach the model");
			const ack = await fixture.waitForAck("idle-send");
			expect(ack.accepted).toBe(true);
			expect(finished).toBe(false);
			expect(mock.calls).toHaveLength(1);
		} finally {
			release.resolve();
			await withTimeout(session.waitForIdle(), 2_000, "remote turn did not settle");
			fixture.controller.dispose();
		}
	});

	test("acks steering and queued messages only after real queue insertion", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let firstCall = true;
		const { session } = harness.create({
			model: testModel,
			mock: {
				handler: async () => {
					if (firstCall) {
						firstCall = false;
						started.resolve();
						await release.promise;
					}
					return { content: ["done"] };
				},
			},
		});
		const fixture = remoteFixture(session);
		try {
			const activeTurn = session.prompt("ongoing work");
			await withTimeout(started.promise, 2_000, "initial turn did not reach the model");

			fixture.sendAction("steer-1", { kind: "steer", text: "interrupt with this" });
			expect((await fixture.waitForAck("steer-1")).accepted).toBe(true);
			fixture.sendAction("queue-1", { kind: "queue", text: "do this next" });
			expect((await fixture.waitForAck("queue-1")).accepted).toBe(true);
			expect(firstCall).toBe(false);
			expect(session.isStreaming).toBe(true);

			release.resolve();
			await withTimeout(activeTurn, 2_000, "active turn did not settle");
			await withTimeout(session.waitForIdle(), 2_000, "queued messages did not drain");
			expect(userTexts(session)).toEqual(
				expect.arrayContaining(["ongoing work", "interrupt with this", "do this next"]),
			);
		} finally {
			release.resolve();
			fixture.controller.dispose();
		}
	});

	test("does not send a positive receipt when cost-cap preflight rejects an idle message", async () => {
		let modelCalls = 0;
		const { session } = harness.create({
			model: testModel,
			settings: { "session.maxCost": 1 },
			mock: {
				handler: () => {
					modelCalls++;
					return { content: ["must not run"] };
				},
			},
		});
		session.costGate.record(1);
		const fixture = remoteFixture(session);
		try {
			fixture.sendAction("capped-send", { kind: "send", text: "over budget" });
			const ack = await fixture.waitForAck("capped-send");
			expect(ack.accepted).toBe(false);
			expect(session.costCapRefusal).toBeDefined();
			expect(modelCalls).toBe(0);
			expect(session.messages.some(message => message.role === "user" && message.content === "over budget")).toBe(
				false,
			);
		} finally {
			fixture.controller.dispose();
		}
	});
});
