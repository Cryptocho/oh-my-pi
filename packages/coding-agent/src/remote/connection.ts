import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { RemoteDesktopFrame } from "./protocol";
import type { RemoteLaunchDesktopFrame, RemoteLaunchRegistration } from "./launch-protocol";

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

export interface RemoteComputer {
	computerId: string;
	label: string;
	enabled: boolean;
}

export interface RemoteAuthenticatedDevice {
	identityId: string;
	name: string;
	deviceId: string;
	kind: "desktop";
	label: string;
	computer?: RemoteComputer;
}

export interface RemotePairChallenge {
	code: string;
	expiresAt: number;
}

export interface RemoteDevice {
	deviceId: string;
	kind: "phone" | "desktop";
	label: string;
	createdAt: number;
	computer?: RemoteComputer;
}

export class RemoteConnectionError extends Error {
	constructor(
		message: string,
		readonly code?: string,
	) {
		super(message);
		this.name = "RemoteConnectionError";
	}
}

export function remoteWebSocketUrl(address: string): string {
	const input = address.trim();
	const url = new URL(input.includes("://") ? input : `wss://${input}`);
	if (url.protocol !== "wss:" || url.username || url.password || url.search || url.hash) {
		throw new Error("Remote 地址必须是没有凭据的 wss:// IP 地址。");
	}
	const host = url.hostname.replace(/^\[|\]$/g, "");
	if (!isIP(host)) throw new Error("Remote 只接受 IP 地址，不接受域名。");
	if (url.pathname !== "/" && url.pathname !== "/v1") {
		throw new Error("Remote 服务地址只能使用 /v1 端点。");
	}
	url.pathname = "/v1";
	return url.toString();
}

/**
 * Small native WebSocket client for the single OMP Remote endpoint. It never
 * writes frame bodies, codes, or credentials to logs.
 */
export class RemoteConnection {
	readonly #url: string;
	readonly #listeners = new Set<(frame: unknown) => void>();
	readonly #pending = new Map<
		string,
		{
			resolve: (frame: Record<string, unknown>) => void;
			reject: (error: Error) => void;
			timer: ReturnType<typeof setTimeout>;
		}
	>();
	#socket: WebSocket | undefined;
	#closed = false;

	constructor(address: string) {
		this.#url = remoteWebSocketUrl(address);
	}

	get isOpen(): boolean {
		return this.#socket?.readyState === WebSocket.OPEN && !this.#closed;
	}

