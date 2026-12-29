import { describe, expect, it } from "bun:test";
import type { RemoteBridge } from "../../bridge";
import { TranscriptStore } from "../session";
import { RemoteDataAdapter, type RemoteInstanceInfo, type RemoteTuple } from "./adapter";
import type { RemoteBlock } from "../../../../packages/coding-agent/src/remote/protocol";

type FakeCall = { method: string; params: Record<string, unknown> };
type RemoteEvent = { event: string; data: Record<string, unknown> };

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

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
	fastModeActive: false,
	globalFastModeEnabled: false,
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
	let nextTransferId = 1;
	let failNextImageChunk = false;
	const uploads = new Map<string, { size: number; nextOffset: number }>();
	const attachmentBytes = Uint8Array.from({ length: 128 * 1024 + 3 }, (_, index) => index % 251);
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
					if (selected && !sameTuple(selected, params as unknown as RemoteTuple)) uploads.clear();
					selected = params as unknown as RemoteTuple;
					return {
						key: `remote:${selected.computerId}:${selected.instanceId}:${selected.sessionId}`,
						...selected,
					};
				case "subscribe":
					if (!selected || !sameTuple(selected, params as unknown as RemoteTuple))
						throw new Error("wrong selection");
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
				case "beginImageUpload": {
					if (!selected || !sameTuple(selected, params as unknown as RemoteTuple)) {
						throw Object.assign(new Error("wrong selection"), { code: "stale_selection" });
					}
					const transferId = `fixture-transfer-${nextTransferId++}`;
					uploads.set(transferId, { size: Number(params.size), nextOffset: 0 });
					return { transferId, nextOffset: 0 };
				}
				case "sendImageChunk": {
					if (!selected || !sameTuple(selected, params as unknown as RemoteTuple)) {
						throw Object.assign(new Error("wrong selection"), { code: "stale_selection" });
					}
					const transferId = String(params.transferId);
					const upload = uploads.get(transferId);
					if (failNextImageChunk) {
						failNextImageChunk = false;
						throw Object.assign(new Error("fixture rejected image chunk"), { code: "invalid_image_chunk" });
					}
					if (!upload) throw Object.assign(new Error("missing transfer"), { code: "transfer_not_found" });
					const data = Buffer.from(String(params.data), "base64");
					if (params.offset !== upload.nextOffset || upload.nextOffset + data.byteLength > upload.size) {
						throw Object.assign(new Error("invalid image offset"), { code: "invalid_image_chunk" });
					}
					upload.nextOffset += data.byteLength;
					return { transferId, nextOffset: upload.nextOffset };
				}
				case "cancelImageUpload":
					if (!selected || !sameTuple(selected, params as unknown as RemoteTuple)) {
						throw Object.assign(new Error("wrong selection"), { code: "stale_selection" });
					}
					uploads.delete(String(params.transferId));
					return { accepted: true };
				case "readAttachmentChunk": {
					if (!selected || !sameTuple(selected, params as unknown as RemoteTuple)) {
						throw Object.assign(new Error("wrong selection"), { code: "stale_selection" });
					}
					const offset = Number(params.offset);
					const bytes = attachmentBytes.subarray(offset, offset + 128 * 1024);
					return {
						attachmentId: params.attachmentId,
						mime: "image/png",
						size: attachmentBytes.byteLength,
						offset,
						data: Buffer.from(bytes).toString("base64"),
					};
				}
				case "send":
					if (!selected || !sameTuple(selected, params as unknown as RemoteTuple)) {
						throw Object.assign(new Error("wrong selection"), { code: "stale_selection" });
					}
					if (isObject(params.action) && Array.isArray(params.action.images)) {
						for (const image of params.action.images) {
							if (!isObject(image))
								throw Object.assign(new Error("invalid image reference"), { code: "invalid_image" });
							const upload = uploads.get(String(image.transferId));
							if (!upload || upload.nextOffset !== upload.size) {
								throw Object.assign(new Error("incomplete image transfer"), { code: "image_incomplete" });
							}
							uploads.delete(String(image.transferId));
						}
					}
					return { id: "request-ack", accepted: true };
				case "setSessionOpen":
				case "requestControl":
				case "decideControl":
				case "revokeControl":
					return { id: "request-ack", accepted: true };
				case "report":
					return {
						range: "24h",
						summary: {},
						series: [],
						models: [],
						providers: [],
						attribution: [],
						costSeries: [],
					};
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
	return {
		bridge,
		calls,
		emit,
		failNextImageChunk: () => {
			failNextImageChunk = true;
		},
		attachmentBytes,
	};
}

