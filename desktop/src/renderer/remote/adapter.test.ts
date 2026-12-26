import { describe, expect, it } from "bun:test";
import type { RemoteBridge } from "../../bridge";
import { TranscriptStore } from "../session";
import { RemoteDataAdapter, type RemoteInstanceInfo, type RemoteTuple } from "./adapter";
import type { RemoteBlock } from "../../../../packages/coding-agent/src/remote/protocol";

type FakeCall = { method: string; params: Record<string, unknown> };
type RemoteEvent = { event: string; data: Record<string, unknown> };

const status = (sessionId: string) => ({
	sessionId,
	project: "/work/renderer",
	title: "Remote session",
	state: "working" as const,
	model: "openai-codex/gpt-6-luna",
	effort: "high",
	subagentCount: 1,
	gitStatus: { staged: 0, unstaged: 2, untracked: 0 },
});

const instance = (instanceId: string, sessionId: string): RemoteInstanceInfo => ({
	instanceId,
	computerId: "computer-a",
	computerLabel: "Ada’s workstation",
	ownerId: "identity-a",
	ownerName: "Ada",
	online: true,
	status: status(sessionId),
	key: `remote:computer-a:${instanceId}:${sessionId}`,
	source: "remote" as const,
	sessionId,
});

const snapshot = (sessionId: string) => ({
	type: "snapshot",
	sessionId,
	seq: 1,
	status: status(sessionId),
	rights: { mode: "owner" },
	controlOpen: false,
	controlRequests: [],
	blocks: [{ blockId: `user-${sessionId}`, kind: "user", text: "Summarize the change." }],
	before: "history-cursor-1",
	ask: {
		askId: `ask-${sessionId}`,
		title: "Choose a direction",
		questions: [{ id: "direction", label: "Direction", kind: "single", choices: [{ value: "left", label: "Left" }] }],
	},
	agents: [{ id: "worker-1", title: "Inspect files", status: "running", activity: "Reading source" }],
	todos: [{ id: "todo-1", text: "Inspect files", status: "in_progress" }],
	models: ["openai-codex/gpt-6-luna", "openai/gpt-6"],
	efforts: ["low", "medium", "high"],
});

function fakeBridge(
	instances: RemoteInstanceInfo[],
	makeSnapshot: (sessionId: string) => Record<string, unknown> = snapshot,
) {
	const calls: FakeCall[] = [];
	const handlers = new Set<(event: RemoteEvent) => void>();
	let selected: RemoteTuple | undefined;
	let hostConfigured = false;
	let hostPaired = false;
	let hostEnabled = false;
	const bridge: RemoteBridge = {
		async request(method, params = {}) {
			calls.push({ method, params });
			switch (method) {
				case "settings":
					return {
						address: "wss://127.0.0.1/v1",
						connected: true,
						enabled: true,
						identityId: "identity-viewer",
						deviceId: "device-viewer",
						identityName: "Fixture viewer",
						label: "Fixture desktop",
						credentialStorage: "file",
					};
				case "hostSettings":
					return { configured: hostConfigured, paired: hostPaired, enabled: hostEnabled };
				case "refreshInstances":
					return instances;
				case "refreshDevices":
					return [];
				case "setup":
					return { settings: {}, pairing: { code: "fixture-pair-code", expiresAt: Date.now() + 60_000 } };
				case "hostSetup":
					hostConfigured = true;
					return { hostSettings: {}, pairing: { code: "fixture-pair-code", expiresAt: Date.now() + 60_000 } };
				case "beginPairing":
				case "hostBeginPairing":
					return { code: "fixture-pair-code", expiresAt: Date.now() + 60_000 };
				case "cancelPairing":
				case "hostCancelPairing":
				case "setEnabled":
					return {};
				case "hostSetEnabled":
					hostEnabled = params.enabled === true;
					return {};
				case "hostRefresh":
					hostPaired = true;
					return {};
				case "revokeDevice":
					return {};
				case "selectRemoteSession":
					selected = params as unknown as RemoteTuple;
					return { key: `remote:${selected.computerId}:${selected.instanceId}:${selected.sessionId}`, ...selected };
				case "subscribe":
					if (!selected || !sameTuple(selected, params as unknown as RemoteTuple)) throw new Error("wrong selection");
					emit({ event: "session", data: { ...selected, payload: makeSnapshot(selected.sessionId) } });
					return { accepted: true };
				case "unsubscribe":
					return { accepted: true };
				case "history":
					return {
						type: "history",
						sessionId: params.sessionId,
						blocks: [{ blockId: `older-${params.sessionId}`, kind: "assistant", text: "Earlier response." }],
					};
				case "send":
				case "setSessionOpen":
				case "requestControl":
				case "decideControl":
				case "revokeControl":
					return { id: "request-ack", accepted: true };
				case "report":
					return { range: "24h", summary: {}, series: [], models: [], providers: [], attribution: [], costSeries: [] };
				default:
					throw new Error(`Unexpected method ${method}`);
			}
		},
		onEvent(handler) {
			handlers.add(handler);
			return () => handlers.delete(handler);
		},
	};
	function emit(event: RemoteEvent): void {
		for (const handler of handlers) handler(event);
	}
	return { bridge, calls, emit };
}

