import { describe, expect, test } from "bun:test";
import { RemoteDesktopController } from "../src/remote/desktop-controller";
import type {
	RemoteActor,
	RemoteDesktopFrame,
	RemoteDesktopHost,
	RemoteRequest,
	RemoteSessionResponse,
} from "../src/remote/protocol";

const owner: RemoteActor = {
	connectionId: "phone-connection",
	identityId: "owner-identity",
	deviceId: "phone-device",
	name: "Owner",
};

function fixture(applyAction: RemoteDesktopHost["applyAction"]) {
	const frames: RemoteDesktopFrame[] = [];
	const listeners = new Set<() => void>();
	const host: RemoteDesktopHost = {
		getSessionId: () => "session-1",
		getStatus: () => ({ sessionId: "session-1", project: "example", title: "session", state: "working" }),
		getSnapshot: () => ({ blocks: [], agents: [], todos: [] }),
		subscribe: listener => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		applyAction,
		createSession: async () => "session-2",
	};
	const controller = new RemoteDesktopController({
		host,
		identityId: owner.identityId,
		deviceId: "desktop-device",
		instanceId: "instance-1",
		send: frame => frames.push(frame),
	});
	controller.start();
	const registration = frames.findLast(frame => frame.type === "register");
	if (registration?.type === "register") controller.receive({ v: 1, type: "ok", id: registration.id });
	return { controller, frames };
}

function request(controller: RemoteDesktopController, actor: RemoteActor, payload: RemoteRequest): void {
	controller.receive({ v: 1, type: "request", from: actor, payload });
}

function response(
	frames: RemoteDesktopFrame[],
	connectionId: string,
	type: RemoteSessionResponse["type"],
	id?: string,
): RemoteSessionResponse | undefined {
	const frame = frames.findLast(
		candidate =>
			candidate.type === "deliver" &&
			candidate.to === connectionId &&
			candidate.payload.type === type &&
			(id === undefined || ("id" in candidate.payload && candidate.payload.id === id)),
	);
	return frame?.type === "deliver" ? frame.payload : undefined;
}

async function flush(): Promise<void> {
	for (let index = 0; index < 5; index++) await Promise.resolve();
}

describe("remote action receipts", () => {
	test("acks a message when it is admitted, without waiting for its long-running turn", async () => {
		let acceptMessage: (() => void) | undefined;
		const turn = Promise.withResolvers<void>();
		let turnFinished = false;
		void turn.promise.then(() => (turnFinished = true));
		const { controller, frames } = fixture(async (_action, _actor, _authorization, onAccepted) => {
			acceptMessage = onAccepted;
			await turn.promise;
		});
		try {
			request(controller, owner, {
				type: "subscribe",
				id: "subscribe-1",
				sessionId: "session-1",
			});
			request(controller, owner, {
				type: "action",
				id: "message-1",
				sessionId: "session-1",
				action: { kind: "send", text: "please continue" },
			});
			await flush();
			expect(acceptMessage).toBeTypeOf("function");
			expect(response(frames, owner.connectionId, "ack", "message-1")).toBeUndefined();

			acceptMessage!();
			await flush();
			expect(response(frames, owner.connectionId, "ack", "message-1")).toMatchObject({
				id: "message-1",
				accepted: true,
			});
			expect(turnFinished).toBe(false);

			const reconnectedOwner = { ...owner, connectionId: "phone-reconnected" };
			request(controller, reconnectedOwner, {
				type: "subscribe",
				id: "subscribe-recovery",
				sessionId: "session-1",
				recoverActionIds: ["message-1"],
			});
			await flush();
			expect(response(frames, reconnectedOwner.connectionId, "subscribed", "subscribe-recovery")).toMatchObject({
				recoveringActionIds: ["message-1"],
			});
			expect(response(frames, reconnectedOwner.connectionId, "ack", "message-1")).toMatchObject({
				id: "message-1",
				accepted: true,
			});
		} finally {
			turn.resolve();
			controller.dispose();
		}
	});
});
