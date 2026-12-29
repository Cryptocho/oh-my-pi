import { afterEach, describe, expect, test, vi } from "bun:test";
import { RemoteDesktopController } from "../src/remote/desktop-controller";
import type {
	RemoteActor,
	RemoteDesktopFrame,
	RemoteDesktopHost,
	RemoteInstanceStatus,
	RemoteOperation,
	RemoteSessionProjection,
	RemoteSessionResponse,
} from "../src/remote/protocol";
import type { RemoteReportHandler } from "../src/remote/report-provider";

const owner: RemoteActor = {
	connectionId: "owner-connection",
	identityId: "owner-identity",
	deviceId: "owner-device",
	name: "Owner",
};

const guest: RemoteActor = {
	connectionId: "guest-connection",
	identityId: "guest-identity",
	deviceId: "guest-device",
	name: "Guest",
};

function controllerFixture(withAskId = true, reports?: RemoteReportHandler) {
	let state: RemoteInstanceStatus["state"] = "idle";
	let ask: RemoteSessionProjection["ask"];
	let operationState: RemoteOperation["state"] = "running";
	let historyRevision = 7;
	let snapshotReads = 0;
	const privateReads: string[] = [];
	const listeners = new Set<() => void>();
	const frames: RemoteDesktopFrame[] = [];
	const host: RemoteDesktopHost = {
		getSessionId: () => "session-1",
		getStatus: () => ({ sessionId: "session-1", project: "example", title: "session", state }),
		getBranchRevision: () => historyRevision,
		...(withAskId ? { getAskId: () => ask?.askId } : {}),
		getSnapshot: () => {
			snapshotReads++;
			return {
				blocks: [{ blockId: "b1", kind: "user", text: "shared" }],
				agents: [],
				todos: [],
				branchRevision: historyRevision,
				...(ask ? { ask } : {}),
			};
		},
		getPrivateSnapshot: actor => {
			privateReads.push(actor.connectionId);
			return {
				operations: [
					{
						operationId: `op-${actor.connectionId}`,
						kind: "compact",
						state: operationState,
						message: `${actor.connectionId} operation`,
					},
				],
			};
		},
		subscribe: listener => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		applyAction: async () => {},
		createSession: async () => "session-2",
	};
	const controller = new RemoteDesktopController({
		host,
		identityId: owner.identityId,
		deviceId: "desktop-device",
		instanceId: "instance-1",
		...(reports ? { reports } : {}),
		send: frame => frames.push(frame),
	});
	controller.start();
	const registration = frames.findLast(frame => frame.type === "register");
	if (registration?.type === "register") controller.receive({ v: 1, type: "ok", id: registration.id });

	return {
		controller,
		host,
		frames,
		privateReads,
		get snapshotReads() {
			return snapshotReads;
		},
		resetSnapshotReads: () => {
			snapshotReads = 0;
		},
		setAsk: (value: RemoteSessionProjection["ask"]) => {
			ask = value;
		},
		setState: (value: RemoteInstanceStatus["state"]) => {
			state = value;
		},
		setOperationState: (value: RemoteOperation["state"]) => {
			operationState = value;
		},
		setHistoryRevision: (value: number) => {
			historyRevision = value;
		},
		emit: () => {
			for (const listener of listeners) listener();
		},
	};
}

function subscribe(controller: RemoteDesktopController, actor: RemoteActor): void {
	controller.receive({
		v: 1,
		type: "request",
		from: actor,
		payload: { type: "subscribe", id: `sub-${actor.connectionId}`, sessionId: "session-1" },
	});
}

function response(
	frames: RemoteDesktopFrame[],
	connectionId: string,
	type: RemoteSessionResponse["type"],
): RemoteSessionResponse | undefined {
	const frame = frames.findLast(
		candidate => candidate.type === "deliver" && candidate.to === connectionId && candidate.payload.type === type,
	);
	return frame?.type === "deliver" ? frame.payload : undefined;
}

afterEach(() => vi.useRealTimers());