function sameTuple(left: RemoteTuple, right: RemoteTuple): boolean {
	return (
		left.computerId === right.computerId && left.instanceId === right.instanceId && left.sessionId === right.sessionId
	);
}

describe("RemoteDataAdapter", () => {
	it("opens a full-tuple session, projects history and remote updates, and routes control actions", async () => {
		const tuple = { computerId: "computer-a", instanceId: "instance-a", sessionId: "session-a" };
		const remote = fakeBridge([instance(tuple.instanceId, tuple.sessionId)]);
		const transcript = new TranscriptStore();
		const adapter = new RemoteDataAdapter(remote.bridge, transcript);
		const discovery = await adapter.getDiscovery();
		expect(discovery.computers).toEqual([
			{
				computerId: "computer-a",
				label: "Ada’s workstation",
				ownerId: "identity-a",
				ownerName: "Ada",
				online: true,
			},
		]);
		const connection = await adapter.openSession(tuple, transcript);
		const events: string[] = [];
		connection.subscribe(event => events.push(event.type));
		const initial = await connection.loadInitial();
		if (initial.kind !== "remote") throw new Error("expected a remote snapshot");
		expect(initial.agents[0]?.id).toBe("worker-1");
		expect(initial.todos[0]?.status).toBe("in_progress");
		expect(initial).toMatchObject({ fastModeActive: false, globalFastModeEnabled: false });
		expect(initial.asks[0]).toMatchObject({ askId: "ask-session-a" });
		expect(connection.transcript).toBe(transcript);
		expect(transcript.getMessageIds(connection.descriptor.id)).toEqual(["user-session-a"]);
		expect(transcript.hasOlder(connection.descriptor.id)).toBe(true);
		const acceptedMessage = "全局快速模式变更请求已提交，状态将由远端更新。";
		await expect(connection.commands.runCommand("globalfast", "on")).resolves.toBe(acceptedMessage);
		await expect(connection.commands.runCommand("globalfast")).resolves.toBe(acceptedMessage);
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
					blocks: [{ blockId: "user-session-a", kind: "user", text: "Updated message." }],
					fastModeActive: true,
					globalFastModeEnabled: true,
				},
			},
		});
		expect(connection.getSnapshot()).not.toBe(beforeUpdate);
		const updatedSnapshot = connection.getSnapshot();
		if (updatedSnapshot?.kind === "remote") {
			expect(updatedSnapshot.todos[0]?.id).toBe("todo-2");
			expect(updatedSnapshot).toMatchObject({ fastModeActive: true, globalFastModeEnabled: true });
			expect(transcript.getMessage(connection.descriptor.id, "user-session-a")?.message).toMatchObject({
				text: "Updated message.",
			});
		}
		await expect(connection.commands.runCommand("globalfast", "off")).resolves.toBe(acceptedMessage);
		await connection.commands.runCommand("fast", "on");
		expect(remote.calls.filter(call => call.method === "send").map(call => call.params.action)).toEqual([
			{ kind: "global_fast", enabled: true },
			{ kind: "global_fast" },
			{ kind: "global_fast", enabled: false },
			{ kind: "send", text: "/fast on" },
		]);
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
					request: {
						requestId: "request-1",
						deviceId: "phone-1",
						name: "Remote phone",
						action: "send",
						expiresAt: Date.now() + 60_000,
					},
				},
			},
		});
		expect(connection.getSnapshot()).toMatchObject({ kind: "remote", controlRequests: [{ requestId: "request-1" }] });
		await connection.commands.decideControlRequest?.("request-1", "allow_session");
		remote.emit({
			event: "session",
			data: {
				...tuple,
				payload: {
					type: "control_decision",
					sessionId: tuple.sessionId,
					requestId: "request-1",
					decision: "allow_session",
				},
			},
		});
		await connection.commands.revokeControl?.("grant-1");
		const actionCalls = remote.calls.filter(call =>
			["send", "setSessionOpen", "requestControl", "decideControl", "revokeControl"].includes(call.method),
		);
		expect(actionCalls.every(call => sameTuple(call.params as unknown as RemoteTuple, tuple))).toBe(true);
		expect(
			actionCalls.find(
				call => call.method === "send" && isObject(call.params.action) && call.params.action.kind === "steer",
			)?.params.action,
		).toEqual({ kind: "steer", text: "A steering note" });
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
		const readOnlySend = await connection.commands.prompt("Must not send while read-only").then(
			() => false,
			error => {
				expect(error).toMatchObject({ code: "read_only" });
				return true;
			},
		);
		expect(readOnlySend).toBe(true);
		const sendsBeforeReadOnlyGlobalFast = remote.calls.filter(call => call.method === "send").length;
		await expect(connection.commands.runCommand("globalfast", "on")).rejects.toMatchObject({ code: "read_only" });
		expect(remote.calls.filter(call => call.method === "send")).toHaveLength(sendsBeforeReadOnlyGlobalFast);
		remote.emit({
			event: "session",
			data: {
				...tuple,
				payload: {
					type: "rights",
					sessionId: tuple.sessionId,
					rights: {
						mode: "control",
						grant: { grantId: "delegated-control", deviceId: "phone-1", name: "Remote phone" },
					},
				},
			},
		});
		const sendsBeforeDelegatedGlobalFast = remote.calls.filter(call => call.method === "send").length;
		await expect(connection.commands.runCommand("globalfast", "on")).rejects.toMatchObject({ code: "owner_only" });
		expect(remote.calls.filter(call => call.method === "send")).toHaveLength(sendsBeforeDelegatedGlobalFast);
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
		const remote = fakeBridge([
			instance(first.instanceId, first.sessionId),
			instance(second.instanceId, second.sessionId),
		]);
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
					request: {
						requestId: "stale-request",
						deviceId: "phone-1",
						name: "Phone",
						action: "send",
						expiresAt: Date.now() + 60_000,
					},
				},
			},
		});
		expect(oldConnection.getSnapshot()).toMatchObject({
			kind: "remote",
			rights: { mode: "owner" },
			controlRequests: [{ requestId: "stale-request" }],
		});
		const newConnection = await adapter.openSession(second);
		await newConnection.loadInitial();
		expect(oldConnection.getSnapshot()).toMatchObject({
			kind: "remote",
			rights: { mode: "read" },
			controlRequests: [],
		});
		const sendCount = remote.calls.filter(call => call.method === "send").length;
		await expect(oldConnection.commands.abort()).rejects.toMatchObject({ code: "stale_selection" });
		expect(remote.calls.filter(call => call.method === "send")).toHaveLength(sendCount);
		const current = newConnection.getSnapshot();
		remote.emit({
			event: "session",
			data: {
				...first,
				payload: {
					type: "delta",
					sessionId: first.sessionId,
					seq: 2,
					todos: [{ id: "stale", text: "Do not show", status: "completed" }],
				},
			},
		});
		expect(newConnection.getSnapshot()).toBe(current);
		await expect(adapter.transcript.loadOlder(oldConnection.descriptor.id)).rejects.toMatchObject({
			code: "stale_selection",
		});
		await oldConnection.loadInitial();
		expect(oldConnection.getSnapshot()).toMatchObject({ kind: "remote", rights: { mode: "owner" } });
		await oldConnection.commands.abort();
		expect(remote.calls.filter(call => call.method === "send").at(-1)?.params).toMatchObject({
			...first,
			action: { kind: "interrupt" },
		});
		adapter.dispose();
	});

	it("sends an atomic toggle when a remote host has not projected global Fast state", async () => {
		const tuple = { computerId: "computer-a", instanceId: "instance-old", sessionId: "session-old" };
		const remote = fakeBridge([instance(tuple.instanceId, tuple.sessionId)], sessionId => ({
			...snapshot(sessionId),
			fastModeActive: undefined,
			globalFastModeEnabled: undefined,
		}));
		const adapter = new RemoteDataAdapter(remote.bridge);
		await adapter.getDiscovery();
		const connection = await adapter.openSession(tuple);
		await connection.loadInitial();
		const sendsBefore = remote.calls.filter(call => call.method === "send").length;

		await expect(connection.commands.runCommand("globalfast")).resolves.toBe(
			"全局快速模式变更请求已提交，状态将由远端更新。",
		);
		expect(remote.calls.filter(call => call.method === "send")).toHaveLength(sendsBefore + 1);
		expect(remote.calls.filter(call => call.method === "send").at(-1)?.params.action).toEqual({
			kind: "global_fast",
		});
		adapter.dispose();
	});

	it("streams remote image prompts, steering and queued messages in bounded chunks", async () => {
		const tuple = { computerId: "computer-a", instanceId: "instance-a", sessionId: "session-a" };
		const remote = fakeBridge([instance(tuple.instanceId, tuple.sessionId)]);
		const adapter = new RemoteDataAdapter(remote.bridge);
		await adapter.getDiscovery();
		const connection = await adapter.openSession(tuple);
		await connection.loadInitial();

		const bytes = Uint8Array.from({ length: 128 * 1024 + 3 }, (_, index) => index % 251);
		const image = { type: "image" as const, mimeType: "image/png", data: Buffer.from(bytes).toString("base64") };
		await connection.commands.prompt("", undefined, [image]);
		await connection.commands.steer("Steer with this image.", [image]);
		await connection.commands.followUp("Queue a summary.", [image]);

		const chunks = remote.calls.filter(call => call.method === "sendImageChunk");
		expect(
			chunks.map(call => ({
				computerId: call.params.computerId,
				instanceId: call.params.instanceId,
				sessionId: call.params.sessionId,
				transferId: call.params.transferId,
				offset: call.params.offset,
				size: Buffer.from(String(call.params.data), "base64").byteLength,
			})),
		).toEqual([
			{ ...tuple, transferId: "fixture-transfer-1", offset: 0, size: 128 * 1024 },
			{ ...tuple, transferId: "fixture-transfer-1", offset: 128 * 1024, size: 3 },
			{ ...tuple, transferId: "fixture-transfer-2", offset: 0, size: 128 * 1024 },
			{ ...tuple, transferId: "fixture-transfer-2", offset: 128 * 1024, size: 3 },
			{ ...tuple, transferId: "fixture-transfer-3", offset: 0, size: 128 * 1024 },
			{ ...tuple, transferId: "fixture-transfer-3", offset: 128 * 1024, size: 3 },
		]);
		const actions = remote.calls.filter(
			call => call.method === "send" && isObject(call.params.action) && Array.isArray(call.params.action.images),
		);
		expect(actions.map(call => call.params.action)).toEqual([
			{ kind: "send", text: "", images: [{ transferId: "fixture-transfer-1" }] },
			{ kind: "steer", text: "Steer with this image.", images: [{ transferId: "fixture-transfer-2" }] },
			{ kind: "queue", text: "Queue a summary.", images: [{ transferId: "fixture-transfer-3" }] },
		]);
		expect(chunks.every(call => sameTuple(call.params as unknown as RemoteTuple, tuple))).toBe(true);

		const attachment = await connection.getAttachment?.("attachment-1");
		expect(attachment?.type).toBe("image/png");
		expect(new Uint8Array(await attachment!.arrayBuffer())).toEqual(remote.attachmentBytes);
		const attachmentReads = remote.calls.filter(call => call.method === "readAttachmentChunk");
		expect(attachmentReads.map(call => ({ ...call.params }))).toEqual([
			{ ...tuple, attachmentId: "attachment-1", offset: 0 },
			{ ...tuple, attachmentId: "attachment-1", offset: 128 * 1024 },
		]);

		remote.failNextImageChunk();
		await expect(
			connection.commands.prompt("Keep the draft on upload failure.", undefined, [image]),
		).rejects.toMatchObject({
			code: "invalid_image_chunk",
		});
		expect(remote.calls.filter(call => call.method === "cancelImageUpload")).toHaveLength(1);
		expect(
			remote.calls.filter(
				call => call.method === "send" && isObject(call.params.action) && Array.isArray(call.params.action.images),
			),
		).toHaveLength(3);
		adapter.dispose();
	});

	it("does not consume an image upload after the selected full tuple changes", async () => {
		const first = { computerId: "computer-a", instanceId: "instance-a", sessionId: "session-a" };
		const second = { computerId: "computer-a", instanceId: "instance-b", sessionId: "session-b" };
		const remote = fakeBridge([
			instance(first.instanceId, first.sessionId),
			instance(second.instanceId, second.sessionId),
		]);
		const adapter = new RemoteDataAdapter(remote.bridge);
		await adapter.getDiscovery();
		const oldConnection = await adapter.openSession(first);
		await oldConnection.loadInitial();

		let releaseChunk!: () => void;
		let signalChunk!: () => void;
		const chunkStarted = new Promise<void>(resolve => {
			signalChunk = resolve;
		});
		const chunkGate = new Promise<void>(resolve => {
			releaseChunk = resolve;
		});
		const request = remote.bridge.request.bind(remote.bridge);
		let holdChunk = true;
		remote.bridge.request = async (method, params = {}) => {
			if (method === "sendImageChunk" && holdChunk) {
				holdChunk = false;
				signalChunk();
				await chunkGate;
			}
			return request(method, params);
		};
		const image = { type: "image" as const, mimeType: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") };
		const pending = oldConnection.commands.prompt("Do not send after selection changes.", undefined, [image]);
		await chunkStarted;
		const currentConnection = await adapter.openSession(second);
		await currentConnection.loadInitial();
		releaseChunk();
		await expect(pending).rejects.toMatchObject({ code: "stale_selection" });
		expect(
			remote.calls.filter(
				call => call.method === "send" && isObject(call.params.action) && Array.isArray(call.params.action.images),
			),
		).toHaveLength(0);
		adapter.dispose();
	});

	it("keeps report source IDs stable and maps dashboard requests to the helper", async () => {
		const remote = fakeBridge([instance("instance-a", "session-a")]);
		const adapter = new RemoteDataAdapter(remote.bridge);
		await adapter.getDiscovery();
		const sources = await adapter.getReportSources();
		expect(sources).toEqual([
			{ id: "remote:computer-a:instance-a", label: "Ada’s workstation — Ada", kind: "remote" },
		]);
		await adapter.getReport(sources[0]!.id, { report: "statistics", range: "7d" });
		expect(remote.calls.at(-1)).toEqual({
			method: "report",
			params: { computerId: "computer-a", instanceId: "instance-a", report: "dashboard", range: "7d" },
		});
		adapter.dispose();
	});

	it("routes viewer and host enrollment and pairing through the helper without enabling file fallback", async () => {
		const remote = fakeBridge([]);
		const adapter = new RemoteDataAdapter(remote.bridge);
		await adapter.setupViewer({ address: "wss://203.0.113.7/v1", activationCode: "fixture-code", label: "Viewer" });
		await adapter.beginPairing();
		await adapter.cancelPairing();
		await adapter.setEnabled(false);
		const unpaired = await adapter.setupHost({
			address: "wss://203.0.113.7/v1",
			activationCode: "fixture-code",
			label: "Host",
		});
		expect(unpaired.host).toMatchObject({ configured: true, paired: false });
		expect(unpaired.hostPairing?.code).toBe("fixture-pair-code");
		await adapter.cancelHostPairing();
		await adapter.beginHostPairing();
		const paired = await adapter.refreshHost();
		expect(paired.host.paired).toBe(true);
		await adapter.setHostEnabled(true);
		expect((await adapter.getSettings()).host.enabled).toBe(true);
		const setup = remote.calls.find(call => call.method === "setup");
		expect(setup?.params).toMatchObject({
			address: "wss://203.0.113.7/v1",
			activationCode: "fixture-code",
			allowFileFallback: false,
		});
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
					before: "session-a:7:1",
				},
			},
		});
		expect(remote.calls.filter(call => call.method === "subscribe")).toHaveLength(1);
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
	it("keeps overlapping history ordered and replaces no-overlap or reset snapshots", async () => {
		const tuple = { computerId: "computer-a", instanceId: "instance-a", sessionId: "session-a" };
		let blocks: RemoteBlock[] = [
			{ blockId: "a", kind: "user", text: "A" },
			{ blockId: "b", kind: "assistant", text: "B" },
			{ blockId: "c", kind: "user", text: "C" },
			{ blockId: "d", kind: "assistant", text: "D" },
		];
		let branchRevision = 7;
		let before: string | undefined = "cursor-a";
		const remote = fakeBridge([instance(tuple.instanceId, tuple.sessionId)], sessionId => ({
			...snapshot(sessionId),
			blocks,
			branchRevision,
			before,
		}));
		const transcript = new TranscriptStore();
		const adapter = new RemoteDataAdapter(remote.bridge, transcript);
		await adapter.getDiscovery();
		const connection = await adapter.openSession(tuple, transcript);
		await connection.loadInitial();

		blocks = [
			{ blockId: "c", kind: "user", text: "C updated" },
			{ blockId: "compaction", kind: "assistant", text: "Compaction summary" },
			{ blockId: "d", kind: "assistant", text: "D" },
			{ blockId: "e", kind: "user", text: "E" },
			{ blockId: "f", kind: "assistant", text: "F" },
		];
		before = "cursor-b";
		remote.emit({
			event: "session",
			data: { ...tuple, payload: { ...snapshot(tuple.sessionId), blocks, branchRevision, before, seq: 2 } },
		});
		expect(transcript.getMessageIds(connection.descriptor.id)).toEqual(["a", "b", "c", "compaction", "d", "e", "f"]);
		expect(transcript.getMessage(connection.descriptor.id, "c")?.message).toMatchObject({ text: "C updated" });

		blocks = [
			{ blockId: "x", kind: "user", text: "X" },
			{ blockId: "y", kind: "assistant", text: "Y" },
		];
		before = "cursor-c";
		remote.emit({
			event: "session",
			data: { ...tuple, payload: { ...snapshot(tuple.sessionId), blocks, branchRevision, before, seq: 3 } },
		});
		expect(transcript.getMessageIds(connection.descriptor.id)).toEqual(["x", "y"]);

		let resolveHistory: ((value: unknown) => void) | undefined;
		const originalRequest = remote.bridge.request.bind(remote.bridge);
		remote.bridge.request = async (method, params) => {
			if (method === "history")
				return new Promise(resolve => {
					resolveHistory = resolve;
				});
			return originalRequest(method, params);
		};
		const pendingHistory = transcript.loadOlder(connection.descriptor.id);
		blocks = [
			{ blockId: "p", kind: "user", text: "P" },
			{ blockId: "q", kind: "assistant", text: "Q" },
		];
		before = "cursor-d";
		remote.emit({
			event: "session",
			data: { ...tuple, payload: { ...snapshot(tuple.sessionId), blocks, branchRevision, before, seq: 4 } },
		});
		resolveHistory?.({
			blocks: [{ blockId: "stale-history", kind: "assistant", text: "Stale page" }],
			branchRevision,
		});
		await pendingHistory;
		expect(transcript.getMessageIds(connection.descriptor.id)).toEqual(["p", "q"]);

		branchRevision++;
		blocks = [{ blockId: "cleared", kind: "user", text: "After clear" }];
		before = undefined;
		remote.emit({
			event: "session",
			data: { ...tuple, payload: { ...snapshot(tuple.sessionId), blocks, branchRevision, before, seq: 5 } },
		});
		expect(transcript.getMessageIds(connection.descriptor.id)).toEqual(["cleared"]);
		expect(transcript.hasOlder(connection.descriptor.id)).toBe(false);
		adapter.dispose();
	});
});
