import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DesktopRemoteBackend } from "../src/desktop-remote/backend";
import type { RemoteDesktopHost } from "../src/remote/protocol";
import { RemoteDesktopRuntime } from "../src/remote/runtime";
import { writeRemoteConfig } from "../src/remote/store";

type Frame = Record<string, unknown>;

function isObject(value: unknown): value is Frame {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

class RelayFixture {
	readonly frames: Frame[] = [];
	readonly attachmentBytes = Uint8Array.from({ length: 128 * 1024 + 3 }, (_, index) => index % 251);
	#sockets = new Set<FixtureSocket>();
	#open = false;
	#paired = false;
	#computerEnabled = false;
	#rights: Frame = { mode: "owner" };
	#nextTransferId = 1;
	#uploads = new Map<string, { sessionId: string; size: number; nextOffset: number }>();
	#registeredInstances: Frame[] = [];
	attachmentAvailable = true;
	failNextConnect = false;
	pairingLifetimeMs = 60_000;

	connect(_url: string): WebSocket {
		if (this.failNextConnect) {
			this.failNextConnect = false;
			throw new Error("fixture first connection failure");
		}
		const socket = new FixtureSocket(this);
		this.registerSocket(socket);
		return socket as unknown as WebSocket;
	}

	registerSocket(socket: FixtureSocket): void {
		this.#sockets.add(socket);
	}

	setRights(rights: Frame): void {
		this.#rights = rights;
	}

	publishSessionChange(): void {
		for (const socket of this.#sockets) {
			socket.deliver({
				v: 1,
				type: "instance",
				instance: this.#instance("instance-1", "session-2"),
			});
		}
	}

	disconnectAll(): void {
		for (const socket of this.#sockets) socket.close();
	}

	publishPaired(): void {
		this.#paired = true;
		for (const socket of this.#sockets) {
			socket.deliver({
				v: 1,
				type: "paired",
				computer: {
					computerId: "computer-1",
					label: "Fixture computer A",
					enabled: this.#computerEnabled,
				},
				ownerId: "identity-1",
				ownerName: "Test identity",
			});
		}
	}

	receive(socket: FixtureSocket, frame: Frame): void {
		this.frames.push(frame);
		const id = frame.id;
		if (frame.type === "activate") {
			this.#reply(socket, { type: "activated", id, credential: "fixture-credential" });
		} else if (frame.type === "auth") {
			this.#reply(socket, {
				type: "authenticated",
				id,
				identityId: "identity-1",
				deviceId: "desktop-1",
				name: "Test identity",
				label: "Test desktop",
				kind: "desktop",
				...(this.#paired
					? {
							computer: {
								computerId: "computer-1",
								label: "Fixture computer A",
								enabled: this.#computerEnabled,
							},
						}
					: {}),
			});
		} else if (frame.type === "register") {
			const status = frame.status as Frame;
			this.#registeredInstances = [this.#instance(String(frame.instanceId), String(status.sessionId))];
			this.#reply(socket, { type: "ok", id });
		} else if (frame.type === "set_enabled") {
			this.#computerEnabled = frame.enabled === true;
			this.#reply(socket, {
				type: "computer",
				id,
				computer: {
					computerId: "computer-1",
					label: "Fixture computer A",
					enabled: this.#computerEnabled,
				},
			});
		} else if (frame.type === "instances_get") {
			this.#reply(socket, {
				type: "instances",
				id,
				instances: [
					this.#instance(),
					this.#instance("instance-2", "session-2", "computer-2"),
					...this.#registeredInstances,
				],
			});
		} else if (frame.type === "devices_get") {
			this.#reply(socket, {
				type: "devices",
				id,
				devices: [{ deviceId: "phone-1", kind: "phone", label: "Test phone", createdAt: 1 }],
			});
		} else if (frame.type === "send") {
			const payload = frame.payload as Frame;
			const instanceId = String(frame.instanceId);
			if (payload.type === "subscribe") {
				this.#delivery(socket, instanceId, {
					type: "snapshot",
					sessionId: payload.sessionId,
					seq: 3,
					blocks: [{ blockId: "b1", kind: "user", text: "fixture prompt" }],
					rights: this.#rights,
					status: this.#instance(instanceId, String(payload.sessionId)).status as Frame,
					agents: [],
					todos: [],
					controlOpen: this.#open,
				});
				this.#delivery(socket, instanceId, {
					type: "subscribed",
					id: payload.id,
					sessionId: payload.sessionId,
					seq: 3,
					rights: this.#rights,
				});
			} else if (payload.type === "history") {
				this.#delivery(socket, instanceId, {
					type: "history",
					id: payload.id,
					sessionId: payload.sessionId,
					blocks: [{ blockId: "b1", kind: "user", text: "fixture prompt" }],
					before: "cursor-1",
				});
			} else if (payload.type === "control_open") {
				this.#open = payload.open === true;
				this.#delivery(socket, instanceId, {
					type: "ack",
					id: payload.id,
					accepted: true,
				});
				this.#delivery(socket, instanceId, {
					type: "control_state",
					sessionId: payload.sessionId,
					open: this.#open,
				});
			} else if (payload.type === "image_begin") {
				const transferId = `fixture-transfer-${this.#nextTransferId++}`;
				this.#uploads.set(transferId, {
					sessionId: String(payload.sessionId),
					size: Number(payload.size),
					nextOffset: 0,
				});
				this.#delivery(socket, instanceId, {
					type: "image_upload",
					id: payload.id,
					sessionId: payload.sessionId,
					transferId,
					nextOffset: 0,
				});
			} else if (payload.type === "image_chunk") {
				const transferId = String(payload.transferId);
				const upload = this.#uploads.get(transferId);
				const data = typeof payload.data === "string" ? Buffer.from(payload.data, "base64") : Buffer.alloc(0);
				if (
					!upload ||
					upload.sessionId !== payload.sessionId ||
					upload.nextOffset !== payload.offset ||
					upload.nextOffset + data.byteLength > upload.size
				) {
					this.#delivery(socket, instanceId, {
						type: "error",
						id: payload.id,
						code: "invalid_image_chunk",
						message: "Fixture received an invalid chunk.",
					});
				} else {
					upload.nextOffset += data.byteLength;
					this.#delivery(socket, instanceId, {
						type: "image_upload",
						id: payload.id,
						sessionId: payload.sessionId,
						transferId,
						nextOffset: upload.nextOffset,
					});
				}
			} else if (payload.type === "image_cancel") {
				this.#uploads.delete(String(payload.transferId));
				this.#delivery(socket, instanceId, { type: "ack", id: payload.id, accepted: true });
			} else if (payload.type === "attachment") {
				if (!this.attachmentAvailable) {
					this.#delivery(socket, instanceId, {
						type: "error",
						id: payload.id,
						code: "attachment_unavailable",
						message: "Fixture host cannot provide this attachment.",
					});
				} else {
					const offset = Number(payload.offset);
					const bytes = this.attachmentBytes.subarray(offset, offset + 128 * 1024);
					this.#delivery(socket, instanceId, {
						type: "attachment_chunk",
						id: payload.id,
						sessionId: payload.sessionId,
						attachmentId: payload.attachmentId,
						mime: "image/png",
						size: this.attachmentBytes.byteLength,
						offset,
						data: Buffer.from(bytes).toString("base64"),
					});
				}
			} else if (payload.type === "report") {
				this.#delivery(socket, instanceId, {
					type: "report",
					id: payload.id,
					instanceId,
					report: payload.report,
					data: {
						range: payload.range ?? "24h",
						summary: { requests: 4, inputTokens: 10, outputTokens: 20 },
					},
				});
			} else if (
				payload.type === "action" &&
				(payload.action as Frame | undefined)?.kind === "new_session" &&
				this.#open
			) {
				this.#delivery(socket, instanceId, {
					type: "ack",
					id: payload.id,
					accepted: false,
					code: "explicit_grant_required",
					message: "A manual grant is required.",
				});
			} else if (payload.type === "action" && isObject(payload.action) && Array.isArray(payload.action.images)) {
				const imageValues: unknown[] = payload.action.images;
				const transferIds = imageValues
					.map((image: unknown) => (isObject(image) ? image.transferId : undefined))
					.filter((transferId): transferId is string => typeof transferId === "string");
				const complete = transferIds.every(transferId => {
					const upload = this.#uploads.get(transferId);
					return upload?.nextOffset === upload?.size;
				});
				if (complete) for (const transferId of transferIds) this.#uploads.delete(transferId);
				this.#delivery(socket, instanceId, {
					type: "ack",
					id: payload.id,
					accepted: complete,
					...(complete ? {} : { code: "image_incomplete", message: "Fixture upload is incomplete." }),
				});
			} else {
				this.#delivery(socket, instanceId, {
					type: "ack",
					id: payload.id,
					accepted: true,
				});
			}
		} else if (frame.type === "pair_begin") {
			this.#reply(socket, {
				type: "pair_challenge",
				id,
				code: "12345678",
				expiresAt: Date.now() + this.pairingLifetimeMs,
			});
		} else if (frame.type === "pair_cancel" || frame.type === "device_revoke") {
			this.#reply(socket, { type: "ok", id });
		} else {
			this.#reply(socket, { type: "error", id, code: "unsupported", message: "Unsupported fixture request." });
		}
	}

	closed(socket: FixtureSocket): void {
		this.#sockets.delete(socket);
	}

	#instance(instanceId = "instance-1", sessionId = "session-1", computerId = "computer-1"): Frame {
		return {
			instanceId,
			computerId,
			computerLabel: computerId === "computer-1" ? "Fixture computer A" : "Fixture computer B",
			ownerId: "identity-1",
			ownerName: "Test identity",
			online: true,
			status: {
				sessionId,
				project: "fixture-project",
				title: "Fixture conversation",
				state: "idle",
			},
		};
	}

	#reply(socket: FixtureSocket, frame: Frame): void {
		queueMicrotask(() => socket.deliver({ v: 1, ...frame }));
	}

	#delivery(socket: FixtureSocket, instanceId: string, payload: Frame): void {
		queueMicrotask(() => socket.deliver({ v: 1, type: "delivery", instanceId, payload }));
	}
}

