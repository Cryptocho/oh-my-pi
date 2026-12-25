import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import type { RemoteDesktopHost } from "../src/remote/protocol";
import { RemoteConnection } from "../src/remote/connection";
import { RemoteDesktopRuntime } from "../src/remote/runtime";
import { readRemoteConfig, writeRemoteConfig, type RemoteDesktopConfig } from "../src/remote/store";

interface RelayFrame {
	v: 1;
	type: string;
	[key: string]: unknown;
}

class FakeRelay {
	readonly sockets = new Set<FakeWebSocket>();
	readonly instances = new Map<FakeWebSocket, string>();
	readonly activationRequests: Array<{ socket: FakeWebSocket; frame: RelayFrame }> = [];
	readonly pendingRegistrations: Array<{ socket: FakeWebSocket; frame: RelayFrame }> = [];
	registerCount = 0;
	holdRegisterAcks = false;
	enabled = true;
	pairingCode = "00123456";
	pairBeginCount = 0;
	identityName: string | undefined;
	computer: { computerId: string; label: string; enabled: boolean } | undefined = {
		computerId: "computer-1",
		label: "Work",
		enabled: true,
	};
	#connectionId = 0;

	add(socket: FakeWebSocket): void {
		this.sockets.add(socket);
	}

	remove(socket: FakeWebSocket): void {
		this.sockets.delete(socket);
		this.instances.delete(socket);
	}

	receive(socket: FakeWebSocket, raw: string): void {
		const frame = JSON.parse(raw) as RelayFrame;
		switch (frame.type) {
			case "activate":
				this.activationRequests.push({ socket, frame });
				if (!this.identityName && typeof frame.name !== "string") {
					socket.deliver({ v: 1, type: "error", id: frame.id, code: "name_required", message: "Name required" });
					break;
				}
				this.identityName ??= String(frame.name);
				socket.deliver({
					v: 1,
					type: "activated",
					id: frame.id,
					credential: "fixture-device-credential",
				});
				break;
			case "auth":
				socket.deliver({
					v: 1,
					type: "authenticated",
					id: frame.id,
					connectionId: `connection-${++this.#connectionId}`,
					identityId: "owner",
					name: this.identityName ?? "Owner",
					deviceId: "desktop-device",
					kind: "desktop",
					label: "Desktop",
					...(this.computer ? { computer: { ...this.computer, enabled: this.enabled } } : {}),
				});
				break;
			case "register":
				this.registerCount++;
				if (this.holdRegisterAcks) {
					this.pendingRegistrations.push({ socket, frame });
				} else {
					this.acknowledgeRegistration(socket, frame);
				}
				break;
			case "set_enabled": {
				this.enabled = frame.enabled === true;
				const computer = { computerId: "computer-1", label: "Work", enabled: this.enabled };
				this.computer = computer;
				socket.deliver({ v: 1, type: "computer", id: frame.id, computer });
				for (const connected of this.sockets) {
					if (connected !== socket) connected.deliver({ v: 1, type: "computer", computer });
				}
				break;
			}
			case "devices_get":
				socket.deliver({
					v: 1,
					type: "devices",
					id: frame.id,
					devices: [{ deviceId: "desktop-device", kind: "desktop", label: "Desktop", createdAt: 1 }],
				});
				break;
			case "pair_begin":
				this.pairBeginCount++;
				socket.deliver({
					v: 1,
					type: "pair_challenge",
					id: frame.id,
					code: this.pairingCode,
					expiresAt: Date.now() + 300_000,
				});
				break;
			case "status":
			case "notify":
				break;
			default:
				throw new Error(`Unexpected fake relay request: ${frame.type}`);
		}
	}

	acknowledgeRegistrations(): void {
		for (const registration of this.pendingRegistrations.splice(0)) {
			this.acknowledgeRegistration(registration.socket, registration.frame);
		}
	}

	acknowledgeRegistration(socket: FakeWebSocket, frame: RelayFrame): void {
		this.instances.set(socket, String(frame.instanceId));
		socket.deliver({ v: 1, type: "ok", id: frame.id });
	}

	confirmPairing(): void {
		this.computer = { computerId: "computer-1", label: "Work", enabled: true };
		this.enabled = true;
		for (const socket of this.sockets) {
			socket.deliver({ v: 1, type: "paired", computer: this.computer });
		}
	}

	renameIdentity(name: string): void {
		this.identityName = name;
		for (const socket of this.sockets) {
			socket.deliver({ v: 1, type: "identity_updated", identityId: "owner", name });
		}
	}
}