	onFrame(listener: (frame: unknown) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async open(): Promise<void> {
		if (this.#closed) throw new Error("Remote connection is closed.");
		if (this.isOpen) return;
		if (this.#socket && this.#socket.readyState === WebSocket.CONNECTING) {
			await this.#waitUntilOpen(this.#socket);
			return;
		}
		const socket = new WebSocket(this.#url);
		this.#socket = socket;
		socket.addEventListener("message", event => this.#onMessage(event.data));
		socket.addEventListener("close", () => this.#onClose());
		socket.addEventListener("error", () => this.#failPending(new Error("Remote connection failed.")));
		try {
			await this.#waitUntilOpen(socket);
		} catch (error) {
			socket.close();
			if (this.#socket === socket) this.#socket = undefined;
			throw error;
		}
	}

	async activate(options: { code: string; name?: string; label: string }): Promise<{
		credential: string;
		device: RemoteAuthenticatedDevice;
	}> {
		await this.open();
		const id = randomUUID();
		const activated = await this.#request(
			"activate",
			{
				id,
				code: options.code,
				...(options.name === undefined ? {} : { name: options.name }),
				kind: "desktop",
				label: options.label,
			},
			"activated",
		);
		if (typeof activated.credential !== "string" || !activated.credential) {
			throw new Error("Remote did not return a desktop credential.");
		}
		const authenticated = await this.authenticate(activated.credential);
		return { credential: activated.credential, device: authenticated };
	}

	async authenticate(credential: string): Promise<RemoteAuthenticatedDevice> {
		await this.open();
		const response = await this.#request("auth", { credential }, "authenticated");
		if (
			typeof response.identityId !== "string" ||
			typeof response.name !== "string" ||
			typeof response.deviceId !== "string" ||
			typeof response.label !== "string" ||
			response.kind !== "desktop"
		) {
			throw new Error("Remote returned an invalid desktop identity.");
		}
		return {
			identityId: response.identityId,
			name: response.name,
			deviceId: response.deviceId,
			kind: "desktop",
			label: response.label,
			computer: isComputer(response.computer) ? response.computer : undefined,
		};
	}

	async pairBegin(label: string): Promise<RemotePairChallenge> {
		const response = await this.#request("pair_begin", { label }, "pair_challenge");
		if (
			typeof response.code !== "string" ||
			!/^[0-9]{8}$/.test(response.code) ||
			typeof response.expiresAt !== "number"
		) {
			throw new Error("Remote returned an invalid pairing challenge.");
		}
		return { code: response.code, expiresAt: response.expiresAt };
	}

	async pairCancel(): Promise<void> {
		await this.#request("pair_cancel", {}, "ok");
	}

	async setEnabled(enabled: boolean): Promise<RemoteComputer> {
		const response = await this.#request("set_enabled", { enabled }, "computer");
		if (!isComputer(response.computer)) throw new Error("Remote returned an invalid computer state.");
		return response.computer;
	}

	async getDevices(): Promise<RemoteDevice[]> {
		const response = await this.#request("devices_get", {}, "devices");
		if (!Array.isArray(response.devices)) throw new Error("Remote returned an invalid device list.");
		return response.devices.filter((device): device is RemoteDevice => isRecord(device) && isValidDevice(device));
	}

	async revokeDevice(deviceId: string): Promise<void> {
		await this.#request("device_revoke", { deviceId }, "ok");
	}

	sendDesktopFrame(frame: RemoteDesktopFrame): void {
		this.#send(frame);
	}

	async registerLauncher(registration: RemoteLaunchRegistration): Promise<void> {
		await this.#request(
			"launch_register",
			{
				id: randomUUID(),
				directoryMode: registration.directoryMode,
				projects: registration.projects.map(project => ({
					projectId: project.projectId,
					label: project.label,
					models: [...project.models],
					effortsByModel: Object.fromEntries(
						Object.entries(project.effortsByModel).map(([model, efforts]) => [model, [...efforts]]),
					),
				})),
			},
			"ok",
		);
	}

	sendLaunchFrame(frame: RemoteLaunchDesktopFrame): void {
		this.#send(frame as unknown as Record<string, unknown>);
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#failPending(new Error("Remote connection closed."));
		this.#socket?.close();
		this.#socket = undefined;
	}

	#send(frame: Record<string, unknown>): void {
		if (!this.isOpen) throw new Error("Remote is not connected.");
		const json = JSON.stringify({ v: 1, ...frame });
		if (Buffer.byteLength(json, "utf8") > MAX_FRAME_BYTES) throw new Error("Remote frame exceeds the 4 MiB limit.");
		this.#socket!.send(json);
	}

	#request(type: string, fields: Record<string, unknown>, expectedType: string): Promise<Record<string, unknown>> {
		const id = typeof fields.id === "string" ? fields.id : randomUUID();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error("Remote request timed out."));
			}, REQUEST_TIMEOUT_MS);
			this.#pending.set(id, {
				resolve: frame => {
					if (frame.type !== expectedType) {
						reject(new Error("Remote returned an unexpected response."));
					} else {
						resolve(frame);
					}
				},
				reject,
				timer,
			});
			try {
				this.#send({ type, id, ...fields });
			} catch (error) {
				clearTimeout(timer);
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error("Remote request failed."));
			}
		});
	}

	#waitUntilOpen(socket: WebSocket): Promise<void> {
		if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
		if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
			return Promise.reject(new Error("Remote connection failed."));
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				socket.removeEventListener("open", onOpen);
				socket.removeEventListener("error", onError);
				reject(new Error("Remote connection timed out."));
			}, REQUEST_TIMEOUT_MS);
			const onOpen = (): void => {
				clearTimeout(timer);
				socket.removeEventListener("error", onError);
				resolve();
			};
			const onError = (): void => {
				clearTimeout(timer);
				socket.removeEventListener("open", onOpen);
				reject(new Error("Remote connection failed."));
			};
			socket.addEventListener("open", onOpen, { once: true });
			socket.addEventListener("error", onError, { once: true });
		});
	}

	#onMessage(data: unknown): void {
		if (typeof data !== "string" || Buffer.byteLength(data, "utf8") > MAX_FRAME_BYTES) {
			this.close();
			return;
		}
		let frame: unknown;
		try {
			frame = JSON.parse(data);
		} catch {
			return;
		}
		if (!isRecord(frame) || frame.v !== 1 || typeof frame.type !== "string") return;
		if (typeof frame.id === "string") {
			const pending = this.#pending.get(frame.id);
			if (pending && (frame.type === "error" || frame.type === "ok" || this.#expectedResponse(frame.type))) {
				clearTimeout(pending.timer);
				this.#pending.delete(frame.id);
				if (frame.type === "error") {
					pending.reject(
						new RemoteConnectionError(
							typeof frame.message === "string" ? frame.message : "Remote request was rejected.",
							typeof frame.code === "string" ? frame.code : undefined,
						),
					);
				} else {
					pending.resolve(frame);
				}
			}
		}
		for (const listener of this.#listeners) listener(frame);
	}

	#expectedResponse(type: string): boolean {
		return ["activated", "authenticated", "pair_challenge", "computer", "devices", "ok"].includes(type);
	}

	#onClose(): void {
		this.#failPending(new Error("Remote connection closed."));
		for (const listener of this.#listeners) listener({ v: 1, type: "closed" });
	}

	#failPending(error: Error): void {
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.#pending.clear();
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isComputer(value: unknown): value is RemoteComputer {
	return (
		isRecord(value) &&
		typeof value.computerId === "string" &&
		typeof value.label === "string" &&
		typeof value.enabled === "boolean"
	);
}

function isValidDevice(value: Record<string, unknown>): boolean {
	return (
		typeof value.deviceId === "string" &&
		(value.kind === "phone" || value.kind === "desktop") &&
		typeof value.label === "string" &&
		typeof value.createdAt === "number"
	);
}