class FixtureSocket {
	readyState = 0;
	#listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();
	readonly #relay: RelayFixture;

	constructor(relay: RelayFixture) {
		this.#relay = relay;
		queueMicrotask(() => {
			if (this.readyState !== 0) return;
			this.readyState = 1;
			this.#dispatch("open", {});
		});
	}

	addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
		let listeners = this.#listeners.get(type);
		if (!listeners) this.#listeners.set(type, (listeners = new Set()));
		listeners.add(listener);
	}

	removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
		this.#listeners.get(type)?.delete(listener);
	}

	send(data: string): void {
		this.#relay.receive(this, JSON.parse(data) as Frame);
	}

	close(): void {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.#relay.closed(this);
		this.#dispatch("close", {});
	}

	deliver(frame: Frame): void {
		this.#dispatch("message", { data: JSON.stringify(frame) });
	}

	#dispatch(type: string, event: { data?: unknown }): void {
		for (const listener of this.#listeners.get(type) ?? []) listener(event);
	}
}

async function withFixtureWebSocket<T>(relay: RelayFixture, action: () => Promise<T>): Promise<T> {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
	class FixtureWebSocket extends FixtureSocket {
		static readonly CONNECTING = 0;
		static readonly OPEN = 1;
		static readonly CLOSING = 2;
		static readonly CLOSED = 3;

		constructor(_url: string | URL) {
			super(relay);
			relay.registerSocket(this);
		}
	}
	Object.defineProperty(globalThis, "WebSocket", {
		configurable: true,
		writable: true,
		value: FixtureWebSocket as unknown as typeof WebSocket,
	});
	try {
		return await action();
	} finally {
		if (descriptor) Object.defineProperty(globalThis, "WebSocket", descriptor);
		else Reflect.deleteProperty(globalThis, "WebSocket");
	}
}

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(
		temporaryDirectories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })),
	);
});

