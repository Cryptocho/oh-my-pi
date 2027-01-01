import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type { TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import { createProcessInput } from "@oh-my-pi/pi-tui/driver/process/index";
import type { ProcessEvents, TtyInput, TtyOutput } from "@oh-my-pi/pi-tui/driver/process/index";
import type { OutputSink } from "@oh-my-pi/pi-tui/driver/output/writer";

/** One local terminal attached to a managed interactive session. */
export type ManagedTerminal = {
	readonly driver: TerminalDriverOptions;
	/** Aborted when the local peer disappears or asks to detach. */
	readonly signal: AbortSignal;
	/** Acknowledge that the caller has stopped its shell and release this connection slot. */
	detach(): void;
};

export interface ManagedTerminalListener {
	close(): Promise<void>;
}

type TerminalEnvironment = Readonly<Record<string, string>>;
type WireFrame = (type: number, payload: Buffer) => void;

const PROTOCOL_VERSION = 2;
const FRAME_HEADER_BYTES = 4;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_BUFFERED_BYTES = MAX_FRAME_BYTES * 2;
const MAX_HANDSHAKE_BYTES = 8 * 1024;
const MAX_ENV_VALUE_BYTES = 1024;
const MAX_OUTPUT_BACKLOG_BYTES = 8 * 1024 * 1024;
const OUTPUT_CHUNK_BYTES = 64 * 1024;
const HANDSHAKE_TIMEOUT_MS = 5000;
const CLIENT_READY_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 1000;
const RELEASE_TIMEOUT_MS = 3000;
const MAX_CONNECTIONS = 16;
const MAX_COLUMNS = 1000;
const MAX_ROWS = 1000;

const FRAME = {
	probe: 1,
	attach: 2,
	input: 3,
	resize: 4,
	detach: 5,
	accepted: 0x81,
	rejected: 0x82,
	output: 0x83,
	detached: 0x84,
	probeOk: 0x85,
	error: 0x86,
	outputState: 0x87,
} as const;

export const MANAGED_TERMINAL_ENV_KEYS = [
	"TERM",
	"COLORTERM",
	"TERM_PROGRAM",
	"TERM_PROGRAM_VERSION",
	"TERM_PROGRAM_BUILD",
	"TERM_FEATURES",
	"WT_SESSION",
	"KITTY_WINDOW_ID",
	"WEZTERM_PANE",
	"TMUX",
	"STY",
	"ZELLIJ",
	"CMUX_WORKSPACE_ID",
	"CMUX_SURFACE_ID",
	"CMUX_REMOTE_TRANSPORT",
	"WMUX",
	"WMUX_SURFACE_ID",
	"HERDR_ENV",
	"HERDR_PANE_ID",
	"HERDR_TAB_ID",
	"HERDR_WORKSPACE_ID",
	"ORCA_PANE_KEY",
	"ORCA_WORKTREE_ID",
	"LC_ALL",
	"LC_CTYPE",
	"LANG",
] as const;
const TERMINAL_ENV_KEY_SET = new Set<string>(MANAGED_TERMINAL_ENV_KEYS);

export type ManagedTerminalProbeResult = "alive" | "dead" | "unknown";

function socketPathOf(value: string): string {
	if (value.length === 0) throw new Error("Managed terminal socket path is empty.");
	if (value.includes("\u0000")) throw new Error("Managed terminal socket path contains a null byte.");
	const resolved = path.resolve(value);
	if (Buffer.byteLength(resolved, "utf8") > 100)
		throw new Error("Managed terminal socket path is too long for a Unix socket.");
	return resolved;
}

async function validatePrivateParent(socketPath: string): Promise<void> {
	const parent = await fs.lstat(path.dirname(socketPath));
	if (!parent.isDirectory() || parent.isSymbolicLink()) {
		throw new Error("Managed terminal socket parent must be a real directory.");
	}
	const uid = process.getuid?.();
	if (uid !== undefined && parent.uid !== uid) {
		throw new Error("Managed terminal socket parent is owned by another user.");
	}
	if ((parent.mode & 0o077) !== 0) {
		throw new Error("Managed terminal socket parent must be private (mode 0700).");
	}
}

async function validatePrivateSocket(socketPath: string): Promise<void> {
	await validatePrivateParent(socketPath);
	const socket = await fs.lstat(socketPath);
	const uid = process.getuid?.();
	if (!socket.isSocket() || (uid !== undefined && socket.uid !== uid) || (socket.mode & 0o077) !== 0) {
		throw new Error("Managed terminal endpoint must be a private Unix socket owned by this user.");
	}
}

function encodeFrame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
	const length = payload.byteLength + 1;
	if (length > MAX_FRAME_BYTES) throw new Error("Managed terminal frame exceeds the size limit.");
	const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + length);
	frame.writeUInt32BE(length, 0);
	frame[FRAME_HEADER_BYTES] = type;
	payload.copy(frame, FRAME_HEADER_BYTES + 1);
	return frame;
}