class FakeWebSocket extends EventTarget {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	readyState = FakeWebSocket.CONNECTING;
	readonly #relay: FakeRelay;

	constructor(_url: string, relay: FakeRelay) {
		super();
		this.#relay = relay;
		this.#relay.add(this);
		queueMicrotask(() => {
			if (this.readyState !== FakeWebSocket.CONNECTING) return;
			this.readyState = FakeWebSocket.OPEN;
			this.dispatchEvent(new Event("open"));
		});
	}

	send(data: string): void {
		if (this.readyState !== FakeWebSocket.OPEN) throw new Error("fake socket is closed");
		this.#relay.receive(this, data);
	}

	close(): void {
		if (this.readyState === FakeWebSocket.CLOSED) return;
		this.readyState = FakeWebSocket.CLOSED;
		this.#relay.remove(this);
		this.dispatchEvent(new Event("close"));
	}

	deliver(frame: RelayFrame): void {
		if (this.readyState !== FakeWebSocket.OPEN) return;
		this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(frame) }));
	}
}

const originalWebSocket = globalThis.WebSocket;

function useFakeWebSocket(relay: FakeRelay): void {
	Reflect.set(
		globalThis,
		"WebSocket",
		class extends FakeWebSocket {
			constructor(url: string) {
				super(url, relay);
			}
		},
	);
}