async function fixtureBackend() {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-desktop-remote-"));
	temporaryDirectories.push(agentDir);
	const relay = new RelayFixture();
	const events: Array<{ event: string; data: Frame }> = [];
	const backend = new DesktopRemoteBackend({
		agentDir,
		createWebSocket: url => relay.connect(url),
		onEvent: (event, data) => events.push({ event, data }),
	});
	return { agentDir, relay, events, backend };
}

async function startedFileViewerBackend() {
	const fixture = await fixtureBackend();
	const remoteDir = path.join(fixture.agentDir, "remote");
	await fs.mkdir(remoteDir, { recursive: true, mode: 0o700 });
	await fs.chmod(remoteDir, 0o700);
	const clientConfigPath = path.join(remoteDir, "desktop-client.json");
	await fs.writeFile(
		clientConfigPath,
		`${JSON.stringify({
			address: "127.0.0.1",
			identityId: "identity-1",
			deviceId: "desktop-1",
			name: "Test identity",
			label: "Test desktop",
			credentialStorage: "file",
			credential: "fixture-credential",
		})}\n`,
		{ mode: 0o600 },
	);
	await fs.chmod(clientConfigPath, 0o600);
	await fixture.backend.start();
	await fixture.backend.handle("refreshInstances");
	return fixture;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for desktop Remote fixture state.");
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

function rpcUiHost(sessionId: string): RemoteDesktopHost {
	return {
		getSessionId: () => sessionId,
		getStatus: () => ({ sessionId, project: "fixture-project", title: "Local Qt session", state: "idle" }),
		getSnapshot: () => ({ blocks: [], agents: [], todos: [] }),
		subscribe: () => () => {},
		applyAction: async () => {},
		createSession: async () => undefined,
	};
}

describe("desktop Remote backend", () => {
	test("keeps viewer credentials separate from local OMP host settings and carries sessions over the remote route", async () => {
		const { agentDir, relay, events, backend } = await fixtureBackend();
		const localConfig = path.join(agentDir, "remote", "desktop.json");
		const hostConfig = {
			address: "127.0.0.1",
			identityId: "host-identity",
			deviceId: "host-desktop",
			name: "Host identity",
			label: "Host computer",
			computer: undefined,
			enabled: false,
			credentialStorage: "file" as const,
			credential: "existing-host-secret",
		};
		await writeRemoteConfig(agentDir, hostConfig);

		await backend.start();
		expect(events.find(event => event.event === "ready")?.data.hostSettings).toMatchObject({
			configured: true,
			identityId: "host-identity",
			paired: false,
			enabled: false,
		});
		await expect(
			backend.handle("hostSetup", {
				address: "127.0.0.1",
				activationCode: "activation-code",
				name: "Another host",
				label: "Would replace host",
				allowFileFallback: true,
			}),
		).rejects.toMatchObject({ code: "host_already_configured" });
		await expect(
			backend.handle("setup", {
				address: "127.0.0.1",
				activationCode: "activation-code",
				label: "Test desktop",
				name: "Test identity",
				allowFileFallback: true,
			}),
		).resolves.toMatchObject({ settings: { identityId: "identity-1", deviceId: "desktop-1" } });
		expect(JSON.parse(await fs.readFile(localConfig, "utf8"))).toMatchObject({
			identityId: "host-identity",
			deviceId: "host-desktop",
			credential: "existing-host-secret",
		});
		expect((await fs.stat(path.join(agentDir, "remote", "desktop-client.json"))).mode & 0o777).toBe(0o600);
		expect(JSON.stringify(events)).not.toContain("fixture-credential");
		expect(JSON.stringify(events)).not.toContain("existing-host-secret");

		const instances = (await backend.handle("instances")) as Array<Frame>;
		expect(instances[0]).toMatchObject({
			key: "remote:computer-1:instance-1:session-1",
			source: "remote",
			sessionId: "session-1",
			computerId: "computer-1",
		});
		const target = {
			computerId: "computer-1",
			instanceId: "instance-1",
			sessionId: "session-1",
		};
		await backend.handle("selectRemoteSession", target);
		await expect(backend.handle("subscribe", target)).resolves.toMatchObject({ accepted: true });
		expect(
			events.some(
				event => event.event === "session" && (event.data.payload as Frame | undefined)?.type === "snapshot",
			),
		).toBe(true);

		await expect(
			backend.handle("sendAction", { ...target, action: { kind: "send", text: "remote message" } }),
		).resolves.toMatchObject({
			accepted: true,
		});
		const routedAction = relay.frames.find(
			frame => frame.type === "send" && (frame.payload as Frame)?.type === "action",
		);
		expect(routedAction).toMatchObject({
			instanceId: "instance-1",
			payload: { sessionId: "session-1", action: { kind: "send", text: "remote message" } },
		});
		await expect(
			backend.handle("sendAction", {
				...target,
				action: {
					kind: "btw",
					operation: "ask",
					operationId: "question-1",
					question: "What changed?",
				},
			}),
		).resolves.toMatchObject({ accepted: true });
		const routedBtw = relay.frames.findLast(
			frame =>
				frame.type === "send" &&
				(frame.payload as Frame)?.type === "action" &&
				((frame.payload as Frame)?.action as Frame)?.kind === "btw",
		);
		expect(routedBtw).toMatchObject({
			instanceId: "instance-1",
			payload: {
				sessionId: "session-1",
				action: { kind: "btw", operation: "ask", operationId: "question-1", question: "What changed?" },
			},
		});
		await expect(backend.handle("requestControl", { ...target, action: { kind: "btw" } })).resolves.toMatchObject({
			accepted: true,
		});
		await expect(
			backend.handle("sendAction", {
				...target,
				action: { kind: "prompt_preset", preset: "creative" },
			}),
		).resolves.toMatchObject({ accepted: true });
		const routedPreset = relay.frames.findLast(
			frame =>
				frame.type === "send" &&
				(frame.payload as Frame)?.type === "action" &&
				((frame.payload as Frame)?.action as Frame)?.kind === "prompt_preset",
		);
		expect(routedPreset).toMatchObject({
			instanceId: "instance-1",
			payload: {
				sessionId: "session-1",
				action: { kind: "prompt_preset", preset: "creative" },
			},
		});
		await expect(
			backend.handle("sendAction", {
				...target,
				action: { kind: "set_imagine", enabled: true },
			}),
		).resolves.toMatchObject({ accepted: true });
		const routedImagine = relay.frames.findLast(
			frame =>
				frame.type === "send" &&
				(frame.payload as Frame)?.type === "action" &&
				((frame.payload as Frame)?.action as Frame)?.kind === "set_imagine",
		);
		expect(routedImagine).toMatchObject({
			instanceId: "instance-1",
			payload: { sessionId: "session-1", action: { kind: "set_imagine", enabled: true } },
		});
		await expect(
			backend.handle("sendAction", {
				...target,
				action: { kind: "set_imagine", enabled: null },
			}),
		).rejects.toMatchObject({ code: "invalid_action" });
		await expect(
			backend.handle("sendAction", {
				...target,
				action: { kind: "global_fast" },
			}),
		).resolves.toMatchObject({ accepted: true });
		const routedGlobalToggle = relay.frames.findLast(
			frame =>
				frame.type === "send" &&
				(frame.payload as Frame)?.type === "action" &&
				((frame.payload as Frame)?.action as Frame)?.kind === "global_fast",
		);
		expect((routedGlobalToggle?.payload as Frame)?.action).toEqual({ kind: "global_fast" });
		await expect(
			backend.handle("sendAction", {
				...target,
				action: { kind: "global_fast", enabled: true },
			}),
		).resolves.toMatchObject({ accepted: true });
		const routedGlobalFast = relay.frames.findLast(
			frame =>
				frame.type === "send" &&
				(frame.payload as Frame)?.type === "action" &&
				((frame.payload as Frame)?.action as Frame)?.kind === "global_fast",
		);
		expect(routedGlobalFast).toMatchObject({
			instanceId: "instance-1",
			payload: {
				sessionId: "session-1",
				action: { kind: "global_fast", enabled: true },
			},
		});
		await expect(
			backend.handle("sendAction", {
				...target,
				action: { kind: "global_fast", enabled: null },
			}),
		).rejects.toMatchObject({ code: "invalid_action" });
		await expect(
			backend.handle("sendAction", { ...target, action: { kind: "prompt_preset" } }),
		).rejects.toMatchObject({ code: "invalid_action" });
		backend.dispose();
	});

	test("requires explicit consent before using the plaintext credential fallback", async () => {
		const { relay, backend } = await fixtureBackend();
		await expect(
			backend.handle("setup", {
				address: "127.0.0.1",
				activationCode: "activation-code",
				label: "Test desktop",
			}),
		).rejects.toMatchObject({ code: "secure_storage_unavailable" });
		await expect(
			backend.handle("hostSetup", {
				address: "127.0.0.1",
				activationCode: "host-activation-code",
				name: "Host fixture",
				label: "Host computer",
			}),
		).rejects.toMatchObject({ code: "secure_storage_unavailable" });
		expect(relay.frames.some(frame => frame.type === "activate")).toBe(false);
		backend.dispose();
	});

	test("fails closed when a selected remote instance switches sessions", async () => {
		const { relay, backend, events } = await fixtureBackend();
		await backend.handle("setup", {
			address: "127.0.0.1",
			activationCode: "activation-code",
			label: "Test desktop",
			allowFileFallback: true,
		});
		await backend.handle("instances");
		const target = {
			computerId: "computer-1",
			instanceId: "instance-1",
			sessionId: "session-1",
		};
		await backend.handle("selectRemoteSession", target);
		await backend.handle("subscribe", target);
		relay.publishSessionChange();
		expect(events.findLast(event => event.event === "sessionChanged")?.data.selectedSession).toBeUndefined();
		expect(events.findLast(event => event.event === "controlChanged")?.data).toMatchObject({
			sessionOpen: false,
			canControl: false,
		});
		await expect(
			backend.handle("sendAction", { ...target, action: { kind: "send", text: "must not be sent" } }),
		).rejects.toMatchObject({ code: "stale_selection" });
		backend.dispose();
	});

	test("rejects stale A operations after B is selected instead of routing them to either target", async () => {
		const { relay, backend, events } = await fixtureBackend();
		await backend.handle("setup", {
			address: "127.0.0.1",
			activationCode: "activation-code",
			label: "Test desktop",
			allowFileFallback: true,
		});
		const instances = (await backend.handle("instances")) as Array<Frame>;
		const targetA = { computerId: "computer-1", instanceId: "instance-1", sessionId: "session-1" };
		const targetB = { computerId: "computer-2", instanceId: "instance-2", sessionId: "session-2" };
		expect(instances.map(instance => instance.key)).toEqual([
			"remote:computer-1:instance-1:session-1",
			"remote:computer-2:instance-2:session-2",
		]);
		expect(await backend.handle("refreshInstances", { computerId: "computer-1" })).toMatchObject([
			{ instanceId: "instance-1", computerId: "computer-1" },
			{ instanceId: "instance-2", computerId: "computer-2" },
		]);
		expect(events.filter(event => event.event === "computersChanged")).toHaveLength(1);
		await backend.handle("selectRemoteSession", targetA);
		await backend.handle("subscribe", targetA);
		await backend.handle("selectRemoteSession", targetB);
		await backend.handle("subscribe", targetB);
		await expect(
			backend.handle("sendAction", { ...targetA, action: { kind: "send", text: "stale A" } }),
		).rejects.toMatchObject({ code: "stale_selection" });
		await backend.handle("sendAction", { ...targetB, action: { kind: "send", text: "current B" } });
		const actions = relay.frames.filter(
			frame => frame.type === "send" && (frame.payload as Frame)?.type === "action",
		);
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({
			instanceId: "instance-2",
			payload: { sessionId: "session-2", action: { kind: "send", text: "current B" } },
		});
		backend.dispose();
	});

	test("fails closed during reconnect and re-subscribes only the matching session before restoring rights", async () => {
		const { relay, backend, events } = await fixtureBackend();
		await backend.handle("setup", {
			address: "127.0.0.1",
			activationCode: "activation-code",
			label: "Test desktop",
			allowFileFallback: true,
		});
		await backend.handle("instances");
		const target = { computerId: "computer-1", instanceId: "instance-1", sessionId: "session-1" };
		await backend.handle("selectRemoteSession", target);
		await backend.handle("subscribe", target);
		const snapshotsBeforeDisconnect = events.filter(
			event => event.event === "session" && (event.data.payload as Frame | undefined)?.type === "snapshot",
		).length;

		relay.disconnectAll();
		expect(events.findLast(event => event.event === "stateChanged")?.data.connected).toBe(false);
		expect(events.findLast(event => event.event === "controlChanged")?.data).toMatchObject({
			controlMode: "read",
			canControl: false,
			sessionOpen: false,
		});
		await expect(
			backend.handle("sendAction", { ...target, action: { kind: "send", text: "must not replay" } }),
		).rejects.toMatchObject({ code: "not_subscribed" });

		await waitUntil(
			() =>
				events.filter(
					event => event.event === "session" && (event.data.payload as Frame | undefined)?.type === "snapshot",
				).length > snapshotsBeforeDisconnect,
		);
		expect(events.findLast(event => event.event === "stateChanged")?.data.connected).toBe(true);
		expect(events.findLast(event => event.event === "controlChanged")?.data).toMatchObject({
			controlMode: "owner",
			canControl: true,
			sessionOpen: false,
		});
		await backend.handle("sendAction", { ...target, action: { kind: "send", text: "after snapshot" } });
		expect(
			relay.frames.filter(frame => frame.type === "send" && (frame.payload as Frame)?.type === "action"),
		).toHaveLength(1);
		backend.dispose();
	});

	test("retries its first failed connection and restores the idle instance directory without a selection", async () => {
		const { agentDir, relay, backend, events } = await fixtureBackend();
		const remoteDir = path.join(agentDir, "remote");
		await fs.mkdir(remoteDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			path.join(remoteDir, "desktop-client.json"),
			`${JSON.stringify({
				address: "127.0.0.1",
				identityId: "identity-1",
				deviceId: "desktop-1",
				name: "Test identity",
				label: "Test desktop",
				credentialStorage: "file",
				credential: "fixture-credential",
			})}\n`,
			{ mode: 0o600 },
		);
		relay.failNextConnect = true;

		await backend.start();
		expect(events.find(event => event.event === "ready")?.data.connected).toBe(false);
		await waitUntil(
			() =>
				events.some(event => event.event === "instancesChanged") &&
				events.findLast(event => event.event === "stateChanged")?.data.connected === true,
		);
		expect(events.findLast(event => event.event === "instancesChanged")?.data.instances).toMatchObject([
			{ instanceId: "instance-1", online: true },
			{ instanceId: "instance-2", online: true },
		]);
		expect(relay.frames.filter(frame => frame.type === "instances_get")).toHaveLength(1);
		expect(events.some(event => event.event === "session")).toBe(false);
		backend.dispose();
	});

	test("host enrollment pairing updates the shared config and enables the current rpc-ui session", async () => {
		const { agentDir, relay, backend, events } = await fixtureBackend();
		await withFixtureWebSocket(relay, async () => {
			const host = new RemoteDesktopRuntime({ agentDir, host: rpcUiHost("rpc-ui-session") });
			try {
				await host.start();
				const setup = await backend.handle("hostSetup", {
					address: "127.0.0.1",
					activationCode: "fixture-activation-code",
					label: "Fixture computer A",
					allowFileFallback: true,
				});
				expect(setup).toMatchObject({
					hostSettings: { configured: true, paired: false, enabled: false },
					pairing: { code: "12345678" },
				});

				relay.publishPaired();
				await waitUntil(() =>
					events.some(
						event => event.event === "hostSettingsChanged" && (event.data.hostSettings as Frame)?.paired === true,
					),
				);
				const hostConfigPath = path.join(agentDir, "remote", "desktop.json");
				const storedConfig = JSON.parse(await fs.readFile(hostConfigPath, "utf8"));
				expect(storedConfig).toMatchObject({
					deviceId: "desktop-1",
					credentialStorage: "file",
					computer: { computerId: "computer-1", enabled: false },
				});
				expect(storedConfig.credential).toBe("fixture-credential");

				const enabled = await backend.handle("hostSetEnabled", { enabled: true });
				expect(enabled).toMatchObject({
					hostSettings: { configured: true, paired: true, enabled: true },
				});
				await waitUntil(() =>
					relay.frames.some(
						frame => frame.type === "register" && (frame.status as Frame).sessionId === "rpc-ui-session",
					),
				);
				const refreshed = await backend.handle("hostRefresh");
				expect(refreshed).toMatchObject({
					hostSettings: { paired: true, enabled: true, computer: { computerId: "computer-1" } },
				});
				expect(JSON.stringify(events)).not.toContain("fixture-credential");
			} finally {
				host.dispose();
				backend.dispose();
			}
		});
	});

	test("host pairing on an existing unpaired config can be cancelled cleanly", async () => {
		const { agentDir, relay, backend, events } = await fixtureBackend();
		await writeRemoteConfig(agentDir, {
			address: "127.0.0.1",
			identityId: "identity-1",
			deviceId: "desktop-1",
			name: "Test identity",
			label: "Test desktop",
			enabled: false,
			credentialStorage: "file",
			credential: "fixture-credential",
		});
		await withFixtureWebSocket(relay, async () => {
			try {
				await expect(backend.handle("hostBeginPairing", { label: "stale UI default" })).resolves.toMatchObject({
					code: "12345678",
				});
				await backend.handle("hostCancelPairing");
				expect(events.filter(event => event.event === "hostPairingChanged").at(-1)?.data).toEqual({
					code: "",
					expiresAt: 0,
				});
				expect(relay.frames.some(frame => frame.type === "pair_cancel")).toBe(true);
				const hostConfig = JSON.parse(await fs.readFile(path.join(agentDir, "remote", "desktop.json"), "utf8"));
				expect(hostConfig).toMatchObject({
					deviceId: "desktop-1",
					credential: "fixture-credential",
				});
				expect(hostConfig.computer).toBeUndefined();

				relay.pairingLifetimeMs = 20;
				await expect(backend.handle("hostBeginPairing")).resolves.toMatchObject({ code: "12345678" });
				await waitUntil(
					() => events.filter(event => event.event === "hostPairingChanged").at(-1)?.data.code === "",
				);
				relay.pairingLifetimeMs = 60_000;
				await expect(backend.handle("hostBeginPairing", { label: "another stale default" })).resolves.toMatchObject(
					{ code: "12345678" },
				);
				await backend.handle("hostCancelPairing");
			} finally {
				backend.dispose();
			}
		});
	});

	test("returns typed history and reports, and changes session-open state only from server events", async () => {
		const { backend, events, relay } = await fixtureBackend();
		await backend.handle("setup", {
			address: "127.0.0.1",
			activationCode: "activation-code",
			label: "Test desktop",
			allowFileFallback: true,
		});
		await backend.handle("instances");
		const target = {
			computerId: "computer-1",
			instanceId: "instance-1",
			sessionId: "session-1",
		};
		await backend.handle("selectRemoteSession", target);
		await backend.handle("subscribe", target);
		await expect(backend.handle("devices")).resolves.toMatchObject([{ deviceId: "phone-1", kind: "phone" }]);
		const pairing = await backend.handle("beginPairing", { label: "Test desktop" });
		expect(pairing).toMatchObject({ code: "12345678" });
		expect((pairing as Frame).expiresAt).toBeGreaterThan(Date.now());
		await backend.handle("cancelPairing");
		await expect(backend.handle("history", { ...target, limit: 30 })).resolves.toMatchObject({
			type: "history",
			blocks: [{ blockId: "b1", text: "fixture prompt" }],
			before: "cursor-1",
		});
		await expect(
			backend.handle("report", {
				computerId: "computer-1",
				instanceId: "instance-1",
				report: "dashboard",
				range: "7d",
			}),
		).resolves.toMatchObject({ range: "7d", summary: { requests: 4 } });
		const reportRequest = relay.frames.findLast(
			frame => frame.type === "send" && (frame.payload as Frame)?.type === "report",
		)?.payload;
		expect(reportRequest).toMatchObject({ report: "dashboard", range: "7d" });
		expect(reportRequest).not.toHaveProperty("agent");
		await expect(backend.handle("setSessionOpen", { ...target, open: "true" })).rejects.toMatchObject({
			code: "invalid_request",
		});
		await backend.handle("setSessionOpen", { ...target, open: true });
		expect(events.findLast(event => event.event === "controlChanged")?.data.sessionOpen).toBe(true);
		await expect(backend.handle("newSession", target)).rejects.toMatchObject({ code: "explicit_grant_required" });
		await backend.handle("requestControl", { ...target, action: { kind: "send", text: "private text" } });
		await backend.handle("sendAction", {
			...target,
			action: { kind: "ask", askId: "ask-1", answers: { preference: ["one", "two"] } },
		});
		const askAction = relay.frames.find(
			frame =>
				frame.type === "send" &&
				(frame.payload as Frame)?.type === "action" &&
				((frame.payload as Frame)?.action as Frame)?.kind === "ask",
		)?.payload as Frame;
		expect(askAction).toMatchObject({
			sessionId: "session-1",
			action: { kind: "ask", askId: "ask-1", answers: { preference: ["one", "two"] } },
		});
		await backend.handle("decideControl", {
			...target,
			requestId: "request-1",
			decision: "allow_session",
		});
		await backend.handle("revokeControl", { ...target, grantId: "grant-1" });
		await backend.handle("setSessionOpen", { ...target, open: false });
		expect(events.findLast(event => event.event === "controlChanged")?.data.sessionOpen).toBe(false);
		const openRequests = relay.frames
			.filter(frame => frame.type === "send" && (frame.payload as Frame)?.type === "control_open")
			.map(frame => frame.payload as Frame);
		expect(openRequests).toMatchObject([
			{ open: true, sessionId: "session-1" },
			{ open: false, sessionId: "session-1" },
		]);
		backend.dispose();
	});

	test("uploads image chunks with the selected tuple and reads attachment chunks without control", async () => {
		const { relay, backend } = await startedFileViewerBackend();
		try {
			const target = {
				computerId: "computer-1",
				instanceId: "instance-1",
				sessionId: "session-1",
			};
			await backend.handle("selectRemoteSession", target);
			await backend.handle("subscribe", target);

			await expect(
				backend.handle("beginImageUpload", {
					...target,
					sessionId: "stale-session",
					mime: "image/png",
					size: 1,
				}),
			).rejects.toMatchObject({ code: "stale_selection" });
			await expect(
				backend.handle("beginImageUpload", {
					...target,
					mime: "image/png",
					size: 32 * 1024 * 1024 + 1,
				}),
			).rejects.toMatchObject({ code: "invalid_image" });

			const firstBytes = Buffer.alloc(128 * 1024, 0x5a);
			const finalBytes = Buffer.from([0x01, 0x02, 0x03]);
			const size = firstBytes.byteLength + finalBytes.byteLength;
			const begun = (await backend.handle("beginImageUpload", {
				...target,
				mime: "image/png",
				size,
				name: "fixture.png",
			})) as Frame;
			const transferId = String(begun.transferId);
			expect(begun).toEqual({ transferId, nextOffset: 0 });
			await expect(
				backend.handle("send", {
					...target,
					action: { kind: "send", text: "Describe this.", images: [{ transferId }] },
				}),
			).rejects.toMatchObject({ code: "image_incomplete" });
			await expect(
				backend.handle("sendImageChunk", {
					...target,
					transferId,
					offset: 0,
					data: Buffer.from([0x00]).toString("base64"),
				}),
			).rejects.toMatchObject({ code: "invalid_image_chunk" });
			await expect(
				backend.handle("sendImageChunk", {
					...target,
					transferId,
					offset: 0,
					data: firstBytes.toString("base64"),
				}),
			).resolves.toEqual({ transferId, nextOffset: firstBytes.byteLength });
			await expect(
				backend.handle("sendImageChunk", {
					...target,
					transferId,
					offset: firstBytes.byteLength,
					data: finalBytes.toString("base64"),
				}),
			).resolves.toEqual({ transferId, nextOffset: size });
			await expect(
				backend.handle("send", {
					...target,
					action: { kind: "send", text: "Describe this.", images: [{ transferId }] },
				}),
			).resolves.toMatchObject({ accepted: true });
			const routedImageAction = relay.frames.findLast(
				frame => frame.type === "send" && (frame.payload as Frame)?.type === "action",
			);
			expect(routedImageAction).toMatchObject({
				instanceId: target.instanceId,
				payload: {
					sessionId: target.sessionId,
					action: { kind: "send", text: "Describe this.", images: [{ transferId }] },
				},
			});
			const btwImage = (await backend.handle("beginImageUpload", {
				...target,
				mime: "image/png",
				size: 3,
			})) as Frame;
			await backend.handle("sendImageChunk", {
				...target,
				transferId: btwImage.transferId,
				offset: 0,
				data: Buffer.from([0x0a, 0x0b, 0x0c]).toString("base64"),
			});
			await expect(
				backend.handle("sendAction", {
					...target,
					action: {
						kind: "btw",
						operation: "ask",
						operationId: "image-question",
						question: "Describe this side image.",
						images: [{ transferId: btwImage.transferId }],
					},
				}),
			).resolves.toMatchObject({ accepted: true });
			const routedBtwImage = relay.frames.findLast(
				frame =>
					frame.type === "send" &&
					(frame.payload as Frame)?.type === "action" &&
					((frame.payload as Frame)?.action as Frame)?.kind === "btw",
			);
			expect(routedBtwImage).toMatchObject({
				instanceId: target.instanceId,
				payload: {
					sessionId: target.sessionId,
					action: {
						kind: "btw",
						operation: "ask",
						operationId: "image-question",
						question: "Describe this side image.",
						images: [{ transferId: btwImage.transferId }],
					},
				},
			});

			const cancelled = (await backend.handle("beginImageUpload", {
				...target,
				mime: "image/png",
				size: 1,
			})) as Frame;
			await expect(
				backend.handle("cancelImageUpload", { ...target, transferId: cancelled.transferId }),
			).resolves.toMatchObject({ accepted: true });

			const firstAttachment = (await backend.handle("readAttachmentChunk", {
				...target,
				attachmentId: "attachment-1",
				offset: 0,
			})) as Frame;
			expect(firstAttachment).toMatchObject({
				attachmentId: "attachment-1",
				mime: "image/png",
				size: relay.attachmentBytes.byteLength,
				offset: 0,
			});
			expect(Buffer.from(String(firstAttachment.data), "base64")).toEqual(
				Buffer.from(relay.attachmentBytes.subarray(0, 128 * 1024)),
			);
			const finalAttachment = (await backend.handle("readAttachmentChunk", {
				...target,
				attachmentId: "attachment-1",
				offset: 128 * 1024,
			})) as Frame;
			expect(Buffer.from(String(finalAttachment.data), "base64")).toEqual(
				Buffer.from(relay.attachmentBytes.subarray(128 * 1024)),
			);

			relay.attachmentAvailable = false;
			await expect(
				backend.handle("readAttachmentChunk", { ...target, attachmentId: "missing", offset: 0 }),
			).rejects.toMatchObject({ code: "attachment_unavailable" });

			const staged = (await backend.handle("beginImageUpload", {
				...target,
				mime: "image/png",
				size: 1,
			})) as Frame;
			await backend.handle("sendImageChunk", {
				...target,
				transferId: staged.transferId,
				offset: 0,
				data: Buffer.from([0x7f]).toString("base64"),
			});
			relay.setRights({ mode: "read" });
			await backend.handle("selectRemoteSession", target);
			await backend.handle("subscribe", target);
			const imageBeginsBeforeReadOnlyAttempt = relay.frames.filter(
				frame => frame.type === "send" && (frame.payload as Frame)?.type === "image_begin",
			).length;
			await expect(
				backend.handle("beginImageUpload", { ...target, mime: "image/png", size: 1 }),
			).rejects.toMatchObject({ code: "read_only" });
			await expect(
				backend.handle("send", {
					...target,
					action: { kind: "send", text: "read-only must not send", images: [{ transferId: staged.transferId }] },
				}),
			).rejects.toMatchObject({ code: "read_only" });
			expect(
				relay.frames.filter(frame => frame.type === "send" && (frame.payload as Frame)?.type === "image_begin"),
			).toHaveLength(imageBeginsBeforeReadOnlyAttempt);
			await expect(
				backend.handle("cancelImageUpload", { ...target, transferId: staged.transferId }),
			).resolves.toMatchObject({ accepted: true });
		} finally {
			backend.dispose();
		}
	});
});
