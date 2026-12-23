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
	registerCount = 0;
	enabled = true;
	pairingCode = "00123456";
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
					name: "Owner",
					deviceId: "desktop-device",
					kind: "desktop",
					label: "Desktop",
					computer: { computerId: "computer-1", label: "Work", enabled: this.enabled },
				});
				break;
			case "register":
				this.registerCount++;
				this.instances.set(socket, String(frame.instanceId));
				socket.deliver({ v: 1, type: "ok", id: frame.id });
				break;
			case "set_enabled": {
				this.enabled = frame.enabled === true;
				const computer = { computerId: "computer-1", label: "Work", enabled: this.enabled };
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

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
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