describe("remote desktop controller projection fanout", () => {
	test("routes dedicated throughput reports to the report handler", async () => {
		const requests: string[] = [];
		const reports: RemoteReportHandler = {
			async handle(request) {
				requests.push(request.report);
				return {
					type: "report",
					id: request.id,
					instanceId: "instance-1",
					report: "throughput",
					data: {
						sampledAt: 1_800_000_000_000,
						windowSeconds: 10,
						inputTokensPerSecond: 12,
						outputTokensPerSecond: 5,
					},
				};
			},
		};
		const fixture = controllerFixture(true, reports);
		fixture.controller.receive({
			v: 1,
			type: "request",
			from: owner,
			payload: {
				type: "report",
				id: "throughput-1",
				computerId: "computer-1",
				instanceId: "instance-1",
				report: "throughput",
			},
		});
		await Promise.resolve();

		expect(requests).toEqual(["throughput"]);
		expect(response(fixture.frames, owner.connectionId, "report")).toMatchObject({
			report: "throughput",
			data: { windowSeconds: 10, inputTokensPerSecond: 12, outputTokensPerSecond: 5 },
		});
		fixture.controller.dispose();
	});

	test("shares one host snapshot across viewers without sharing private operations or rights", () => {
		vi.useFakeTimers();
		const fixture = controllerFixture();
		subscribe(fixture.controller, owner);
		subscribe(fixture.controller, guest);
		fixture.resetSnapshotReads();
		fixture.privateReads.length = 0;

		fixture.setOperationState("complete");
		fixture.setAsk({ askId: "ask-1", questions: [{ id: "q", label: "Continue?", kind: "single" }] });
		fixture.setState("waiting");
		fixture.emit();
		vi.advanceTimersByTime(50);

		expect(fixture.snapshotReads).toBe(1);
		expect(fixture.privateReads).toEqual([owner.connectionId, guest.connectionId]);
		expect(response(fixture.frames, owner.connectionId, "snapshot")).toMatchObject({ rights: { mode: "owner" } });
		expect(response(fixture.frames, guest.connectionId, "snapshot")).toMatchObject({ rights: { mode: "read" } });
		const ownerDelta = response(fixture.frames, owner.connectionId, "delta");
		const guestDelta = response(fixture.frames, guest.connectionId, "delta");
		expect(ownerDelta).toMatchObject({
			ask: { askId: "ask-1" },
			operations: [{ operationId: `op-${owner.connectionId}`, state: "complete" }],
		});
		expect(guestDelta).toMatchObject({
			operations: [{ operationId: `op-${guest.connectionId}`, state: "complete" }],
		});
		expect(JSON.stringify(guestDelta)).not.toContain(`op-${owner.connectionId}`);
		expect(fixture.frames.filter(frame => frame.type === "notify" && frame.kind === "ask")).toHaveLength(1);
		fixture.controller.dispose();
	});

	test("skips full projections without viewers and still notifies a waiting ask", () => {
		vi.useFakeTimers();
		const fixture = controllerFixture();
		fixture.resetSnapshotReads();
		fixture.emit();
		vi.advanceTimersByTime(50);
		expect(fixture.snapshotReads).toBe(0);

		fixture.setState("working");
		fixture.emit();
		vi.advanceTimersByTime(50);
		expect(fixture.snapshotReads).toBe(0);

		fixture.setAsk({ askId: "ask-2", questions: [{ id: "q", label: "Continue?", kind: "single" }] });
		fixture.setState("waiting");
		fixture.emit();
		vi.advanceTimersByTime(50);
		expect(fixture.snapshotReads).toBe(0);
		expect(fixture.frames.filter(frame => frame.type === "notify" && frame.kind === "ask")).toHaveLength(1);
		fixture.controller.dispose();
	});

	test("falls back to a full snapshot for ask detection when the host has no ask accessor", () => {
		vi.useFakeTimers();
		const fixture = controllerFixture(false);
		fixture.resetSnapshotReads();
		fixture.setState("working");
		fixture.emit();
		vi.advanceTimersByTime(50);
		expect(fixture.snapshotReads).toBe(1);

		fixture.setAsk({ askId: "ask-fallback", questions: [{ id: "q", label: "Continue?", kind: "single" }] });
		fixture.setState("waiting");
		fixture.emit();
		vi.advanceTimersByTime(50);
		expect(fixture.snapshotReads).toBe(2);
		expect(fixture.frames.filter(frame => frame.type === "notify" && frame.kind === "ask")).toHaveLength(1);
		fixture.controller.dispose();
	});

	test("validates history revision without taking another full snapshot", async () => {
		const fixture = controllerFixture();
		subscribe(fixture.controller, guest);
		fixture.resetSnapshotReads();
		let historyActor: RemoteActor | undefined;
		fixture.host.getHistory = async (_before, _limit, actor) => {
			historyActor = actor;
			return { blocks: [], branchRevision: 7 };
		};
		fixture.controller.receive({
			v: 1,
			type: "request",
			from: guest,
			payload: { type: "history", id: "history-1", sessionId: "session-1" },
		});
		await Promise.resolve();

		expect(historyActor).toMatchObject({ connectionId: guest.connectionId });
		expect(response(fixture.frames, guest.connectionId, "history")).toMatchObject({
			id: "history-1",
			branchRevision: 7,
		});
		expect(fixture.snapshotReads).toBe(0);

		fixture.setHistoryRevision(8);
		fixture.controller.receive({
			v: 1,
			type: "request",
			from: guest,
			payload: { type: "history", id: "history-stale", sessionId: "session-1" },
		});
		await Promise.resolve();
		expect(response(fixture.frames, guest.connectionId, "error")).toMatchObject({
			id: "history-stale",
			code: "history_stale",
		});
		expect(fixture.snapshotReads).toBe(0);
		fixture.controller.dispose();
	});
});