class FrameDecoder {
	#buffer: Buffer = Buffer.alloc(0);
	readonly #onFrame: WireFrame;

	constructor(onFrame: WireFrame) {
		this.#onFrame = onFrame;
	}

	push(chunk: Buffer): void {
		if (this.#buffer.byteLength + chunk.byteLength > MAX_BUFFERED_BYTES) {
			throw new Error("Managed terminal receive buffer exceeded its limit.");
		}
		this.#buffer = this.#buffer.byteLength === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
		let offset = 0;
		while (this.#buffer.byteLength - offset >= FRAME_HEADER_BYTES) {
			const length = this.#buffer.readUInt32BE(offset);
			if (length < 1 || length > MAX_FRAME_BYTES) throw new Error("Invalid managed terminal frame size.");
			const end = offset + FRAME_HEADER_BYTES + length;
			if (end > this.#buffer.byteLength) break;
			this.#onFrame(
				this.#buffer[offset + FRAME_HEADER_BYTES]!,
				this.#buffer.subarray(offset + FRAME_HEADER_BYTES + 1, end),
			);
			offset = end;
		}
		if (offset > 0) this.#buffer = this.#buffer.subarray(offset);
	}
}

function safeTerminalEnvironment(source: NodeJS.ProcessEnv): TerminalEnvironment {
	const result: Record<string, string> = {};
	for (const key of MANAGED_TERMINAL_ENV_KEYS) {
		const value = source[key];
		if (value === undefined || value.length === 0 || Buffer.byteLength(value, "utf8") > MAX_ENV_VALUE_BYTES) continue;
		if (/[\u0000-\u001f\u007f]/u.test(value)) continue;
		result[key] = value;
	}
	return result;
}

function parseAttachHello(payload: Buffer): { columns: number; rows: number; env: TerminalEnvironment } {
	if (payload.byteLength > MAX_HANDSHAKE_BYTES) throw new Error("Managed terminal hello exceeds the size limit.");
	let value: unknown;
	try {
		value = JSON.parse(payload.toString("utf8"));
	} catch {
		throw new Error("Malformed managed terminal hello.");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("Malformed managed terminal hello.");
	}
	const hello = value as Record<string, unknown>;
	if (
		hello.version !== PROTOCOL_VERSION ||
		!Number.isInteger(hello.columns) ||
		!Number.isInteger(hello.rows) ||
		Number(hello.columns) < 1 ||
		Number(hello.columns) > MAX_COLUMNS ||
		Number(hello.rows) < 1 ||
		Number(hello.rows) > MAX_ROWS
	) {
		throw new Error("Unsupported managed terminal hello.");
	}
	if (typeof hello.env !== "object" || hello.env === null || Array.isArray(hello.env)) {
		throw new Error("Malformed managed terminal environment.");
	}
	const env: Record<string, string> = {};
	for (const [key, raw] of Object.entries(hello.env)) {
		if (!TERMINAL_ENV_KEY_SET.has(key) || typeof raw !== "string") {
			throw new Error("Managed terminal environment contains an unsupported key.");
		}
		if (
			raw.length === 0 ||
			Buffer.byteLength(raw, "utf8") > MAX_ENV_VALUE_BYTES ||
			/[\u0000-\u001f\u007f]/u.test(raw)
		) {
			throw new Error("Managed terminal environment value is invalid.");
		}
		env[key] = raw;
	}
	return { columns: Number(hello.columns), rows: Number(hello.rows), env };
}

function attachHello(columns: number, rows: number, env: TerminalEnvironment): Buffer {
	return Buffer.from(JSON.stringify({ version: PROTOCOL_VERSION, columns, rows, env }), "utf8");
}

function validResize(payload: Buffer): { columns: number; rows: number } | undefined {
	if (payload.byteLength !== 8) return undefined;
	const columns = payload.readUInt32BE(0);
	const rows = payload.readUInt32BE(4);
	if (columns < 1 || columns > MAX_COLUMNS || rows < 1 || rows > MAX_ROWS) return undefined;
	return { columns, rows };
}

class ManagedInput extends PassThrough implements TtyInput {
	readonly isTTY = true;
}

class ManagedOutput extends EventEmitter implements TtyOutput {
	columns: number;
	rows: number;

	constructor(columns: number, rows: number) {
		super();
		this.columns = columns;
		this.rows = rows;
	}

	resize(columns: number, rows: number): void {
		if (columns === this.columns && rows === this.rows) return;
		this.columns = columns;
		this.rows = rows;
		this.emit("resize");
	}
}

class ManagedProcessEvents extends EventEmitter implements ProcessEvents {
	#disposed = false;