function sameTuple(left: RemoteTuple, right: RemoteTuple): boolean {
	return left.computerId === right.computerId && left.instanceId === right.instanceId && left.sessionId === right.sessionId;
}

describe("RemoteDataAdapter", () => {
	it("opens a full-tuple session, projects history and remote updates, and routes control actions", async () => {
		const tuple = { computerId: "computer-a", instanceId: "instance-a", sessionId: "session-a" };
		const remote = fakeBridge([instance(tuple.instanceId, tuple.sessionId)]);
		const transcript = new TranscriptStore();
		const adapter = new RemoteDataAdapter(remote.bridge, transcript);
		const discovery = await adapter.getDiscovery();
		expect(discovery.computers).toEqual([
			{ computerId: "computer-a", label: "Ada’s workstation", ownerId: "identity-a", ownerName: "Ada", online: true },
		]);
		const connection = await adapter.openSession(tuple, transcript);
		const events: string[] = [];
		connection.subscribe(event => events.push(event.type));
		const initial = await connection.loadInitial();
		if (initial.kind !== "remote") throw new Error("expected a remote snapshot");
		const image = { type: "image" as const, data: "AQID", mimeType: "image/png" };
		const sendCountBeforeUnsupportedImage = remote.calls.filter(call => call.method === "send").length;
		const unsupportedImage = await connection.commands
			.prompt("Do not lose this draft", undefined, [image])
			.then(() => false, error => {
				expect(error).toMatchObject({ code: "unsupported_action" });
				return true;
			});
		expect(unsupportedImage).toBe(true);
		expect(remote.calls.filter(call => call.method === "send")).toHaveLength(sendCountBeforeUnsupportedImage);
		expect(initial.agents[0]?.id).toBe("worker-1");
		expect(initial.todos[0]?.status).toBe("in_progress");
		expect(initial.asks[0]).toMatchObject({ askId: "ask-session-a" });
		expect(connection.transcript).toBe(transcript);
		expect(transcript.getMessageIds(connection.descriptor.id)).toEqual(["user-session-a"]);
		expect(transcript.hasOlder(connection.descriptor.id)).toBe(true);
		const beforeUpdate = connection.getSnapshot();
		remote.emit({
			event: "session",
			data: {
				...tuple,
				payload: {
					type: "delta",
					sessionId: tuple.sessionId,
					seq: 2,
					todos: [{ id: "todo-2", text: "Review result", status: "pending" }],
				},
			},
		});
		expect(connection.getSnapshot()).not.toBe(beforeUpdate);
		const updatedSnapshot = connection.getSnapshot();
		if (updatedSnapshot?.kind === "remote") expect(updatedSnapshot.todos[0]?.id).toBe("todo-2");
		await transcript.loadOlder(connection.descriptor.id);
		expect(transcript.getMessageIds(connection.descriptor.id)).toEqual(["older-session-a", "user-session-a"]);
		await connection.commands.prompt("A steering note", "steer");
		await connection.commands.answerAsk("ask-session-a", { direction: "left" });
		await connection.commands.abort();
		await connection.commands.setControlOpen?.(true);
		await connection.commands.requestControl?.();
		remote.emit({
			event: "session",
			data: {
				...tuple,
				payload: {
					type: "control_request",
					sessionId: tuple.sessionId,
					request: { requestId: "request-1", deviceId: "phone-1", name: "Remote phone", action: "send", expiresAt: Date.now() + 60_000 },
				},
			},
		});
		expect(connection.getSnapshot()).toMatchObject({ kind: "remote", controlRequests: [{ requestId: "request-1" }] });
		await connection.commands.decideControlRequest?.("request-1", "allow_session");
		remote.emit({
			event: "session",
			data: {
				...tuple,
				payload: { type: "control_decision", sessionId: tuple.sessionId, requestId: "request-1", decision: "allow_session" },
			},
		});
		await connection.commands.revokeControl?.("grant-1");
		const actionCalls = remote.calls.filter(call => ["send", "setSessionOpen", "requestControl", "decideControl", "revokeControl"].includes(call.method));
		expect(actionCalls.every(call => sameTuple(call.params as unknown as RemoteTuple, tuple))).toBe(true);
		expect(actionCalls.find(call => call.method === "send")?.params.action).toEqual({ kind: "steer", text: "A steering note" });
		expect(events).toContain("remote.todos");
		remote.emit({
			event: "session",
			data: {
				...tuple,
				payload: { type: "rights", sessionId: tuple.sessionId, rights: { mode: "read" } },
			},
		});
		expect(connection.descriptor.connected).toBe(true);
		expect(connection.getSnapshot()).toMatchObject({ kind: "remote", rights: { mode: "read" } });
		const readOnlySend = await connection.commands
			.prompt("Must not send while read-only")
			.then(() => false, error => {
				expect(error).toMatchObject({ code: "read_only" });
				return true;
			});
		expect(readOnlySend).toBe(true);
		remote.emit({ event: "stateChanged", data: { connected: false } });
		expect(connection.descriptor.connected).toBe(false);
		expect(connection.getSnapshot()).toMatchObject({ kind: "remote", rights: { mode: "read" }, controlOpen: false });
		remote.emit({ event: "stateChanged", data: { connected: true } });
		remote.emit({ event: "session", data: { ...tuple, payload: snapshot(tuple.sessionId) } });
		expect(connection.getSnapshot()).toMatchObject({ kind: "remote", rights: { mode: "owner" } });
		adapter.dispose();
	});

	it("rejects stale session commands and ignores delayed payloads from the old tuple", async () => {
		const first = { computerId: "computer-a", instanceId: "instance-a", sessionId: "session-a" };
		const second = { computerId: "computer-a", instanceId: "instance-b", sessionId: "session-b" };
		const remote = fakeBridge([instance(first.instanceId, first.sessionId), instance(second.instanceId, second.sessionId)]);
		const adapter = new RemoteDataAdapter(remote.bridge);
		await adapter.getDiscovery();
		const oldConnection = await adapter.openSession(first);
		await oldConnection.loadInitial();
		remote.emit({
			event: "session",
			data: {
				...first,
				payload: {
					type: "control_request",
					sessionId: first.sessionId,
					request: { requestId: "stale-request", deviceId: "phone-1", name: "Phone", action: "send", expiresAt: Date.now() + 60_000 },
				},
			},
		});
		expect(oldConnection.getSnapshot()).toMatchObject({ kind: "remote", rights: { mode: "owner" }, controlRequests: [{ requestId: "stale-request" }] });
		const newConnection = await adapter.openSession(second);
		await newConnection.loadInitial();
		expect(oldConnection.getSnapshot()).toMatchObject({ kind: "remote", rights: { mode: "read" }, controlRequests: [] });
		const sendCount = remote.calls.filter(call => call.method === "send").length;
		await expect(oldConnection.commands.abort()).rejects.toMatchObject({ code: "stale_selection" });
		expect(remote.calls.filter(call => call.method === "send")).toHaveLength(sendCount);
		const current = newConnection.getSnapshot();
		remote.emit({
			event: "session",
			data: {
				...first,
				payload: { type: "delta", sessionId: first.sessionId, seq: 2, todos: [{ id: "stale", text: "Do not show", status: "completed" }] },
			},
		});
		expect(newConnection.getSnapshot()).toBe(current);
		await expect(adapter.transcript.loadOlder(oldConnection.descriptor.id)).rejects.toMatchObject({ code: "stale_selection" });
		await oldConnection.loadInitial();
		expect(oldConnection.getSnapshot()).toMatchObject({ kind: "remote", rights: { mode: "owner" } });
		await oldConnection.commands.abort();
		expect(remote.calls.filter(call => call.method === "send").at(-1)?.params).toMatchObject({
			...first,
			action: { kind: "interrupt" },
		});
		adapter.dispose();
	});

	it("keeps report source IDs stable and maps dashboard requests to the helper", async () => {
		const remote = fakeBridge([instance("instance-a", "session-a")]);
		const adapter = new RemoteDataAdapter(remote.bridge);
		await adapter.getDiscovery();
		const sources = await adapter.getReportSources();
		expect(sources).toEqual([{ id: "remote:computer-a:instance-a", label: "Ada’s workstation — Ada", kind: "remote" }]);
		await adapter.getReport(sources[0]!.id, { report: "statistics", range: "7d" });
		expect(remote.calls.at(-1)).toEqual({ method: "report", params: { computerId: "computer-a", instanceId: "instance-a", report: "dashboard", range: "7d" } });
		adapter.dispose();
	});

	it("routes viewer and host enrollment and pairing through the helper without enabling file fallback", async () => {
		const remote = fakeBridge([]);
		const adapter = new RemoteDataAdapter(remote.bridge);
		await adapter.setupViewer({ address: "wss://203.0.113.7/v1", activationCode: "fixture-code", label: "Viewer" });
		await adapter.beginPairing();
		await adapter.cancelPairing();
		await adapter.setEnabled(false);
		const unpaired = await adapter.setupHost({ address: "wss://203.0.113.7/v1", activationCode: "fixture-code", label: "Host" });
		expect(unpaired.host).toMatchObject({ configured: true, paired: false });
		expect(unpaired.hostPairing?.code).toBe("fixture-pair-code");
		await adapter.cancelHostPairing();
		await adapter.beginHostPairing();
		const paired = await adapter.refreshHost();
		expect(paired.host.paired).toBe(true);
		await adapter.setHostEnabled(true);
		expect((await adapter.getSettings()).host.enabled).toBe(true);
		const setup = remote.calls.find(call => call.method === "setup");
		expect(setup?.params).toMatchObject({ address: "wss://203.0.113.7/v1", activationCode: "fixture-code", allowFileFallback: false });
		expect(remote.calls.map(call => call.method)).toContain("hostSetup");
		expect(remote.calls.map(call => call.method)).toContain("hostBeginPairing");
		expect(remote.calls.map(call => call.method)).toContain("hostSetEnabled");
		adapter.dispose();
	});

	it("preserves a rolling-window eviction for paging but removes real rewind blocks", async () => {
		const tuple = { computerId: "computer-a", instanceId: "instance-a", sessionId: "session-a" };
		const before = "session-a:7:1";
		let projected: RemoteBlock[] = Array.from({ length: 100 }, (_, index) => ({
			blockId: `block-${index}`,
			kind: index % 2 === 0 ? "user" : "assistant",
			text: `Message ${index}`,
		}));
		const remote = fakeBridge([instance(tuple.instanceId, tuple.sessionId)], sessionId => ({
			...snapshot(sessionId),
			blocks: projected,
			before: projected[0]?.blockId === "block-0" ? undefined : before,
			branchRevision: 7,
		}));
		const transcript = new TranscriptStore();
		const adapter = new RemoteDataAdapter(remote.bridge, transcript);
		await adapter.getDiscovery();
		const connection = await adapter.openSession(tuple, transcript);
		await connection.loadInitial();
		expect(transcript.getMessageIds(connection.descriptor.id)).toHaveLength(100);

		projected = [...projected.slice(1), { blockId: "block-100", kind: "assistant", text: "Message 100" }];
		remote.emit({
			event: "session",
			data: {
				...tuple,
				payload: {
					type: "delta",
					sessionId: tuple.sessionId,
					seq: 2,
					remove: ["block-0"],
					blocks: [{ blockId: "block-100", kind: "assistant", text: "Message 100" }],
				},
			},
		});
		expect(remote.calls.filter(call => call.method === "subscribe")).toHaveLength(2);
		expect(transcript.getMessageIds(connection.descriptor.id)).toContain("block-100");
		await transcript.loadOlder(connection.descriptor.id);
		expect(transcript.getMessageIds(connection.descriptor.id)).toContain("block-0");

		remote.emit({
			event: "session",
			data: { ...tuple, payload: { type: "delta", sessionId: tuple.sessionId, seq: 3, remove: ["block-100"] } },
		});
		expect(transcript.getMessage(connection.descriptor.id, "block-100")).toBeUndefined();
		expect(transcript.getMessage(connection.descriptor.id, "block-0")?.message).toMatchObject({ blockId: "block-0" });
		adapter.dispose();
	});
});
