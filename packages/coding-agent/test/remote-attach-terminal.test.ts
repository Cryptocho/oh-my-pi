import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { ManagedTerminal } from "../src/remote/attach-terminal";
import { listenManagedTerminal, probeManagedTerminal, probeManagedTerminalStatus } from "../src/remote/attach-terminal";

const FRAME = {
	attach: 2,
	input: 3,
	resize: 4,
	detach: 5,
	accepted: 0x81,
	rejected: 0x82,
	output: 0x83,
	detached: 0x84,
	error: 0x86,
} as const;
const VERSION = 2;
const MAX_FRAME_BYTES = 1024 * 1024;

interface TestFrame {
	readonly type: number;
	readonly payload: Buffer;
}

class SocketFrameReader {
	#buffer: Buffer = Buffer.alloc(0);
	readonly #frames: TestFrame[] = [];
	readonly #waiters: Array<{
		resolve(frame: TestFrame): void;
		reject(error: Error): void;
	}> = [];
	#error: Error | undefined;

	constructor(socket: net.Socket) {
		socket.on("data", chunk => this.#push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		socket.on("error", error => this.#fail(error));
		socket.on("close", () => this.#fail(new Error("Test socket closed before the expected frame.")));
	}

	next(): Promise<TestFrame> {
		const frame = this.#frames.shift();
		if (frame) return Promise.resolve(frame);
		if (this.#error) return Promise.reject(this.#error);
		const deferred = Promise.withResolvers<TestFrame>();
		this.#waiters.push({ resolve: deferred.resolve, reject: deferred.reject });
		return deferred.promise;
	}

	#push(chunk: Buffer): void {
		this.#buffer = this.#buffer.byteLength === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
		let offset = 0;
		while (this.#buffer.byteLength - offset >= 4) {
			const length = this.#buffer.readUInt32BE(offset);
			if (length < 1 || length > MAX_FRAME_BYTES) {
				this.#fail(new Error("Invalid test frame size."));
				return;
			}
			const end = offset + 4 + length;
			if (end > this.#buffer.byteLength) break;
			const frame = {
				type: this.#buffer[offset + 4]!,
				payload: this.#buffer.subarray(offset + 5, end),
			};
			const waiter = this.#waiters.shift();
			if (waiter) waiter.resolve(frame);
			else this.#frames.push(frame);
			offset = end;
		}
		if (offset > 0) this.#buffer = this.#buffer.subarray(offset);
	}

	#fail(error: Error): void {
		if (this.#error) return;
		this.#error = error;
		for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
	}
}

function frame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
	const result = Buffer.allocUnsafe(5 + payload.byteLength);
	result.writeUInt32BE(payload.byteLength + 1, 0);
	result[4] = type;
	payload.copy(result, 5);
	return result;
}

function hello(columns = 80, rows = 24, env: Record<string, string> = { TERM: "xterm-256color" }): Buffer {
	return Buffer.from(JSON.stringify({ version: VERSION, columns, rows, env }), "utf8");
}

async function openWire(
	socketPath: string,
	env?: Record<string, string>,
): Promise<{
	socket: net.Socket;
	reader: SocketFrameReader;
	response: TestFrame;
}> {
	const socket = net.createConnection({ path: socketPath, allowHalfOpen: true });
	const reader = new SocketFrameReader(socket);
	const connected = Promise.withResolvers<void>();
	socket.once("connect", () => connected.resolve());
	socket.once("error", connected.reject);
	await connected.promise;
	socket.write(frame(FRAME.attach, hello(80, 24, env)));
	return { socket, reader, response: await reader.next() };
}

async function withPrivateRuntime(run: (root: string) => Promise<void>): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-managed-terminal-"));
	await fs.chmod(root, 0o700);
	try {
		await run(root);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

function closeOnAbort(terminal: ManagedTerminal): void {
	terminal.signal.addEventListener("abort", () => terminal.detach(), { once: true });
}

describe("managed terminal transport", () => {
	test("keeps probes independent of the exclusive slot and admits reconnect only after detach acknowledgement", async () => {
		await withPrivateRuntime(async root => {
			const socketPath = path.join(root, "terminal.sock");
			const aborting = Promise.withResolvers<void>();
			const allowRelease = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			let attached = 0;
			const listener = await listenManagedTerminal(socketPath, async terminal => {
				attached++;
				if (attached === 1) {
					terminal.signal.addEventListener(
						"abort",
						() => {
							aborting.resolve();
							void allowRelease.promise.then(() => {
								terminal.detach();
								released.resolve();
							});
						},
						{ once: true },
					);
				} else closeOnAbort(terminal);
			});
			try {
				const first = await openWire(socketPath);
				expect(first.response.type).toBe(FRAME.accepted);
				expect(await probeManagedTerminalStatus(socketPath)).toBe("alive");
				expect(await probeManagedTerminal(socketPath)).toBe(true);

				const whileBusy = await openWire(socketPath);
				expect(whileBusy.response.type).toBe(FRAME.rejected);
				whileBusy.socket.destroy();

				first.socket.destroy();
				await aborting.promise;
				const duringCleanup = await openWire(socketPath);
				expect(duringCleanup.response.type).toBe(FRAME.rejected);
				duringCleanup.socket.destroy();

				allowRelease.resolve();
				await released.promise;
				const second = await openWire(socketPath);
				expect(second.response.type).toBe(FRAME.accepted);
				expect(attached).toBe(2);
				second.socket.write(frame(FRAME.detach));
				second.socket.end();
			} finally {
				await listener.close();
			}
			expect(await probeManagedTerminal(socketPath)).toBe(false);
			expect(await probeManagedTerminalStatus(socketPath)).toBe("dead");
			await expect(fs.lstat(socketPath)).rejects.toThrow();
		});
	});

	test("waits for queued restore output to drain before acknowledging detach", async () => {
		await withPrivateRuntime(async root => {
			const socketPath = path.join(root, "terminal.sock");
			const allowOutput = Promise.withResolvers<void>();
			const outputQueued = Promise.withResolvers<void>();
			let active: ManagedTerminal | undefined;
			const listener = await listenManagedTerminal(socketPath, async terminal => {
				active = terminal;
				void allowOutput.promise.then(() => {
					terminal.driver.sink?.write("x".repeat(4 * 1024 * 1024));
					outputQueued.resolve();
				});
			});
			try {
				const client = await openWire(socketPath);
				expect(client.response.type).toBe(FRAME.accepted);
				client.socket.pause();
				allowOutput.resolve();
				await outputQueued.promise;
				active?.detach();

				client.socket.resume();
				let outputBytes = 0;
				while (true) {
					const next = await client.reader.next();
					if (next.type === FRAME.detached) break;
					expect(next.type).toBe(FRAME.output);
					outputBytes += next.payload.byteLength;
				}
				client.socket.end();
				expect(outputBytes).toBe(4 * 1024 * 1024);
			} finally {
				await listener.close();
			}
		});
	});

	test("forwards terminal input, resize, and output through the native client and restores raw mode on EOF", async () => {
		await withPrivateRuntime(async root => {
			const runtimeDir = path.join(root, "runtime");
			const configDir = path.join(root, "config");
			const cacheDir = path.join(root, "cache");
			const dataDir = path.join(root, "data");
			await fs.mkdir(runtimeDir, { mode: 0o700 });
			await fs.mkdir(configDir, { mode: 0o700 });
			await fs.mkdir(cacheDir, { mode: 0o700 });
			await fs.mkdir(dataDir, { mode: 0o700 });
			const socketPath = path.join(root, "terminal.sock");
			const receivedInput = Promise.withResolvers<string>();
			const receivedSize = Promise.withResolvers<{ columns: number; rows: number }>();
			const started = Promise.withResolvers<void>();
			const listener = await listenManagedTerminal(socketPath, async terminal => {
				terminal.driver.stdin?.on("data", chunk => receivedInput.resolve(Buffer.from(chunk).toString("utf8")));
				terminal.driver.stdout?.on("resize", () => {
					const stdout = terminal.driver.stdout;
					if (stdout) receivedSize.resolve({ columns: stdout.columns ?? 0, rows: stdout.rows ?? 0 });
				});
				closeOnAbort(terminal);
				terminal.driver.sink?.write("transport-ready\n");
				started.resolve();
			});
			const moduleUrl = new URL("../src/remote/attach-terminal.ts", import.meta.url).href;
			const source = `
import { connectManagedTerminal } from ${JSON.stringify(moduleUrl)};
let raw = false;
let columns = 80;
let rows = 24;
Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
Object.defineProperty(process.stdin, "isRaw", { configurable: true, get: () => raw });
Object.defineProperty(process.stdin, "setRawMode", { configurable: true, value: mode => { raw = mode; } });
Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
Object.defineProperty(process.stdout, "columns", { configurable: true, get: () => columns });
Object.defineProperty(process.stdout, "rows", { configurable: true, get: () => rows });
process.stdin.once("data", () => { columns = 91; rows = 31; process.emit("SIGWINCH"); });
try {
  await connectManagedTerminal(process.env.OMP_TEST_SOCKET);
  process.stdout.write("RAW_RESTORED=" + String(raw) + "\\n");
} catch (error) {
  process.stderr.write(String(error) + "\\n");
  process.exitCode = 1;
}
`;
			const childEnv: Record<string, string> = {
				HOME: root,
				PATH: Bun.env.PATH ?? "",
				LANG: Bun.env.LANG ?? "C.UTF-8",
				TERM: "xterm-256color",
				XDG_CONFIG_HOME: configDir,
				XDG_CACHE_HOME: cacheDir,
				XDG_DATA_HOME: dataDir,
				XDG_RUNTIME_DIR: runtimeDir,
				TMPDIR: root,
				OMP_TEST_SOCKET: socketPath,
			};
			const child = Bun.spawn([process.execPath, "-e", source], {
				cwd: process.cwd(),
				env: childEnv,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
			const outputText = new Response(child.stdout).text();
			const errorText = new Response(child.stderr).text();
			try {
				await started.promise;
				child.stdin.write(new TextEncoder().encode("terminal-input"));
				await child.stdin.end();
				expect(await receivedInput.promise).toBe("terminal-input");
				expect(await receivedSize.promise).toEqual({ columns: 91, rows: 31 });
				expect(await child.exited).toBe(0);
				expect(await outputText).toContain("transport-ready\n");
				expect(await outputText).toContain("RAW_RESTORED=false");
				expect(await errorText).toBe("");
			} finally {
				if (child.exitCode === null) child.kill();
				await child.exited;
				await listener.close();
			}
		});
	});

	test("uses the input driver’s actual recovery sequence after an output failure", async () => {
		await withPrivateRuntime(async root => {
			const runtimeDir = path.join(root, "runtime");
			const configDir = path.join(root, "config");
			await fs.mkdir(runtimeDir, { mode: 0o700 });
			await fs.mkdir(configDir, { mode: 0o700 });
			const socketPath = path.join(root, "terminal.sock");
			const started = Promise.withResolvers<void>();
			const overflowFinished = Promise.withResolvers<boolean>();
			const listener = await listenManagedTerminal(socketPath, async terminal => {
				closeOnAbort(terminal);
				const input = terminal.driver.input?.({
					write: data => terminal.driver.sink?.write(data),
				});
				if (!input) throw new Error("Terminal input factory is missing.");
				await input.start();
				input.setTitle("managed recovery test");
				input.setCursorShape("bar");
				await terminal.driver.sink?.flush();
				started.resolve();
				let threw = false;
				try {
					terminal.driver.sink?.write("x".repeat(9 * 1024 * 1024));
				} catch {
					threw = true;
				}
				overflowFinished.resolve(threw);
			});
			const moduleUrl = new URL("../src/remote/attach-terminal.ts", import.meta.url).href;
			const source = `
import { connectManagedTerminal } from ${JSON.stringify(moduleUrl)};
let raw = false;
Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
Object.defineProperty(process.stdin, "isRaw", { configurable: true, get: () => raw });
Object.defineProperty(process.stdin, "setRawMode", { configurable: true, value: mode => { raw = mode; } });
Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
Object.defineProperty(process.stdout, "columns", { configurable: true, value: 80 });
Object.defineProperty(process.stdout, "rows", { configurable: true, value: 24 });
try {
  await connectManagedTerminal(process.env.OMP_TEST_SOCKET);
  process.stdout.write("RAW_RESTORED=" + String(raw) + "\\n");
} catch (error) {
  process.stderr.write(String(error) + "\\n");
  process.exitCode = 1;
}
`;
			const child = Bun.spawn([process.execPath, "-e", source], {
				cwd: process.cwd(),
				env: {
					HOME: root,
					PATH: Bun.env.PATH ?? "",
					LANG: Bun.env.LANG ?? "C.UTF-8",
					TERM: "xterm-256color",
					XDG_CONFIG_HOME: configDir,
					XDG_RUNTIME_DIR: runtimeDir,
					TMPDIR: root,
					OMP_TEST_SOCKET: socketPath,
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
			const outputText = new Response(child.stdout).text();
			const errorText = new Response(child.stderr).text();
			try {
				await started.promise;
				expect(await overflowFinished.promise).toBe(false);
				child.stdin.end();
				expect(await child.exited).toBe(0);
				const output = await outputText;
				expect(output).toContain("\u001b[23;0t");
				expect(output).toContain("\u001b[0 q");
				expect(output).not.toContain("\u001b[<u");
				expect(output).toContain("RAW_RESTORED=false");
				expect(await errorText).toBe("");
			} finally {
				if (child.exitCode === null) child.kill();
				await child.exited;
				await listener.close();
			}
		});
	});

	test("rejects unsafe runtime directories and terminal environment fields", async () => {
		await withPrivateRuntime(async root => {
			const unsafeDir = path.join(root, "shared");
			await fs.mkdir(unsafeDir, { mode: 0o755 });
			await fs.chmod(unsafeDir, 0o755);
			await expect(listenManagedTerminal(path.join(unsafeDir, "terminal.sock"), async () => {})).rejects.toThrow(
				"must be private",
			);

			const socketPath = path.join(root, "terminal.sock");
			let attachCount = 0;
			const listener = await listenManagedTerminal(socketPath, async () => {
				attachCount++;
			});
			try {
				const stat = await fs.lstat(socketPath);
				expect(stat.isSocket()).toBe(true);
				expect(stat.mode & 0o777).toBe(0o600);
				const unsafe = await openWire(socketPath, { TERM: "xterm-256color", HOME: "/other-user" });
				expect(unsafe.response.type).toBe(FRAME.rejected);
				unsafe.socket.destroy();
				expect(attachCount).toBe(0);

				const oversized = net.createConnection({ path: socketPath });
				const reader = new SocketFrameReader(oversized);
				const connected = Promise.withResolvers<void>();
				oversized.once("connect", () => connected.resolve());
				await connected.promise;
				const header = Buffer.alloc(4);
				header.writeUInt32BE(MAX_FRAME_BYTES + 1, 0);
				oversized.write(header);
				await expect(reader.next()).resolves.toEqual(expect.objectContaining({ type: FRAME.rejected }));
				expect(attachCount).toBe(0);
				oversized.destroy();
			} finally {
				await listener.close();
			}
		});
	});

	test("treats a responsive socket with an unknown protocol as uncertain, not dead", async () => {
		await withPrivateRuntime(async root => {
			const socketPath = path.join(root, "other.sock");
			const server = net.createServer(socket => {
				socket.on("data", () => socket.end(frame(0x85, Buffer.from([VERSION + 1]))));
			});
			const listening = Promise.withResolvers<void>();
			server.listen({ path: socketPath }, () => listening.resolve());
			await listening.promise;
			try {
				await fs.chmod(socketPath, 0o600);
				expect(await probeManagedTerminalStatus(socketPath)).toBe("unknown");
			} finally {
				const closed = Promise.withResolvers<void>();
				server.close(() => closed.resolve());
				await closed.promise;
				await fs.rm(socketPath, { force: true });
			}
		});
	});

	test("reports startup rejection with ERROR, not DETACHED, and releases the attach slot", async () => {
		await withPrivateRuntime(async root => {
			const socketPath = path.join(root, "terminal.sock");
			let attached = 0;
			const listener = await listenManagedTerminal(socketPath, async terminal => {
				attached++;
				if (attached === 1) throw new Error("startup failed");
				closeOnAbort(terminal);
			});
			try {
				const failed = await openWire(socketPath);
				expect(failed.response.type).toBe(FRAME.accepted);
				expect((await failed.reader.next()).type).toBe(FRAME.error);
				failed.socket.end();
				await expect(failed.reader.next()).rejects.toThrow("Test socket closed");

				const reconnected = await openWire(socketPath);
				expect(reconnected.response.type).toBe(FRAME.accepted);
				expect(attached).toBe(2);
				reconnected.socket.write(frame(FRAME.detach));
				reconnected.socket.end();
			} finally {
				await listener.close();
			}
		});
	});
});