	constructor() {
		super();
		process.on("exit", this.#onProcessExit);
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		process.off("exit", this.#onProcessExit);
	}

	readonly #onProcessExit = (): void => {
		this.emit("exit");
		this.dispose();
	};
}

class SocketOutputSink implements OutputSink {
	readonly #socket: net.Socket;
	readonly #pending: Buffer[] = [];
	readonly #flushWaiters: Array<{ resolve(): void }> = [];
	#pendingBytes = 0;
	#blocked = false;
	#closed = false;
	#nextRestoreSequence: string | undefined;

	constructor(socket: net.Socket) {
		this.#socket = socket;
		socket.on("drain", this.#onDrain);
		socket.on("close", this.#onClose);
		socket.on("error", this.#onError);
	}

	write(data: string): void {
		if (this.#closed) return;
		const byteLength = Buffer.byteLength(data, "utf8");
		const restoreSequence = this.#nextRestoreSequence;
		this.#nextRestoreSequence = undefined;
		if (restoreSequence !== undefined) {
			const restoreByteLength = Buffer.byteLength(restoreSequence, "utf8");
			if (byteLength + restoreByteLength + 8 > MAX_FRAME_BYTES - 1) {
				this.#fail();
				return;
			}
			const output = Buffer.from(data, "utf8");
			const restore = Buffer.from(restoreSequence, "utf8");
			const payload = Buffer.allocUnsafe(output.byteLength + restore.byteLength + 8);
			payload.writeUInt32BE(output.byteLength, 0);
			payload.writeUInt32BE(restore.byteLength, 4);
			output.copy(payload, 8);
			restore.copy(payload, 8 + output.byteLength);
			this.#enqueue(encodeFrame(FRAME.outputState, payload));
			return;
		}
		const frameCount = Math.ceil(byteLength / OUTPUT_CHUNK_BYTES);
		if (this.#pendingBytes + byteLength + frameCount * (FRAME_HEADER_BYTES + 1) > MAX_OUTPUT_BACKLOG_BYTES) {
			this.#fail();
			return;
		}
		const bytes = Buffer.from(data, "utf8");
		for (let offset = 0; offset < bytes.byteLength; offset += OUTPUT_CHUNK_BYTES) {
			const payload = bytes.subarray(offset, Math.min(offset + OUTPUT_CHUNK_BYTES, bytes.byteLength));
			this.#enqueue(encodeFrame(FRAME.output, payload));
		}
	}

	prepareRestoreSequence(sequence: string): void {
		if (!this.#closed) this.#nextRestoreSequence = sequence;
	}

	flush(): Promise<void> {
		if (this.#closed || this.#pendingBytes === 0) return Promise.resolve();
		const deferred = Promise.withResolvers<void>();
		this.#flushWaiters.push({ resolve: deferred.resolve });
		return deferred.promise;
	}

	disconnect(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#pending.length = 0;
		this.#pendingBytes = 0;
		this.#resolveWaiters();
		this.#removeListeners();
	}

	readonly #onDrain = (): void => {
		this.#blocked = false;
		while (!this.#blocked && this.#pending.length > 0) this.#writeFrame(this.#pending.shift()!);
		this.#resolveWaiters();
	};

	readonly #onClose = (): void => this.disconnect();

	readonly #onError = (): void => this.#fail();

	#writeFrame(frame: Buffer): void {
		if (this.#closed) return;
		try {
			const canContinue = this.#socket.write(frame, error => {
				this.#pendingBytes = Math.max(0, this.#pendingBytes - frame.byteLength);
				if (error) this.#fail();
				this.#resolveWaiters();
			});
			if (!canContinue) this.#blocked = true;
		} catch {
			this.#fail();
		}
	}

	#fail(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#pending.length = 0;
		this.#pendingBytes = 0;
		this.#resolveWaiters();
		this.#removeListeners();
		if (!this.#socket.destroyed) this.#socket.destroy();
	}

	#enqueue(frame: Buffer): void {
		if (this.#closed) return;
		if (this.#pendingBytes + frame.byteLength > MAX_OUTPUT_BACKLOG_BYTES) {
			this.#fail();
			return;
		}
		this.#pendingBytes += frame.byteLength;
		if (this.#blocked || this.#pending.length > 0) this.#pending.push(frame);
		else this.#writeFrame(frame);
	}

	#resolveWaiters(): void {
		if (this.#pendingBytes !== 0 || this.#pending.length !== 0) return;
		for (const waiter of this.#flushWaiters.splice(0)) waiter.resolve();
	}

	#removeListeners(): void {
		this.#socket.off("drain", this.#onDrain);
		this.#socket.off("close", this.#onClose);
		this.#socket.off("error", this.#onError);
	}
}

interface ServerAttachment {
	readonly socket: net.Socket;
	readonly controller: AbortController;
	readonly input: ManagedInput;
	readonly output: ManagedOutput;
	readonly events: ManagedProcessEvents;
	readonly sink: SocketOutputSink;
	startup: Promise<void>;
	readonly released: Promise<void>;
	readonly resolveReleased: () => void;
	readonly onRelease: () => void;
	clientDetaching: boolean;
	releasing: boolean;
	releasedSlot: boolean;
}

/** Bind the private Unix socket that serves the shared interactive runtime. */
export async function listenManagedTerminal(
	requestedPath: string,
	onAttach: (terminal: ManagedTerminal) => Promise<void>,
): Promise<ManagedTerminalListener> {
	const socketPath = socketPathOf(requestedPath);
	await validatePrivateParent(socketPath);
	try {
		await fs.lstat(socketPath);
		throw new Error("Managed terminal socket path already exists.");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}

	let closing = false;
	let active: ServerAttachment | undefined;
	const sockets = new Set<net.Socket>();
	const server = net.createServer({ allowHalfOpen: true }, socket => {
		if (closing || sockets.size >= MAX_CONNECTIONS) {
			socket.destroy();
			return;
		}
		sockets.add(socket);
		socket.setNoDelay(true);
		let attachment: ServerAttachment | undefined;
		let phase: "hello" | "probe" | "attached" | "closed" = "hello";
		const decoder = new FrameDecoder((type, payload) => {
			if (phase === "hello") {
				if (type === FRAME.probe) {
					if (payload.byteLength !== 1 || payload[0] !== PROTOCOL_VERSION) {
						rejectSocket(socket, "Unsupported managed terminal protocol.");
						phase = "closed";
						return;
					}
					phase = "probe";
					socket.end(encodeFrame(FRAME.probeOk, Buffer.from([PROTOCOL_VERSION])));
					return;
				}
				if (type !== FRAME.attach) {
					rejectSocket(socket, "Managed terminal attach must start with a hello.");
					phase = "closed";
					return;
				}
				let hello: { columns: number; rows: number; env: TerminalEnvironment };
				try {
					hello = parseAttachHello(payload);
				} catch (error) {
					rejectSocket(socket, error instanceof Error ? error.message : "Invalid managed terminal hello.");
					phase = "closed";
					return;
				}
				if (closing || active) {
					rejectSocket(socket, "A local terminal is already attached.");
					phase = "closed";
					return;
				}
				const input = new ManagedInput();
				const output = new ManagedOutput(hello.columns, hello.rows);
				const events = new ManagedProcessEvents();
				const sink = new SocketOutputSink(socket);
				const controller = new AbortController();
				const released = Promise.withResolvers<void>();
				const driverEnv: Record<string, string | undefined> = { ...Bun.env };
				for (const key of MANAGED_TERMINAL_ENV_KEYS) delete driverEnv[key];
				Object.assign(driverEnv, hello.env);
				const serverAttachment = {} as ServerAttachment;
				const terminal: ManagedTerminal = {
					driver: {
						stdin: input,
						stdout: output,
						events,
						sink,
						env: driverEnv,
						input: port => {
							let getRestoreSequence = (): string => "";
							const terminalInput = createProcessInput(
								{
									write: data => {
										const restoreSequence = getRestoreSequence();
										sink.prepareRestoreSequence(data === restoreSequence ? "" : restoreSequence);
										port.write(data);
									},
								},
								{ stdin: input, stdout: output, events, env: driverEnv },
							);
							getRestoreSequence = () => terminalInput.restoreSequence?.() ?? "";
							return terminalInput;
						},
					},
					signal: controller.signal,
					detach: () => releaseAttachment(serverAttachment, true),
				};
				Object.assign(serverAttachment, {
					socket,
					controller,
					input,
					output,
					events,
					sink,
					startup: Promise.resolve(),
					released: released.promise,
					resolveReleased: released.resolve,
					onRelease: () => {
						if (active === serverAttachment) active = undefined;
					},
					clientDetaching: false,
					releasing: false,
					releasedSlot: false,
				});
				attachment = serverAttachment;
				active = attachment;
				phase = "attached";
				socket.setTimeout(0);
				if (socket.destroyed || !socket.writable) {
					releaseAttachment(serverAttachment, false);
					return;
				}
				socket.write(encodeFrame(FRAME.accepted, Buffer.from([PROTOCOL_VERSION])));
				attachment.startup = Promise.resolve()
					.then(() => {
						if (terminal.signal.aborted) {
							releaseAttachment(serverAttachment, false);
							return;
						}
						return onAttach(terminal);
					})
					.catch(() => {
						const current = attachment;
						if (current && !current.releasedSlot) {
							if (!socket.destroyed && socket.writable) {
								socket.write(encodeFrame(FRAME.error, Buffer.from("Managed terminal attach failed.", "utf8")));
							}
							releaseAttachment(current, false);
						}
					});
				return;
			}
			if (phase === "probe") return;
			if (phase !== "attached" || !attachment || attachment.releasedSlot) return;
			if (type === FRAME.input) {
				if (attachment.clientDetaching) return;
				if (!attachment.input.write(payload)) {
					socket.pause();
					attachment.input.once("drain", () => socket.resume());
				}
				return;
			}
			if (type === FRAME.resize) {
				if (attachment.clientDetaching) return;
				const size = validResize(payload);
				if (!size) throw new Error("Invalid managed terminal resize.");
				attachment.output.resize(size.columns, size.rows);
				attachment.events.emit("SIGWINCH");
				return;
			}
			if (type === FRAME.detach && payload.byteLength === 0) {
				if (attachment.clientDetaching) return;
				attachment.clientDetaching = true;
				attachment.controller.abort("local terminal detached");
				return;
			}
			throw new Error("Unexpected managed terminal frame.");
		});
		const handshakeTimeout = setTimeout(() => {
			if (phase === "hello") {
				phase = "closed";
				rejectSocket(socket, "Managed terminal handshake timed out.");
			}
		}, HANDSHAKE_TIMEOUT_MS);
		socket.on("data", chunk => {
			try {
				decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			} catch (error) {
				phase = "closed";
				clearTimeout(handshakeTimeout);
				if (attachment && !attachment.releasedSlot) {
					attachment.controller.abort("invalid managed terminal frame");
					attachment.input.end();
					attachment.sink.disconnect();
				}
				rejectSocket(socket, error instanceof Error ? error.message : "Invalid managed terminal frame.");
			}
			if (phase !== "hello") clearTimeout(handshakeTimeout);
		});
		socket.on("end", () => {
			if (attachment && !attachment.releasedSlot && !attachment.clientDetaching) {
				attachment.sink.disconnect();
				attachment.controller.abort("local terminal closed its write side");
				attachment.input.end();
			}
		});
		socket.on("error", () => {
			if (attachment && !attachment.releasedSlot) disconnectAttachment(attachment, "local terminal socket failed");
		});
		socket.on("close", () => {
			clearTimeout(handshakeTimeout);
			sockets.delete(socket);
			if (attachment && !attachment.releasedSlot) disconnectAttachment(attachment, "local terminal disconnected");
		});
	});

	let listening = false;
	let socketIdentity: { readonly dev: number; readonly ino: number } | undefined;
	try {
		const ready = Promise.withResolvers<void>();
		const onListenError = (error: Error): void => ready.reject(error);
		server.once("error", onListenError);
		server.listen({ path: socketPath }, () => {
			server.off("error", onListenError);
			listening = true;
			ready.resolve();
		});
		await ready.promise;
		const boundStat = await fs.lstat(socketPath);
		if (!boundStat.isSocket()) throw new Error("Managed terminal endpoint is not a Unix socket.");
		socketIdentity = { dev: boundStat.dev, ino: boundStat.ino };
		await fs.chmod(socketPath, 0o600);
		const socketStat = await fs.lstat(socketPath);
		const uid = process.getuid?.();
		if (
			!socketStat.isSocket() ||
			socketStat.dev !== socketIdentity.dev ||
			socketStat.ino !== socketIdentity.ino ||
			(uid !== undefined && socketStat.uid !== uid) ||
			(socketStat.mode & 0o077) !== 0
		) {
			throw new Error("Managed terminal socket could not be made private.");
		}
	} catch (error) {
		closing = true;
		if (listening) {
			for (const socket of sockets) socket.destroy();
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			await closed.promise;
		}
		await removeOwnedSocket(socketPath, socketIdentity).catch(() => {});
		throw error;
	}

	let closePromise: Promise<void> | undefined;
	return {
		close(): Promise<void> {
			if (closePromise) return closePromise;
			closePromise = (async () => {
				closing = true;
				const current = active;
				const starting = current?.startup;
				for (const socket of sockets) {
					if (socket !== current?.socket) socket.destroy();
				}
				const closed = Promise.withResolvers<void>();
				server.close(() => closed.resolve());
				if (current) {
					if (!current.controller.signal.aborted) current.controller.abort("managed terminal listener closing");
					const timeout = Promise.withResolvers<void>();
					const timer = setTimeout(timeout.resolve, RELEASE_TIMEOUT_MS);
					await Promise.race([current.released, timeout.promise]);
					clearTimeout(timer);
					if (!current.releasedSlot) finishAttachmentRelease(current, false, true);
				}
				await closed.promise;
				await starting?.catch(() => {});
				await removeOwnedSocket(socketPath, socketIdentity);
			})();
			return closePromise;
		},
	};
}

function rejectSocket(socket: net.Socket, message: string): void {
	if (!socket.destroyed && socket.writable) {
		const frame = encodeFrame(FRAME.rejected, Buffer.from(message.slice(0, 512), "utf8"));
		socket.end(frame);
	} else socket.destroy();
}

function disconnectAttachment(attachment: ServerAttachment, reason: string): void {
	if (attachment.releasedSlot || attachment.controller.signal.aborted) return;
	attachment.sink.disconnect();
	attachment.controller.abort(reason);
	attachment.input.end();
}

function releaseAttachment(attachment: ServerAttachment, sendDetached: boolean): void {
	if (attachment.releasedSlot || attachment.releasing) return;
	if (sendDetached && !attachment.socket.destroyed && attachment.socket.writable) {
		attachment.releasing = true;
		const timeout = setTimeout(() => finishAttachmentRelease(attachment, false, true), RELEASE_TIMEOUT_MS);
		void attachment.sink.flush().then(
			() => {
				clearTimeout(timeout);
				finishAttachmentRelease(attachment, !attachment.socket.destroyed && attachment.socket.writable, false);
			},
			() => {
				clearTimeout(timeout);
				finishAttachmentRelease(attachment, false, true);
			},
		);
		return;
	}
	finishAttachmentRelease(attachment, false, false);
}

function finishAttachmentRelease(attachment: ServerAttachment, acknowledge: boolean, forceClose: boolean): void {
	if (attachment.releasedSlot) return;
	attachment.releasing = false;
	attachment.releasedSlot = true;
	if (!attachment.controller.signal.aborted) attachment.controller.abort("local terminal detached");
	attachment.input.end();
	attachment.events.dispose();
	if (acknowledge && !attachment.socket.destroyed && attachment.socket.writable) {
		attachment.socket.end(encodeFrame(FRAME.detached));
	} else if (!attachment.socket.destroyed) {
		if (forceClose) attachment.socket.destroy();
		else if (attachment.socket.writable) attachment.socket.end();
		else attachment.socket.destroy();
	}
	attachment.sink.disconnect();
	attachment.onRelease();
	attachment.resolveReleased();
}

async function removeOwnedSocket(
	socketPath: string,
	identity: { readonly dev: number; readonly ino: number } | undefined,
): Promise<void> {
	if (!identity) return;
	try {
		const stat = await fs.lstat(socketPath);
		if (
			stat.isSocket() &&
			stat.dev === identity.dev &&
			stat.ino === identity.ino &&
			(process.getuid?.() === undefined || stat.uid === process.getuid())
		) {
			await fs.unlink(socketPath);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

/** Connect the current process's local TTY to a managed session until it detaches or disappears. */
export async function connectManagedTerminal(requestedPath: string): Promise<void> {
	const socketPath = socketPathOf(requestedPath);
	await validatePrivateSocket(socketPath);
	const stdin = process.stdin;
	const stdout = process.stdout;
	if (!stdin.isTTY || typeof stdin.setRawMode !== "function" || !stdout.isTTY) {
		throw new Error("Managed terminal attach requires a local TTY on stdin and stdout.");
	}

	const completed = Promise.withResolvers<void>();
	const socket = net.createConnection({ path: socketPath });
	socket.setNoDelay(true);
	let accepted = false;
	let settled = false;
	let readyTimer: NodeJS.Timeout | undefined;
	let rawBefore = stdin.isRaw === true;
	let previousFlowing = stdin.readableFlowing;
	let rawChanged = false;
	let graceful = false;
	let restoreSequence = "";
	let stdinEnded = false;
	let stdoutBlocked = false;
	let terminalCleaned = false;
	let terminalStarted = false;
	const pendingInputs: Buffer[] = [];
	let pendingInputBytes = 0;
	let detachPending = false;
	const writeOutput = (payload: Buffer): void => {
		if ((stdout.writableLength ?? 0) + payload.byteLength > MAX_OUTPUT_BACKLOG_BYTES) {
			throw new Error("Local terminal output backlog exceeded its limit.");
		}
		if (!stdout.write(payload) && !stdoutBlocked) {
			stdoutBlocked = true;
			socket.pause();
			stdout.once("drain", () => {
				stdoutBlocked = false;
				if (!socket.destroyed) socket.resume();
			});
		}
	};
	const decoder = new FrameDecoder((type, payload) => {
		if (type === FRAME.accepted && !accepted) {
			if (payload.byteLength !== 1 || payload[0] !== PROTOCOL_VERSION)
				throw new Error("Managed terminal protocol version mismatch.");
			accepted = true;
			if (readyTimer) clearTimeout(readyTimer);
			return;
		}
		if (type === FRAME.output && accepted) {
			writeOutput(payload);
			return;
		}
		if (type === FRAME.outputState && accepted) {
			if (payload.byteLength < 8) throw new Error("Malformed managed terminal output-state frame.");
			const outputBytes = payload.readUInt32BE(0);
			const restoreBytes = payload.readUInt32BE(4);
			if (8 + outputBytes + restoreBytes !== payload.byteLength) {
				throw new Error("Malformed managed terminal output-state frame.");
			}
			writeOutput(payload.subarray(8, 8 + outputBytes));
			restoreSequence = payload.toString("utf8", 8 + outputBytes);
			return;
		}
		if (type === FRAME.detached && accepted && payload.byteLength === 0) {
			graceful = true;
			socket.end();
			return;
		}
		if ((type === FRAME.rejected || type === FRAME.error) && payload.byteLength <= 512) {
			throw new Error(payload.toString("utf8") || "Managed terminal attach was rejected.");
		}
		throw new Error("Unexpected managed terminal server frame.");
	});

	const cleanupTerminal = (restoreModes: boolean): void => {
		if (terminalCleaned) return;
		terminalCleaned = true;
		if (readyTimer) clearTimeout(readyTimer);
		if (terminalStarted) {
			process.off("SIGWINCH", onResize);
			process.off("SIGINT", onInterrupt);
			process.off("SIGQUIT", onQuit);
			process.off("SIGTERM", onTerminate);
			process.off("SIGTSTP", onSuspend);
			process.off("SIGHUP", onHangup);
			process.off("exit", onExit);
			stdin.off("data", onInput);
			stdin.off("end", onInputEnd);
			stdin.off("close", onInputClose);
			stdin.off("error", onInputError);
			if (previousFlowing === true) stdin.resume();
			else stdin.pause();
			if (rawChanged) {
				try {
					stdin.setRawMode?.(rawBefore);
				} catch {
					// The terminal may already be gone; still restore the best available state.
				}
				rawChanged = false;
			}
		}
		if (restoreModes && accepted && !graceful) {
			stdout.write(`\u001b[?2026l\u001b[?1049l\u001b[?25h\u001b[0m${restoreSequence}`);
		}
	};
	const finish = (error?: Error): void => {
		if (settled) return;
		settled = true;
		cleanupTerminal(!graceful);
		if (error && !socket.destroyed) socket.destroy();
		if (error) completed.reject(error);
		else completed.resolve();
	};
	const sendInput = (chunk: Buffer | string): void => {
		if (settled || stdinEnded || socket.destroyed) return;
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
		for (let offset = 0; offset < bytes.byteLength; offset += OUTPUT_CHUNK_BYTES) {
			const payload = bytes.subarray(offset, Math.min(offset + OUTPUT_CHUNK_BYTES, bytes.byteLength));
			const frame = encodeFrame(FRAME.input, payload);
			if (pendingInputBytes + socket.writableLength + frame.byteLength > MAX_OUTPUT_BACKLOG_BYTES) {
				finish(new Error("Local terminal input backlog exceeded its limit."));
				socket.destroy();
				return;
			}
			pendingInputs.push(frame);
			pendingInputBytes += frame.byteLength;
		}
		flushInput();
	};
	const flushInput = (): void => {
		while (!settled && !socket.destroyed && !socket.writableNeedDrain && pendingInputs.length > 0) {
			const frame = pendingInputs.shift()!;
			pendingInputBytes -= frame.byteLength;
			if (!socket.write(frame)) {
				stdin.pause();
				socket.once("drain", flushInput);
			}
		}
		if (pendingInputs.length === 0 && !socket.writableNeedDrain && !settled && !stdinEnded) stdin.resume();
		if (pendingInputs.length === 0 && detachPending && !socket.destroyed && socket.writable) {
			detachPending = false;
			socket.end(encodeFrame(FRAME.detach));
		}
	};
	const onInput = (chunk: Buffer | string): void => sendInput(chunk);
	const onInputEnd = (): void => {
		if (stdinEnded || settled) return;
		stdinEnded = true;
		detachPending = true;
		flushInput();
	};
	const onInputClose = (): void => onInputEnd();
	const onInputError = (): void => onInputEnd();
	const onResize = (): void => {
		if (settled || stdinEnded || socket.destroyed || !socket.writable) return;
		const columns =
			Number.isInteger(stdout.columns) && stdout.columns > 0 ? Math.min(stdout.columns, MAX_COLUMNS) : 80;
		const rows = Number.isInteger(stdout.rows) && stdout.rows > 0 ? Math.min(stdout.rows, MAX_ROWS) : 24;
		const payload = Buffer.allocUnsafe(8);
		payload.writeUInt32BE(columns, 0);
		payload.writeUInt32BE(rows, 4);
		const encoded = encodeFrame(FRAME.resize, payload);
		if (pendingInputBytes + socket.writableLength + encoded.byteLength > MAX_OUTPUT_BACKLOG_BYTES) {
			finish(new Error("Local terminal input backlog exceeded its limit."));
			socket.destroy();
			return;
		}
		pendingInputs.push(encoded);
		pendingInputBytes += encoded.byteLength;
		flushInput();
	};
	const onFatalSignal = (signal: NodeJS.Signals): void => {
		cleanupTerminal(true);
		if (!socket.destroyed) socket.destroy();
		finish(new Error("Managed terminal attach interrupted by a process signal."));
		process.kill(process.pid, signal);
	};
	const onInterrupt = (): void => onFatalSignal("SIGINT");
	const onQuit = (): void => onFatalSignal("SIGQUIT");
	const onTerminate = (): void => onFatalSignal("SIGTERM");
	const onSuspend = (): void => onFatalSignal("SIGTSTP");
	const onHangup = (): void => onFatalSignal("SIGHUP");
	const onExit = (): void => cleanupTerminal(true);

	socket.on("connect", () => {
		try {
			rawBefore = stdin.isRaw === true;
			previousFlowing = stdin.readableFlowing;
			stdin.setRawMode!(true);
			rawChanged = true;
			terminalStarted = true;
			stdin.on("data", onInput);
			stdin.on("end", onInputEnd);
			stdin.on("close", onInputClose);
			stdin.on("error", onInputError);
			stdin.resume();
			process.on("SIGWINCH", onResize);
			process.on("SIGINT", onInterrupt);
			process.on("SIGQUIT", onQuit);
			process.on("SIGTERM", onTerminate);
			process.on("SIGTSTP", onSuspend);
			process.on("SIGHUP", onHangup);
			process.on("exit", onExit);
			const columns =
				Number.isInteger(stdout.columns) && stdout.columns > 0 ? Math.min(stdout.columns, MAX_COLUMNS) : 80;
			const rows = Number.isInteger(stdout.rows) && stdout.rows > 0 ? Math.min(stdout.rows, MAX_ROWS) : 24;
			socket.write(encodeFrame(FRAME.attach, attachHello(columns, rows, safeTerminalEnvironment(process.env))));
			readyTimer = setTimeout(
				() => finish(new Error("Managed terminal server did not accept the connection in time.")),
				CLIENT_READY_TIMEOUT_MS,
			);
		} catch (error) {
			finish(error instanceof Error ? error : new Error(String(error)));
			socket.destroy();
		}
	});
	socket.on("data", chunk => {
		try {
			decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		} catch (error) {
			finish(error instanceof Error ? error : new Error(String(error)));
			socket.destroy();
		}
	});
	socket.on("error", error => finish(error));
	socket.on("end", () => {
		if (!accepted) finish(new Error("Managed terminal server closed before accepting the attach."));
	});
	socket.on("close", () => {
		if (!settled) {
			if (!accepted) finish(new Error("Managed terminal server closed before accepting the attach."));
			else finish();
		}
	});
	await completed.promise;
}

/** Check listener liveness without consuming the one interactive attach slot. */
export async function probeManagedTerminal(requestedPath: string): Promise<boolean> {
	return (await probeManagedTerminalStatus(requestedPath)) === "alive";
}

/** Distinguish a missing/refused endpoint from a probe that could not decide. */
export async function probeManagedTerminalStatus(requestedPath: string): Promise<ManagedTerminalProbeResult> {
	let socketPath: string;
	try {
		socketPath = socketPathOf(requestedPath);
	} catch {
		return "unknown";
	}
	const result = Promise.withResolvers<ManagedTerminalProbeResult>();
	let socket: net.Socket;
	try {
		socket = net.createConnection({ path: socketPath });
	} catch {
		return "unknown";
	}
	let settled = false;
	const decoder = new FrameDecoder((type, payload) => {
		if (type !== FRAME.probeOk || payload.byteLength !== 1 || payload[0] !== PROTOCOL_VERSION) {
			finish("unknown");
			return;
		}
		finish("alive");
	});
	const finish = (value: ManagedTerminalProbeResult): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		socket.destroy();
		result.resolve(value);
	};
	const timer = setTimeout(() => finish("unknown"), PROBE_TIMEOUT_MS);
	socket.on("connect", () => socket.write(encodeFrame(FRAME.probe, Buffer.from([PROTOCOL_VERSION]))));
	socket.on("data", chunk => {
		try {
			decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		} catch {
			finish("unknown");
		}
	});
	socket.on("error", error => {
		const code = (error as NodeJS.ErrnoException).code;
		finish(
			code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTDIR" || code === "ENOTSOCK" ? "dead" : "unknown",
		);
	});
	socket.on("close", () => finish("unknown"));
	return await result.promise;
}