function host(sessionId: string): RemoteDesktopHost {
	return {
		getSessionId: () => sessionId,
		getStatus: () => ({ sessionId, project: "fixture", title: "fixture", state: "idle" }),
		getSnapshot: () => ({ blocks: [], agents: [], todos: [] }),
		subscribe: () => () => {},
		applyAction: async () => {},
		createSession: async () => sessionId,
	};
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for fake relay state.");
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

describe("remote runtime coordinates already-running instances", () => {
	afterEach(() => {
		Reflect.set(globalThis, "WebSocket", originalWebSocket);
	});

	test("keeps an eight-digit pairing code as a string, including leading zeroes", async () => {
		const relay = new FakeRelay();
		useFakeWebSocket(relay);
		const connection = new RemoteConnection("127.0.0.1");
		try {
			await connection.open();
			const challenge = await connection.pairBegin("Desktop");
			expect(challenge.code).toBe("00123456");
			expect(challenge.code).toHaveLength(8);
		} finally {
			connection.close();
		}
	});

	test("does not access platform credentials when a configured computer is disabled", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-disabled-"));
		const getSecret = spyOn(Bun.secrets, "get").mockResolvedValue(null);
		const runtime = new RemoteDesktopRuntime({ agentDir, host: host("session-disabled") });
		try {
			await writeRemoteConfig(agentDir, {
				address: "127.0.0.1",
				identityId: "owner",
				deviceId: "desktop-device",
				name: "Owner",
				label: "Desktop",
				enabled: false,
				credentialStorage: "platform",
			});
			await runtime.start();
			expect(runtime.isConnected).toBe(false);
			expect(getSecret).not.toHaveBeenCalled();
		} finally {
			runtime.dispose();
			getSecret.mockRestore();
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("requires explicit fallback consent before activation when platform storage is unavailable", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-setup-"));
		const relay = new FakeRelay();
		useFakeWebSocket(relay);
		const runtime = new RemoteDesktopRuntime({ agentDir, host: host("session-setup") });
		try {
			await expect(
				runtime.setup({
					address: "127.0.0.1",
					code: "fixture-activation-code",
					name: "Owner",
					label: "Desktop",
				}),
			).rejects.toThrow("explicitly approve the restricted file fallback");
			expect(relay.sockets.size).toBe(0);
			const result = await runtime.setup({
				address: "127.0.0.1",
				code: "fixture-activation-code",
				name: "Owner",
				label: "Desktop",
				allowFileFallback: true,
			});
			expect(result.credentialStorage).toBe("file");
			const config = await readRemoteConfig(agentDir);
			expect(config).toMatchObject({
				credentialStorage: "file",
				credential: "fixture-device-credential",
			});
			expect((await fs.stat(path.join(agentDir, "remote"))).mode & 0o777).toBe(0o700);
			expect((await fs.stat(path.join(agentDir, "remote", "desktop.json"))).mode & 0o777).toBe(0o600);
		} finally {
			runtime.dispose();
			Reflect.set(globalThis, "WebSocket", originalWebSocket);
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("asks for a new identity name only when required, waits for phone confirmation, then reuses the desktop credential", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-first-pc-"));
		const relay = new FakeRelay();
		relay.computer = undefined;
		useFakeWebSocket(relay);
		let runtime = new RemoteDesktopRuntime({ agentDir, host: host("session-first-pc") });
		try {
			let namePromptCount = 0;
			const result = await runtime.setup({
				address: "127.0.0.1",
				code: "fixture-activation-code",
				label: "Desktop",
				allowFileFallback: true,
				requestName: async () => {
					namePromptCount++;
					return "Owner";
				},
			});
			expect(result.pairing?.code).toBe("00123456");
			expect(namePromptCount).toBe(1);
			expect(relay.activationRequests).toHaveLength(2);
			expect(relay.activationRequests[0]?.frame).not.toHaveProperty("name");
			expect(relay.activationRequests[1]?.frame).toMatchObject({ name: "Owner" });
			expect(relay.activationRequests[0]?.socket).toBe(relay.activationRequests[1]?.socket);
			expect(runtime.isPaired).toBe(false);
			expect(runtime.isEnabled).toBe(false);
			expect(relay.pairBeginCount).toBe(1);
			expect(relay.registerCount).toBe(0);
			expect((await readRemoteConfig(agentDir))?.computer).toBeUndefined();

			relay.confirmPairing();
			await waitFor(() => runtime.isPaired && runtime.isEnabled && relay.registerCount === 1);
			expect((await readRemoteConfig(agentDir))?.computer).toMatchObject({
				computerId: "computer-1",
				enabled: true,
			});

			runtime.dispose();
			runtime = new RemoteDesktopRuntime({ agentDir, host: host("session-reused-pc") });
			await runtime.start();
			await waitFor(() => runtime.isConnected && relay.registerCount === 2);
			expect(relay.activationRequests).toHaveLength(2);
			expect(namePromptCount).toBe(1);
			expect(relay.pairBeginCount).toBe(1);
		} finally {
			runtime.dispose();
			Reflect.set(globalThis, "WebSocket", originalWebSocket);
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("uses the server's canonical name for later activations without prompting", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-existing-identity-"));
		const relay = new FakeRelay();
		relay.identityName = "Canonical owner";
		useFakeWebSocket(relay);
		const runtime = new RemoteDesktopRuntime({ agentDir, host: host("session-existing-identity") });
		try {
			let namePromptCount = 0;
			await runtime.setup({
				address: "127.0.0.1",
				code: "fixture-activation-code",
				label: "Desktop",
				allowFileFallback: true,
				requestName: async () => {
					namePromptCount++;
					return "Wrong replacement";
				},
			});
			expect(namePromptCount).toBe(0);
			expect(relay.activationRequests).toHaveLength(1);
			expect(relay.activationRequests[0]?.frame).not.toHaveProperty("name");
			expect((await readRemoteConfig(agentDir))?.name).toBe("Canonical owner");
		} finally {
			runtime.dispose();
			Reflect.set(globalThis, "WebSocket", originalWebSocket);
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("applies live identity updates without disconnecting the desktop controller", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-identity-update-"));
		const relay = new FakeRelay();
		relay.identityName = "Owner";
		useFakeWebSocket(relay);
		const statuses: string[] = [];
		const runtime = new RemoteDesktopRuntime({
			agentDir,
			host: host("session-identity-update"),
			onStatus: message => statuses.push(message),
		});
		try {
			await writeRemoteConfig(agentDir, {
				address: "127.0.0.1",
				identityId: "owner",
				deviceId: "desktop-device",
				name: "Owner",
				label: "Desktop",
				computer: { computerId: "computer-1", label: "Work", enabled: true },
				enabled: true,
				credentialStorage: "file",
				credential: "fixture-credential",
			});
			await runtime.start();
			await waitFor(() => relay.registerCount === 1);
			relay.renameIdentity("cryptocho");
			await waitFor(async () => (await readRemoteConfig(agentDir))?.name === "cryptocho");
			expect(runtime.identityName).toBe("cryptocho");
			expect(runtime.isConnected).toBe(true);
			expect(relay.registerCount).toBe(1);
			expect(statuses).toContain("Remote 身份名称已更新为「cryptocho」。");
		} finally {
			runtime.dispose();
			Reflect.set(globalThis, "WebSocket", originalWebSocket);
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("registers an already-running session when remote host config is created after startup", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-config-created-"));
		const relay = new FakeRelay();
		relay.identityName = "Owner";
		useFakeWebSocket(relay);
		const runtime = new RemoteDesktopRuntime({ agentDir, host: host("session-already-running") });
		try {
			await runtime.start();
			expect(runtime.isConnected).toBe(false);
			await writeRemoteConfig(agentDir, {
				address: "127.0.0.1",
				identityId: "owner",
				deviceId: "desktop-device",
				name: "Owner",
				label: "Desktop",
				computer: { computerId: "computer-1", label: "Work", enabled: true },
				enabled: true,
				credentialStorage: "file",
				credential: "fixture-credential",
			});
			await waitFor(() => relay.registerCount === 1 && runtime.isConnected);
			expect(runtime.getControlOpen("session-already-running")).toBe(false);
			expect(runtime.getControlRequests("session-already-running")).toEqual([]);
		} finally {
			runtime.dispose();
			Reflect.set(globalThis, "WebSocket", originalWebSocket);
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("exposes current-session open control state through an already-running host runtime", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-session-open-"));
		const relay = new FakeRelay();
		relay.identityName = "Owner";
		useFakeWebSocket(relay);
		const states: Array<{ sessionId: string; open: boolean }> = [];
		const requestStates: string[][] = [];
		const runtime = new RemoteDesktopRuntime({
			agentDir,
			host: {
				...host("session-open"),
				onControlOpenChanged: (sessionId, open) => states.push({ sessionId, open }),
				onControlStateChanged: requests => requestStates.push(requests.map(request => request.requestId)),
			},
		});
		try {
			await writeRemoteConfig(agentDir, {
				address: "127.0.0.1",
				identityId: "owner",
				deviceId: "desktop-device",
				name: "Owner",
				label: "Desktop",
				computer: { computerId: "computer-1", label: "Work", enabled: true },
				enabled: true,
				credentialStorage: "file",
				credential: "fixture-credential",
			});
			await runtime.start();
			await waitFor(() => relay.registerCount === 1);

			expect(runtime.getControlOpen("session-open")).toBe(false);
			expect(runtime.getControlRequests("session-open")).toEqual([]);
			expect(runtime.getControlOpen("other-session")).toBeUndefined();
			expect(runtime.setControlOpen("other-session", true)).toBeUndefined();
			const hostSocket = [...relay.sockets][0];
			expect(hostSocket).toBeDefined();
			const guest = {
				connectionId: "guest-connection",
				identityId: "guest",
				deviceId: "guest-device",
				name: "Guest",
			};
			hostSocket!.deliver({
				v: 1,
				type: "request",
				from: guest,
				payload: { type: "subscribe", id: "guest-subscribe", sessionId: "session-open" },
			});
			hostSocket!.deliver({
				v: 1,
				type: "request",
				from: guest,
				payload: {
					type: "control_request",
					id: "manual-request",
					sessionId: "session-open",
					action: "send",
				},
			});
			await waitFor(() => runtime.getControlRequests("session-open")?.length === 1);
			expect(runtime.getControlRequests("session-open")).toMatchObject([{ requestId: "manual-request" }]);
			expect(requestStates.at(-1)).toEqual(["manual-request"]);
			expect(
				runtime.decideControlRequestForSession("other-session", "manual-request", "allow_session"),
			).toBeUndefined();
			expect(runtime.decideControlRequestForSession("session-open", "manual-request", "allow_session")).toBe(true);
			expect(runtime.getControlRequests("session-open")).toEqual([]);
			expect(requestStates.at(-1)).toEqual([]);
			expect(runtime.setControlOpen("session-open", true)).toBe(true);
			expect(runtime.getControlOpen("session-open")).toBe(true);
			expect(states).toEqual([
				{ sessionId: "session-open", open: false },
				{ sessionId: "session-open", open: true },
			]);
		} finally {
			runtime.dispose();
			Reflect.set(globalThis, "WebSocket", originalWebSocket);
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("waits for the relay registration ACK for the exact managed session", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-registration-ack-"));
		const relay = new FakeRelay();
		relay.holdRegisterAcks = true;
		useFakeWebSocket(relay);
		const runtime = new RemoteDesktopRuntime({ agentDir, host: host("session-managed") });
		try {
			await writeRemoteConfig(agentDir, {
				address: "127.0.0.1",
				identityId: "owner",
				deviceId: "desktop-device",
				name: "Owner",
				label: "Desktop",
				computer: { computerId: "computer-1", label: "Work", enabled: true },
				enabled: true,
				credentialStorage: "file",
				credential: "fixture-credential",
			});
			await runtime.start();
			await waitFor(() => relay.pendingRegistrations.length === 1);

			let resolved = false;
			const registered = runtime.waitUntilRegistered("session-managed").then(() => {
				resolved = true;
			});
			await new Promise(resolve => setTimeout(resolve, 5));
			expect(resolved).toBe(false);
			await expect(runtime.waitUntilRegistered("another-session")).rejects.toThrow("does not match");

			relay.acknowledgeRegistrations();
			await registered;
			expect(resolved).toBe(true);
			await expect(runtime.waitUntilRegistered("session-managed")).resolves.toBeUndefined();
		} finally {
			runtime.dispose();
			Reflect.set(globalThis, "WebSocket", originalWebSocket);
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("rejects a registration wait when the transport is lost", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-registration-loss-"));
		const relay = new FakeRelay();
		relay.holdRegisterAcks = true;
		useFakeWebSocket(relay);
		const runtime = new RemoteDesktopRuntime({ agentDir, host: host("session-loss") });
		try {
			await writeRemoteConfig(agentDir, {
				address: "127.0.0.1",
				identityId: "owner",
				deviceId: "desktop-device",
				name: "Owner",
				label: "Desktop",
				computer: { computerId: "computer-1", label: "Work", enabled: true },
				enabled: true,
				credentialStorage: "file",
				credential: "fixture-credential",
			});
			await runtime.start();
			await waitFor(() => relay.pendingRegistrations.length === 1);
			const registered = runtime.waitUntilRegistered("session-loss");
			const socket = [...relay.sockets][0]!;
			socket.close();
			await expect(registered).rejects.toThrow("disconnected");
		} finally {
			runtime.dispose();
			Reflect.set(globalThis, "WebSocket", originalWebSocket);
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("rejects and clears registration waits on timeout and runtime disposal", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-registration-timeout-"));
		const relay = new FakeRelay();
		relay.holdRegisterAcks = true;
		useFakeWebSocket(relay);
		const runtime = new RemoteDesktopRuntime({ agentDir, host: host("session-timeout") });
		try {
			await writeRemoteConfig(agentDir, {
				address: "127.0.0.1",
				identityId: "owner",
				deviceId: "desktop-device",
				name: "Owner",
				label: "Desktop",
				computer: { computerId: "computer-1", label: "Work", enabled: true },
				enabled: true,
				credentialStorage: "file",
				credential: "fixture-credential",
			});
			await runtime.start();
			await waitFor(() => relay.pendingRegistrations.length === 1);
			await expect(runtime.waitUntilRegistered("session-timeout", { timeoutMs: 10 })).rejects.toThrow("Timed out");

			const disposedWait = runtime.waitUntilRegistered("session-timeout");
			runtime.dispose();
			await expect(disposedWait).rejects.toThrow("disposed");
		} finally {
			runtime.dispose();
			Reflect.set(globalThis, "WebSocket", originalWebSocket);
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("one computer toggle disconnects every live TUI and re-registers them after re-enable", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-runtime-"));
		const relay = new FakeRelay();
		useFakeWebSocket(relay);
		const config: RemoteDesktopConfig = {
			address: "127.0.0.1",
			identityId: "owner",
			deviceId: "desktop-device",
			name: "Owner",
			label: "Desktop",
			computer: { computerId: "computer-1", label: "Work", enabled: true },
			enabled: true,
			credentialStorage: "file",
			credential: "fixture-credential",
		};
		const first = new RemoteDesktopRuntime({ agentDir, host: host("session-a") });
		const second = new RemoteDesktopRuntime({ agentDir, host: host("session-b") });
		try {
			await writeRemoteConfig(agentDir, config);
			await Promise.all([first.start(), second.start()]);
			await waitFor(() => relay.instances.size === 2);
			expect(relay.registerCount).toBe(2);

			await first.setEnabled(false);
			await waitFor(() => relay.instances.size === 0 && !second.isConnected);
			expect((await readRemoteConfig(agentDir))?.enabled).toBe(false);

			await first.setEnabled(true);
			await waitFor(() => relay.instances.size === 2);
			expect(relay.registerCount).toBe(4);
			expect((await readRemoteConfig(agentDir))?.enabled).toBe(true);
		} finally {
			first.dispose();
			second.dispose();
			Reflect.set(globalThis, "WebSocket", originalWebSocket);
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});
});
