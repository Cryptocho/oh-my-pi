import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { credentialVaultAvailable } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import {
	RemoteConnection,
	remoteWebSocketUrl,
	type RemoteAuthenticatedDevice,
	type RemoteDevice,
} from "../remote/connection";
import type { RemoteAction, RemoteDesktopHost, RemoteInstanceStatus } from "../remote/protocol";
import type { DashboardReportRange, RemoteDashboardReport, RemoteUsageReport } from "../remote/report-provider";
import { RemoteDesktopRuntime } from "../remote/runtime";
import {
	loadRemoteCredential,
	remoteCredentialVaultAvailable,
	readRemoteConfig,
	writeRemoteConfig,
	type RemoteDesktopConfig,
} from "../remote/store";

const CONFIG_FILE = "desktop-client.json";
const CREDENTIAL_SERVICE = "sh.omp.desktop-remote";
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const REMOTE_IMAGE_MAX_BYTES = 32 * 1024 * 1024;
const REMOTE_IMAGE_CHUNK_BYTES = 128 * 1024;
const REMOTE_IMAGE_MAX_UPLOADS = 32;
const REMOTE_IMAGE_MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const REMOTE_IMAGE_UPLOAD_IDLE_MS = 5 * 60_000;

type JsonObject = Record<string, unknown>;
type CredentialStorage = "platform" | "file";

interface DesktopClientConfig {
	address: string;
	identityId: string;
	deviceId: string;
	name: string;
	label: string;
	credentialStorage: CredentialStorage;
	credential?: string;
	computer?: { computerId: string; label: string; enabled: boolean };
}

export interface RemoteInstance {
	instanceId: string;
	computerId: string;
	computerLabel: string;
	ownerId: string;
	ownerName: string;
	online: boolean;
	status: RemoteInstanceStatus;
	key: string;
	source: "remote";
	sessionId: string;
}

export interface DesktopRemoteBackendOptions {
	agentDir: string;
	onEvent: (event: string, data: JsonObject) => void;
	createWebSocket?: (url: string) => WebSocket;
}

class DesktopRemoteError extends Error {
	constructor(
		message: string,
		readonly code = "remote_error",
	) {
		super(message);
		this.name = "DesktopRemoteError";
	}
}

interface PendingRequest {
	expected: string;
	resolve: (frame: JsonObject) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface PendingImageUpload {
	target: { computerId: string; instanceId: string; sessionId: string };
	size: number;
	nextOffset: number;
	lastActivityAt: number;
}

/**
 * Minimal authenticated OMP Remote transport for the desktop viewer.
 *
 * This deliberately has its own config and credential service. The desktop
 * viewer's activation must not replace the credential used by local OMP
 * instances to publish their sessions.
 */
class DesktopRemoteWire {
	readonly #url: string;
	readonly #createWebSocket: (url: string) => WebSocket;
	readonly #onFrame: (frame: JsonObject) => void;
	readonly #onClose: (error?: Error) => void;
	readonly #pending = new Map<string, PendingRequest>();
	#socket: WebSocket | undefined;
	#closed = false;

	constructor(options: {
		address: string;
		createWebSocket: (url: string) => WebSocket;
		onFrame: (frame: JsonObject) => void;
		onClose: (error?: Error) => void;
	}) {
		this.#url = remoteWebSocketUrl(options.address);
		this.#createWebSocket = options.createWebSocket;
		this.#onFrame = options.onFrame;
		this.#onClose = options.onClose;
	}

	get isOpen(): boolean {
		return this.#socket?.readyState === WebSocket.OPEN && !this.#closed;
	}

	async open(): Promise<void> {
		if (this.#closed) throw new Error("Remote connection is closed.");
		if (this.isOpen) return;
		if (this.#socket?.readyState === WebSocket.CONNECTING) {
			await this.#waitForOpen(this.#socket);
			return;
		}
		const socket = this.#createWebSocket(this.#url);
		this.#socket = socket;
		socket.addEventListener("message", event => this.#receive(event.data));
		socket.addEventListener("close", () => this.#handleClose());
		socket.addEventListener("error", () => this.#failPending(new Error("Remote connection failed.")));
		await this.#waitForOpen(socket);
	}

	async request(type: string, fields: JsonObject = {}, expected: string): Promise<JsonObject> {
		await this.open();
		if (!this.isOpen) throw new Error("Remote is not connected.");
		const id = randomUUID();
		return new Promise<JsonObject>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error("Remote request timed out."));
			}, REQUEST_TIMEOUT_MS);
			this.#pending.set(id, { expected, resolve, reject, timer });
			try {
				this.#send({ type, id, ...fields });
			} catch (error) {
				this.#settle(id, undefined, error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	send(frame: JsonObject): void {
		this.#send(frame);
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#failPending(new Error("Remote connection closed."));
		this.#socket?.close();
		this.#socket = undefined;
	}

	#waitForOpen(socket: WebSocket): Promise<void> {
		if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Remote connection timed out.")), REQUEST_TIMEOUT_MS);
			socket.addEventListener(
				"open",
				() => {
					clearTimeout(timer);
					resolve();
				},
				{ once: true },
			);
			socket.addEventListener(
				"error",
				() => {
					clearTimeout(timer);
					reject(new Error("Remote connection failed."));
				},
				{ once: true },
			);
			socket.addEventListener(
				"close",
				() => {
					clearTimeout(timer);
					reject(new Error("Remote connection closed."));
				},
				{ once: true },
			);
		});
	}

	#send(frame: JsonObject): void {
		if (!this.isOpen) throw new Error("Remote is not connected.");
		const json = JSON.stringify({ v: 1, ...frame });
		if (Buffer.byteLength(json, "utf8") > MAX_FRAME_BYTES) throw new Error("Remote frame exceeds the 4 MiB limit.");
		this.#socket!.send(json);
	}

	#receive(raw: unknown): void {
		let frame: unknown;
		try {
			frame = JSON.parse(typeof raw === "string" ? raw : String(raw));
		} catch {
			return;
		}
		if (!isObject(frame) || frame.v !== 1 || typeof frame.type !== "string") return;
		const id = typeof frame.id === "string" ? frame.id : undefined;
		if (id && this.#pending.has(id)) {
			const pending = this.#pending.get(id)!;
			if (frame.type === "error") {
				const code = typeof frame.code === "string" ? frame.code : "remote_error";
				const message = typeof frame.message === "string" ? frame.message : "Remote request failed.";
				this.#settle(id, undefined, new DesktopRemoteError(message, code));
			} else if (frame.type !== pending.expected) {
				this.#settle(id, undefined, new Error("Remote returned an unexpected response."));
			} else {
				this.#settle(id, frame);
			}
		}
		this.#onFrame(frame);
	}

	#handleClose(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#failPending(new Error("Remote connection closed."));
		this.#socket = undefined;
		this.#onClose();
	}

	#settle(id: string, frame?: JsonObject, error?: Error): void {
		const pending = this.#pending.get(id);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.#pending.delete(id);
		if (error) pending.reject(error);
		else pending.resolve(frame!);
	}

	#failPending(error: Error): void {
		for (const id of this.#pending.keys()) this.#settle(id, undefined, error);
	}
}

export class DesktopRemoteBackend {
	readonly #agentDir: string;
	readonly #onEvent: DesktopRemoteBackendOptions["onEvent"];
	readonly #createWebSocket: (url: string) => WebSocket;
	#config: DesktopClientConfig | undefined;
	#hostSetupInProgress = false;
	#hostPairingRuntime: RemoteDesktopRuntime | undefined;
	#hostPairingPollTimer: ReturnType<typeof setInterval> | undefined;
	#hostPairingExpiryTimer: ReturnType<typeof setTimeout> | undefined;
	#hostPairingCheckInProgress = false;
	#wire: DesktopRemoteWire | undefined;
	#connecting: Promise<void> | undefined;
	#identity: JsonObject | undefined;
	#devices: RemoteDevice[] = [];
	#instances: RemoteInstance[] = [];
	#selected: { computerId: string; instanceId: string; sessionId: string } | undefined;
	#subscriptionReady = false;
	#sessionOpen = false;
	#rights: JsonObject | undefined;
	#disposed = false;
	#generation = 0;
	#reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	#reconnectDelay = 1_000;
	#credentialRevoked = false;
	#deliveryWaiters = new Map<
		string,
		{ resolve: (frame: JsonObject) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
	>();
	#imageUploads = new Map<string, PendingImageUpload>();
	#reservedImageUploadBytes = 0;
	#pendingImageUploadCount = 0;
	#pendingImageUploadBytes = 0;

	constructor(options: DesktopRemoteBackendOptions) {
		this.#agentDir = options.agentDir;
		this.#onEvent = options.onEvent;
		this.#createWebSocket = options.createWebSocket ?? (url => new WebSocket(url));
	}

	getSettings(): JsonObject {
		const config = this.#config;
		return config
			? {
					address: config.address,
					identityId: config.identityId,
					deviceId: config.deviceId,
					identityName: config.name,
					label: config.label,
					credentialStorage: config.credentialStorage,
					connected: this.#wire?.isOpen === true,
					enabled: config.computer?.enabled ?? false,
					computer: config.computer,
				}
			: {};
	}

	async start(): Promise<void> {
		let hostSettings: JsonObject;
		try {
			hostSettings = await this.#hostSettings();
		} catch (error) {
			this.#emitError(error);
			hostSettings = emptyHostSettings();
		}
		this.#config = await readClientConfig(this.#agentDir);
		if (!this.#config) {
			this.#emit("ready", { configured: false, connected: false, hostSettings });
			return;
		}
		try {
			await this.#connectStoredConfig();
		} catch (error) {
			this.#emitError(error);
			if (isTerminalCredentialError(error)) this.#credentialRevoked = true;
			else this.#scheduleReconnect();
		}
		this.#emit("ready", {
			configured: true,
			connected: this.#wire?.isOpen === true,
			identity: this.#identity,
			settings: this.getSettings(),
			hostSettings,
		});
	}

	async handle(method: string, params: JsonObject = {}): Promise<unknown> {
		switch (method) {
			case "setup":
				return this.#setup(params);
			case "pair":
			case "beginPairing":
				return this.#beginPairing(params);
			case "cancelPairing":
				return this.#cancelPairing();
			case "setEnabled":
				return this.#setEnabled(requiredBoolean(params.enabled, "enabled"));
			case "devices":
			case "refreshDevices":
				return this.#refreshDevices();
			case "revokeDevice":
				return this.#revokeDevice(requiredString(params.deviceId, "deviceId"));
			case "instances":
			case "refreshInstances":
				return this.#refreshInstances();
			case "computers":
			case "refreshComputers":
				return this.#refreshComputers();
			case "selectRemoteSession":
				return this.#selectRemoteSession(params);
			case "subscribe":
				return this.#subscribe(params);
			case "unsubscribe":
				return this.#unsubscribe(params);
			case "history":
			case "loadHistory":
				return this.#history(params);
			case "beginImageUpload":
				return this.#beginImageUpload(params);
			case "sendImageChunk":
				return this.#sendImageChunk(params);
			case "cancelImageUpload":
				return this.#cancelImageUpload(params);
			case "readAttachmentChunk":
				return this.#readAttachmentChunk(params);
			case "send":
			case "sendAction":
				return this.#sendAction(params);
			case "requestControl":
				return this.#requestControl(params);
			case "decideControl":
				return this.#decideControl(params);
			case "revokeControl":
				return this.#revokeControl(params);
			case "newSession":
				return this.#newSession(params);
			case "report":
				return this.#report(params);
			case "setSessionOpen":
				return this.#setSessionOpen(params);
			case "settings":
				return this.getSettings();
			case "hostSettings":
				return this.#hostSettings();
			case "hostSetup":
				return this.#hostSetup(params);
			case "hostBeginPairing":
				return this.#hostBeginPairing();
			case "hostCancelPairing":
				return this.#hostCancelPairing();
			case "hostSetEnabled":
				return this.#hostSetEnabled(requiredBoolean(params.enabled, "enabled"));
			case "hostRefresh":
				return this.#hostRefresh();
			default:
				throw new DesktopRemoteError(`Unknown desktop Remote method: ${method}`, "unknown_method");
		}
	}

	async #hostSettings(): Promise<JsonObject> {
		const config = await readRemoteConfig(this.#agentDir);
		if (!config) return emptyHostSettings();
		return {
			configured: true,
			address: config.address,
			identityId: config.identityId,
			deviceId: config.deviceId,
			identityName: config.name,
			label: config.label,
			credentialStorage: config.credentialStorage,
			paired: Boolean(config.computer?.computerId),
			enabled: config.enabled,
			computer: config.computer ?? null,
		};
	}

	async #hostSetup(params: JsonObject): Promise<JsonObject> {
		if (this.#hostSetupInProgress)
			throw new DesktopRemoteError("本机 OMP host 正在设置中。", "host_setup_in_progress");
		this.#hostSetupInProgress = true;
		try {
			if (await readRemoteConfig(this.#agentDir)) {
				throw new DesktopRemoteError(
					"本机 OMP host 已配置；请使用现有 host 的配对与启用设置，不要重新激活覆盖凭据。",
					"host_already_configured",
				);
			}
			if (!(await remoteCredentialVaultAvailable()) && params.allowFileFallback !== true) {
				throw new DesktopRemoteError(
					"平台安全存储不可用。请明确允许受限的本地文件凭据回退后再激活。",
					"secure_storage_unavailable",
				);
			}
			const runtime = new RemoteDesktopRuntime({
				agentDir: this.#agentDir,
				host: LOCAL_HOST_SETUP_HOST,
			});
			try {
				const label = requiredString(params.label, "label");
				const result = await runtime.setup({
					address: requiredString(params.address, "address"),
					code: requiredString(params.activationCode, "activationCode"),
					name: optionalString(params.name)?.trim() || label,
					label,
					allowFileFallback: params.allowFileFallback === true,
				});
				const hostSettings = await this.#hostSettings();
				const pairing = result.pairing;
				this.#emit("hostSettingsChanged", { hostSettings });
				if (pairing) {
					this.#startHostPairingMonitor(runtime, pairing.expiresAt);
					this.#setHostPairing(pairing);
				} else {
					runtime.dispose();
					this.#clearHostPairing();
				}
				return { hostSettings, ...(pairing ? { pairing } : {}) };
			} catch (error) {
				if (this.#hostPairingRuntime !== runtime) runtime.dispose();
				throw error;
			}
		} finally {
			this.#hostSetupInProgress = false;
		}
	}

	async #hostBeginPairing(): Promise<JsonObject> {
		if (this.#hostPairingRuntime) {
			throw new DesktopRemoteError("本机 OMP host 配对正在进行中。", "pairing_in_progress");
		}
		const config = await readRemoteConfig(this.#agentDir);
		if (!config) throw new DesktopRemoteError("本机 OMP host 尚未配置。", "host_not_configured");
		if (config.computer?.computerId) {
			throw new DesktopRemoteError("本机 OMP host 已配对。", "host_already_paired");
		}
		const runtime = new RemoteDesktopRuntime({ agentDir: this.#agentDir, host: LOCAL_HOST_SETUP_HOST });
		try {
			const pairing = await runtime.beginPairing();
			this.#startHostPairingMonitor(runtime, pairing.expiresAt);
			this.#setHostPairing(pairing);
			return { code: pairing.code, expiresAt: pairing.expiresAt };
		} catch (error) {
			if (this.#hostPairingRuntime !== runtime) runtime.dispose();
			throw error;
		}
	}

	async #hostCancelPairing(): Promise<void> {
		const runtime = this.#hostPairingRuntime;
		if (runtime) {
			try {
				await runtime.cancelPairing();
			} finally {
				this.#stopHostPairingMonitor();
				this.#hostPairingRuntime = undefined;
				runtime.dispose();
				this.#clearHostPairing();
			}
			return;
		}
		const { client } = await this.#connectHost();
		try {
			await client.pairCancel();
		} finally {
			client.close();
		}
		this.#clearHostPairing();
	}

	async #hostSetEnabled(enabled: boolean): Promise<JsonObject> {
		const config = await readRemoteConfig(this.#agentDir);
		if (!config) throw new DesktopRemoteError("本机 OMP host 尚未配置。", "host_not_configured");
		if (!config.computer?.computerId) {
			if (enabled) throw new DesktopRemoteError("请先配对本机 OMP host。", "host_not_paired");
			const nextConfig = { ...config, enabled: false };
			await writeRemoteConfig(this.#agentDir, nextConfig);
			return { hostSettings: await this.#emitHostSettings() };
		}
		const { client } = await this.#connectHost();
		try {
			const computer = await client.setEnabled(enabled);
			await writeRemoteConfig(this.#agentDir, { ...config, computer, enabled });
		} finally {
			client.close();
		}
		return { hostSettings: await this.#emitHostSettings() };
	}

	async #hostRefresh(): Promise<JsonObject> {
		const config = await readRemoteConfig(this.#agentDir);
		if (!config) return { hostSettings: await this.#emitHostSettings() };
		const { client, device } = await this.#connectHost();
		try {
			const computer = isComputer(device.computer) ? device.computer : undefined;
			const nextConfig: RemoteDesktopConfig = {
				...config,
				...(computer ? { computer, enabled: computer.enabled } : { computer: undefined, enabled: false }),
			};
			if (
				config.computer?.computerId !== nextConfig.computer?.computerId ||
				config.computer?.enabled !== nextConfig.computer?.enabled ||
				config.enabled !== nextConfig.enabled
			) {
				await writeRemoteConfig(this.#agentDir, nextConfig);
			}
		} finally {
			client.close();
		}
		return { hostSettings: await this.#emitHostSettings() };
	}

	async #connectHost(): Promise<{
		client: RemoteConnection;
		config: RemoteDesktopConfig;
		device: RemoteAuthenticatedDevice;
	}> {
		const config = await readRemoteConfig(this.#agentDir);
		if (!config) throw new DesktopRemoteError("本机 OMP host 尚未配置。", "host_not_configured");
		const credential = await loadRemoteCredential(config);
		if (!credential) {
			throw new DesktopRemoteError(
				"本机 OMP host 凭据不可用；请保留现有安全存储并重新配置。",
				"host_credential_unavailable",
			);
		}
		const client = new RemoteConnection(config.address);
		try {
			await client.open();
			const device = await client.authenticate(credential);
			if (
				device.identityId !== config.identityId ||
				device.deviceId !== config.deviceId ||
				device.kind !== "desktop"
			) {
				throw new DesktopRemoteError("Remote 验证到的不是本机 OMP host 设备。", "wrong_host_device");
			}
			return { client, config, device };
		} catch (error) {
			client.close();
			throw error;
		}
	}

	async #emitHostSettings(): Promise<JsonObject> {
		const hostSettings = await this.#hostSettings();
		this.#emit("hostSettingsChanged", { hostSettings });
		return hostSettings;
	}

	#setHostPairing(pairing: { code: string; expiresAt: number }): void {
		this.#emit("hostPairingChanged", pairing);
	}

	#clearHostPairing(): void {
		this.#emit("hostPairingChanged", { code: "", expiresAt: 0 });
	}

	#startHostPairingMonitor(runtime: RemoteDesktopRuntime, expiresAt: number): void {
		this.#stopHostPairingMonitor();
		this.#hostPairingRuntime = runtime;
		this.#hostPairingPollTimer = setInterval(() => void this.#checkHostPairing(), 250);
		this.#hostPairingExpiryTimer = setTimeout(() => this.#finishHostPairing(), Math.max(0, expiresAt - Date.now()));
	}

	async #checkHostPairing(): Promise<void> {
		if (!this.#hostPairingRuntime || this.#hostPairingCheckInProgress) return;
		this.#hostPairingCheckInProgress = true;
		try {
			const hostSettings = await this.#hostSettings();
			if (hostSettings.paired === true) await this.#finishHostPairing(hostSettings);
		} catch (error) {
			this.#emitError(error);
		} finally {
			this.#hostPairingCheckInProgress = false;
		}
	}

	async #finishHostPairing(hostSettings?: JsonObject): Promise<void> {
		const runtime = this.#hostPairingRuntime;
		if (!runtime) return;
		this.#stopHostPairingMonitor();
		this.#hostPairingRuntime = undefined;
		runtime.dispose();
		this.#clearHostPairing();
		if (hostSettings) this.#emit("hostSettingsChanged", { hostSettings });
	}

	#stopHostPairingMonitor(): void {
		if (this.#hostPairingPollTimer) clearInterval(this.#hostPairingPollTimer);
		if (this.#hostPairingExpiryTimer) clearTimeout(this.#hostPairingExpiryTimer);
		this.#hostPairingPollTimer = undefined;
		this.#hostPairingExpiryTimer = undefined;
	}

	dispose(): void {
		this.#disposed = true;
		this.#generation++;
		if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
		this.#stopHostPairingMonitor();
		this.#hostPairingRuntime?.dispose();
		this.#hostPairingRuntime = undefined;
		this.#wire?.close();
		this.#wire = undefined;
		this.#failDeliveryWaiters(new Error("Remote backend stopped."));
		this.#clearImageUploads();
	}

	async #setup(params: JsonObject): Promise<JsonObject> {
		const address = requiredString(params.address, "address").trim();
		remoteWebSocketUrl(address);
		const code = requiredString(params.activationCode ?? params.code, "activationCode").trim();
		const label = requiredString(params.label, "label").trim();
		const name = optionalString(params.name)?.trim();
		const vaultAvailable = await credentialVaultAvailable();
		if (!vaultAvailable && params.allowFileFallback !== true) {
			throw new DesktopRemoteError(
				"平台安全存储不可用。请明确允许受限的本地文件凭据回退后再激活。",
				"secure_storage_unavailable",
			);
		}
		const credentialStorage: CredentialStorage = vaultAvailable ? "platform" : "file";
		this.#clearReconnectTimer();
		const generation = ++this.#generation;
		this.#credentialRevoked = false;
		this.#connecting = undefined;
		this.#clearImageUploads();
		this.#wire?.close();
		this.#wire = undefined;
		const wire = this.#newWire(address);
		try {
			const activated = await wire.request(
				"activate",
				{ code, ...(name ? { name } : {}), kind: "desktop", label },
				"activated",
			);
			const credential = requiredString(activated.credential, "credential");
			const identity = await wire.request("auth", { credential }, "authenticated");
			const config: DesktopClientConfig = {
				address,
				identityId: requiredString(identity.identityId, "identityId"),
				deviceId: requiredString(identity.deviceId, "deviceId"),
				name: requiredString(identity.name, "name"),
				label: requiredString(identity.label, "label"),
				credentialStorage,
				...(isComputer(identity.computer) ? { computer: identity.computer } : {}),
				...(credentialStorage === "file" ? { credential } : {}),
			};
			if (generation !== this.#generation || this.#disposed) throw new Error("Remote setup was cancelled.");
			const previous = this.#config;
			const reusesCredential =
				previous?.credentialStorage === "platform" &&
				previous.identityId === config.identityId &&
				previous.deviceId === config.deviceId;
			let storedCredential = false;
			try {
				if (credentialStorage === "platform") {
					await Bun.secrets.set({
						service: CREDENTIAL_SERVICE,
						name: secretName(config),
						value: credential,
						persist: "local",
					});
					storedCredential = true;
				}
				await writeClientConfig(this.#agentDir, config);
			} catch (error) {
				if (storedCredential && !reusesCredential) await removeClientCredential(config).catch(() => {});
				throw error;
			}
			if (
				previous?.credentialStorage === "platform" &&
				(credentialStorage !== "platform" ||
					previous.identityId !== config.identityId ||
					previous.deviceId !== config.deviceId)
			) {
				await removeClientCredential(previous).catch(() => {});
			}
			this.#config = config;
			this.#identity = identity;
			this.#selected = undefined;
			this.#subscriptionReady = false;
			this.#sessionOpen = false;
			this.#rights = undefined;
			this.#attach(wire, config, identity);
			return { identity, settings: this.getSettings() };
		} catch (error) {
			wire.close();
			throw error;
		}
	}

	async #connectStoredConfig(): Promise<void> {
		if (this.#connecting) return this.#connecting;
		const connecting = this.#connectStoredConfigOnce();
		this.#connecting = connecting;
		try {
			await connecting;
		} finally {
			if (this.#connecting === connecting) this.#connecting = undefined;
		}
	}

	async #connectStoredConfigOnce(): Promise<void> {
		const config = this.#config;
		if (!config || this.#disposed) return;
		if (this.#credentialRevoked) {
			throw new DesktopRemoteError("此桌面设备凭据已撤销。", "device_revoked");
		}
		const generation = this.#generation;
		const credential = await loadClientCredential(config);
		if (!credential)
			throw new DesktopRemoteError("已保存的 Remote 凭据不可用，请重新设置。", "credential_unavailable");
		const wire = this.#newWire(config.address);
		try {
			const identity = await wire.request("auth", { credential }, "authenticated");
			if (
				identity.identityId !== config.identityId ||
				identity.deviceId !== config.deviceId ||
				identity.kind !== "desktop"
			) {
				throw new DesktopRemoteError("Remote 验证到了不同的桌面设备。", "wrong_device");
			}
			if (generation !== this.#generation || this.#disposed) {
				wire.close();
				return;
			}
			this.#identity = identity;
			this.#attach(wire, config, identity);
		} catch (error) {
			wire.close();
			throw error;
		}
	}

	#attach(wire: DesktopRemoteWire, config: DesktopClientConfig, identity: JsonObject): void {
		this.#wire?.close();
		this.#wire = wire;
		this.#config = {
			...config,
			...(isComputer(identity.computer) ? { computer: identity.computer } : {}),
		};
		this.#identity = identity;
		this.#reconnectDelay = 1_000;
		this.#emitState();
		if (this.#selected) {
			void this.#resubscribeSelectedSession();
		} else {
			void this.#refreshInstances().catch(error => this.#emitError(error));
		}
	}

	async #resubscribeSelectedSession(): Promise<void> {
		const selected = this.#selected;
		if (!selected || !this.#wire?.isOpen) return;
		this.#subscriptionReady = false;
		this.#rights = undefined;
		this.#sessionOpen = false;
		this.#emit("controlChanged", {
			computerId: selected.computerId,
			instanceId: selected.instanceId,
			sessionId: selected.sessionId,
			controlMode: "read",
			canControl: false,
			sessionOpen: false,
		});
		this.#emit("sessionChanged", { selectedSession: this.#selectedSession() });
		try {
			await this.#refreshInstances();
			if (!this.#matchesSelected(selected) || !this.#wire?.isOpen) return;
			await this.#route(selected.instanceId, "subscribe", { sessionId: selected.sessionId }, "subscribed", selected);
		} catch (error) {
			this.#emitError(error);
		}
	}

	#newWire(address: string): DesktopRemoteWire {
		return new DesktopRemoteWire({
			address,
			createWebSocket: this.#createWebSocket,
			onFrame: frame => this.#receive(frame),
			onClose: () => this.#onDisconnected(),
		});
	}

	#receive(frame: JsonObject): void {
		// Activation responses contain a bearer credential; never forward them to Qt.
		if (frame.type === "activated") return;
		if (frame.type === "instances" && Array.isArray(frame.instances)) {
			this.#replaceInstances(frame.instances);
			return;
		}
		if (frame.type === "instance" && isObject(frame.instance)) {
			this.#upsertInstance(frame.instance);
			return;
		}
		if (frame.type === "devices" && Array.isArray(frame.devices)) {
			this.#devices = frame.devices.filter(isRemoteDevice);
			this.#emit("devicesChanged", { devices: this.#devices });
			return;
		}
		if (frame.type === "error" && typeof frame.id === "string") {
			const waiter = this.#deliveryWaiters.get(frame.id);
			if (waiter) {
				clearTimeout(waiter.timer);
				this.#deliveryWaiters.delete(frame.id);
				waiter.reject(
					new DesktopRemoteError(
						typeof frame.message === "string" ? frame.message : "Remote route failed.",
						typeof frame.code === "string" ? frame.code : "remote_error",
					),
				);
			}
			this.#emit("frame", frame);
			return;
		}
		if (frame.type === "delivery" && typeof frame.instanceId === "string" && isObject(frame.payload)) {
			let payload = frame.payload;
			const instance = this.#instances.find(item => item.instanceId === frame.instanceId);
			const computerId = instance?.computerId;
			if (
				this.#selected?.instanceId === frame.instanceId &&
				(!computerId || this.#selected.computerId === computerId) &&
				!this.#subscriptionReady &&
				payload.type !== "snapshot"
			) {
				payload = { ...payload };
				delete payload.rights;
				delete payload.controlMode;
				delete payload.canControl;
			}
			this.#applySessionPayload(frame.instanceId, payload, computerId);
			if (payload.type !== "subscribed") {
				this.#emit("session", {
					...(computerId ? { computerId } : {}),
					instanceId: frame.instanceId,
					...(typeof payload.sessionId === "string" ? { sessionId: payload.sessionId } : {}),
					payload,
				});
			}
			if (typeof payload.id === "string") {
				const waiter = this.#deliveryWaiters.get(payload.id);
				if (waiter) {
					clearTimeout(waiter.timer);
					this.#deliveryWaiters.delete(payload.id);
					if (payload.type === "error") {
						waiter.reject(
							new DesktopRemoteError(
								typeof payload.message === "string" ? payload.message : "Remote request failed.",
								typeof payload.code === "string" ? payload.code : "remote_error",
							),
						);
					} else {
						waiter.resolve(payload);
					}
				}
			}
			return;
		}
		if (frame.type === "device_revoked" && frame.deviceId === this.#config?.deviceId) {
			this.#credentialRevoked = true;
			this.#clearImageUploads();
			this.#emitError(new DesktopRemoteError("此桌面设备已被撤销。", "device_revoked"));
			this.#wire?.close();
			this.#wire = undefined;
			this.#subscriptionReady = false;
			this.#rights = undefined;
			this.#sessionOpen = false;
			if (this.#selected) {
				this.#emit("controlChanged", {
					...this.#selected,
					controlMode: "read",
					canControl: false,
					sessionOpen: false,
				});
				this.#emit("sessionChanged", { selectedSession: this.#selectedSession() });
			}
			this.#emitState();
		}
		this.#emit("frame", frame);
	}

	#applySessionPayload(instanceId: string, payload: JsonObject, computerId?: string): void {
		if (
			!this.#selected ||
			this.#selected.instanceId !== instanceId ||
			(computerId !== undefined && this.#selected.computerId !== computerId)
		)
			return;
		if (payload.sessionId !== undefined && payload.sessionId !== this.#selected.sessionId) return;
		let stateChanged = false;
		if (payload.type === "snapshot") {
			this.#rights = isObject(payload.rights) ? payload.rights : undefined;
			this.#sessionOpen = payload.controlOpen === true;
			this.#subscriptionReady = true;
			stateChanged = true;
		} else if (payload.type === "rights") {
			if (!this.#subscriptionReady) return;
			this.#rights = isObject(payload.rights) ? payload.rights : undefined;
			stateChanged = true;
		} else if (payload.type === "control_state" && typeof payload.open === "boolean") {
			this.#sessionOpen = payload.open;
			stateChanged = true;
		} else if (payload.type === "delta") {
			if (payload.controlOpen !== undefined) {
				this.#sessionOpen = payload.controlOpen === true;
				stateChanged = true;
			}
		}
		if (!stateChanged) return;
		this.#emit("controlChanged", {
			computerId: this.#selected.computerId,
			instanceId: this.#selected.instanceId,
			sessionId: this.#selected.sessionId,
			controlMode: this.#controlMode(),
			canControl: this.#canControl(),
			sessionOpen: this.#sessionOpen,
			rights: this.#rights,
		});
		this.#emit("sessionChanged", { selectedSession: this.#selectedSession() });
	}

	async #beginPairing(params: JsonObject): Promise<JsonObject> {
		const { wire } = await this.#ensureConnected();
		const label = optionalString(params.label) ?? this.#config?.label ?? "OMP Desktop";
		const response = await wire.request("pair_begin", { label }, "pair_challenge");
		const pairing = { code: response.code, expiresAt: response.expiresAt };
		this.#emit("pairingChanged", { ...pairing });
		return pairing;
	}

	async #cancelPairing(): Promise<void> {
		const { wire } = await this.#ensureConnected();
		await wire.request("pair_cancel", {}, "ok");
		this.#emit("pairingChanged", { code: "", expiresAt: 0 });
	}

	async #setEnabled(enabled: boolean): Promise<JsonObject> {
		const { wire } = await this.#ensureConnected();
		const response = await wire.request("set_enabled", { enabled }, "computer");
		if (!isComputer(response.computer)) throw new Error("Remote returned an invalid computer state.");
		this.#config = { ...this.#config!, computer: response.computer };
		await writeClientConfig(this.#agentDir, this.#config);
		this.#emit("settingsChanged", { settings: this.getSettings() });
		return response.computer;
	}

	async #refreshDevices(): Promise<RemoteDevice[]> {
		const { wire } = await this.#ensureConnected();
		const response = await wire.request("devices_get", {}, "devices");
		if (!Array.isArray(response.devices)) throw new Error("Remote returned an invalid device list.");
		return this.#devices;
	}

	async #revokeDevice(deviceId: string): Promise<void> {
		const { wire } = await this.#ensureConnected();
		await wire.request("device_revoke", { deviceId }, "ok");
		await this.#refreshDevices();
	}

	async #refreshInstances(): Promise<RemoteInstance[]> {
		const { wire } = await this.#ensureConnected();
		const response = await wire.request("instances_get", {}, "instances");
		if (!Array.isArray(response.instances)) throw new Error("Remote returned an invalid instance list.");
		return this.#instances;
	}

	async #refreshComputers(): Promise<JsonObject[]> {
		await this.#refreshInstances();
		return this.#computeComputers();
	}

	#selectRemoteSession(params: JsonObject): JsonObject {
		const selected = parseTarget(params);
		this.#assertOnlineInstance(selected);
		this.#selected = selected;
		this.#subscriptionReady = false;
		this.#sessionOpen = false;
		this.#rights = undefined;
		const selectedSession = this.#selectedSession();
		this.#emit("sessionChanged", { selectedSession });
		this.#emit("controlChanged", {
			computerId: selected.computerId,
			instanceId: selected.instanceId,
			sessionId: selected.sessionId,
			controlMode: "read",
			canControl: false,
			sessionOpen: false,
		});
		if (!selectedSession) throw new Error("The selected remote session disappeared.");
		return selectedSession;
	}

	async #subscribe(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params, false);
		this.#subscriptionReady = false;
		this.#rights = undefined;
		this.#sessionOpen = false;
		await this.#route(selected.instanceId, "subscribe", { sessionId: selected.sessionId }, "subscribed", selected);
		return { accepted: true };
	}

	async #unsubscribe(params: JsonObject): Promise<void> {
		const selected = this.#requireSelected(params, false);
		const wire = this.#wire;
		if (!wire?.isOpen) return;
		wire.send({
			type: "send",
			instanceId: selected.instanceId,
			payload: { type: "unsubscribe", sessionId: selected.sessionId },
		});
	}

	async #history(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params, false);
		const fields: JsonObject = { sessionId: selected.sessionId };
		if (typeof params.before === "string" && params.before.length > 0) fields.before = params.before;
		if (params.limit !== undefined) {
			if (typeof params.limit !== "number" || !Number.isSafeInteger(params.limit) || params.limit < 1) {
				throw new DesktopRemoteError("History limit must be a positive integer.", "invalid_request");
			}
			fields.limit = Math.min(params.limit, 256);
		}
		return this.#route(selected.instanceId, "history", fields, "history", selected);
	}

	async #beginImageUpload(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params);
		this.#requireImageControl();
		const mime = requiredString(params.mime, "mime");
		if (!isRemoteImageMime(mime)) {
			throw new DesktopRemoteError("Remote images require an image MIME type.", "invalid_image");
		}
		const size = params.size;
		if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > REMOTE_IMAGE_MAX_BYTES) {
			throw new DesktopRemoteError("Remote image size is invalid or exceeds 32 MiB.", "invalid_image");
		}
		if (params.name !== undefined && (typeof params.name !== "string" || params.name.length > 512)) {
			throw new DesktopRemoteError("Remote image name is invalid.", "invalid_image");
		}
		this.#pruneImageUploads();
		if (
			this.#imageUploads.size + this.#pendingImageUploadCount >= REMOTE_IMAGE_MAX_UPLOADS ||
			this.#reservedImageUploadBytes + this.#pendingImageUploadBytes + size > REMOTE_IMAGE_MAX_UPLOAD_BYTES
		) {
			throw new DesktopRemoteError("Remote image upload capacity is full.", "upload_budget_exceeded");
		}

		const generation = this.#generation;
		this.#pendingImageUploadCount++;
		this.#pendingImageUploadBytes += size;
		try {
			const response = await this.#route(
				selected.instanceId,
				"image_begin",
				{
					sessionId: selected.sessionId,
					mime,
					size,
					...(typeof params.name === "string" ? { name: params.name } : {}),
				},
				"image_upload",
				selected,
			);
			if (generation !== this.#generation || this.#disposed) {
				throw new DesktopRemoteError("Remote setup changed while beginning the image upload.", "stale_selection");
			}
			const transferId = requiredString(response.transferId, "transferId");
			if (
				!Number.isSafeInteger(response.nextOffset) ||
				response.nextOffset !== 0 ||
				this.#imageUploads.has(transferId)
			) {
				throw new DesktopRemoteError("Remote returned an invalid image transfer.", "invalid_response");
			}
			this.#imageUploads.set(transferId, { target: selected, size, nextOffset: 0, lastActivityAt: Date.now() });
			this.#reservedImageUploadBytes += size;
			return { transferId, nextOffset: 0 };
		} finally {
			this.#pendingImageUploadCount--;
			this.#pendingImageUploadBytes -= size;
		}
	}

	async #sendImageChunk(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params);
		this.#requireImageControl();
		const transferId = requiredString(params.transferId, "transferId");
		const upload = this.#findImageUpload(selected, transferId);
		const offset = params.offset;
		if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
			throw new DesktopRemoteError("Remote image chunk offset is invalid.", "invalid_image_chunk");
		}
		const data = requiredString(params.data, "data");
		const bytes = decodeRemoteImageChunk(data);
		const expectedLength = Math.min(REMOTE_IMAGE_CHUNK_BYTES, upload.size - upload.nextOffset);
		if (!bytes || offset !== upload.nextOffset || expectedLength <= 0 || bytes.byteLength !== expectedLength) {
			throw new DesktopRemoteError("Remote image chunk offset or size is invalid.", "invalid_image_chunk");
		}
		try {
			const response = await this.#route(
				selected.instanceId,
				"image_chunk",
				{ sessionId: selected.sessionId, transferId, offset, data },
				"image_upload",
				selected,
			);
			const nextOffset = offset + bytes.byteLength;
			if (response.transferId !== transferId || response.nextOffset !== nextOffset) {
				this.#removeImageUpload(transferId);
				throw new DesktopRemoteError("Remote returned an invalid image upload offset.", "invalid_response");
			}
			upload.nextOffset = nextOffset;
			upload.lastActivityAt = Date.now();
			return { transferId, nextOffset };
		} catch (error) {
			if (
				error instanceof DesktopRemoteError &&
				["read_only", "transfer_not_found", "invalid_image_chunk", "session_changed"].includes(error.code)
			) {
				this.#removeImageUpload(transferId);
			}
			throw error;
		}
	}

	async #cancelImageUpload(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params, false);
		const transferId = requiredString(params.transferId, "transferId");
		const upload = this.#imageUploads.get(transferId);
		if (upload && !sameRemoteTarget(upload.target, selected)) {
			throw new DesktopRemoteError(
				"The image transfer belongs to a different remote session.",
				"transfer_not_found",
			);
		}
		const response = await this.#route(
			selected.instanceId,
			"image_cancel",
			{ sessionId: selected.sessionId, transferId },
			"ack",
			selected,
		);
		this.#removeImageUpload(transferId);
		return response;
	}

	async #readAttachmentChunk(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params, false);
		const attachmentId = requiredString(params.attachmentId, "attachmentId");
		const offset = params.offset;
		if (
			typeof offset !== "number" ||
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			offset % REMOTE_IMAGE_CHUNK_BYTES !== 0
		) {
			throw new DesktopRemoteError("Remote attachment offset is invalid.", "invalid_request");
		}
		const response = await this.#route(
			selected.instanceId,
			"attachment",
			{ sessionId: selected.sessionId, attachmentId, offset },
			"attachment_chunk",
			selected,
		);
		const mime = response.mime;
		const size = response.size;
		const data = response.data;
		const bytes = typeof data === "string" ? decodeRemoteImageChunk(data) : undefined;
		const expectedLength = typeof size === "number" ? Math.min(REMOTE_IMAGE_CHUNK_BYTES, size - offset) : 0;
		if (
			response.sessionId !== selected.sessionId ||
			response.attachmentId !== attachmentId ||
			response.offset !== offset ||
			typeof size !== "number" ||
			!Number.isSafeInteger(size) ||
			size <= 0 ||
			size > REMOTE_IMAGE_MAX_BYTES ||
			offset >= size ||
			typeof mime !== "string" ||
			!isRemoteImageMime(mime) ||
			!bytes ||
			bytes.byteLength !== expectedLength
		) {
			throw new DesktopRemoteError("Remote returned an invalid attachment chunk.", "invalid_response");
		}
		return { attachmentId, mime, size, offset, data };
	}

	async #sendAction(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params);
		const action = parseRemoteAction(params.action);
		const imageTransferIds = remoteActionImageTransfers(action);
		if (imageTransferIds.length > 0) {
			this.#requireImageControl();
			this.#assertCompleteImageUploads(selected, imageTransferIds);
		}
		let response: JsonObject;
		try {
			response = await this.#route(
				selected.instanceId,
				"action",
				{ sessionId: selected.sessionId, action },
				"ack",
				selected,
			);
		} catch (error) {
			if (error instanceof DesktopRemoteError && ["read_only", "transfer_not_found"].includes(error.code)) {
				for (const transferId of imageTransferIds) this.#removeImageUpload(transferId);
			}
			throw error;
		}
		for (const transferId of imageTransferIds) this.#removeImageUpload(transferId);
		return response;
	}

	#requireImageControl(): void {
		if (!this.#canControl()) {
			throw new DesktopRemoteError("Image uploads require approved remote control.", "read_only");
		}
	}

	#assertCompleteImageUploads(
		target: { computerId: string; instanceId: string; sessionId: string },
		transferIds: readonly string[],
	): void {
		if (transferIds.length > REMOTE_IMAGE_MAX_UPLOADS) {
			throw new DesktopRemoteError("Too many remote images were attached.", "upload_budget_exceeded");
		}
		const seen = new Set<string>();
		for (const transferId of transferIds) {
			if (seen.has(transferId)) {
				throw new DesktopRemoteError(
					"A remote image transfer was referenced more than once.",
					"duplicate_transfer",
				);
			}
			seen.add(transferId);
			const upload = this.#findImageUpload(target, transferId);
			if (upload.nextOffset !== upload.size) {
				throw new DesktopRemoteError("A remote image upload is incomplete.", "image_incomplete");
			}
		}
	}

	#findImageUpload(
		target: { computerId: string; instanceId: string; sessionId: string },
		transferId: string,
	): PendingImageUpload {
		this.#pruneImageUploads();
		const upload = this.#imageUploads.get(transferId);
		if (!upload || !sameRemoteTarget(upload.target, target)) {
			throw new DesktopRemoteError("The remote image transfer is unavailable.", "transfer_not_found");
		}
		return upload;
	}

	#pruneImageUploads(now = Date.now()): void {
		for (const [transferId, upload] of this.#imageUploads) {
			if (now - upload.lastActivityAt >= REMOTE_IMAGE_UPLOAD_IDLE_MS) this.#removeImageUpload(transferId);
		}
	}

	#removeImageUpload(transferId: string): void {
		const upload = this.#imageUploads.get(transferId);
		if (!upload) return;
		this.#imageUploads.delete(transferId);
		this.#reservedImageUploadBytes = Math.max(0, this.#reservedImageUploadBytes - upload.size);
	}

	#clearImageUploads(): void {
		this.#imageUploads.clear();
		this.#reservedImageUploadBytes = 0;
	}

	async #requestControl(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params);
		const action = parseControlRequestAction(params.action);
		return this.#route(
			selected.instanceId,
			"control_request",
			{ sessionId: selected.sessionId, action },
			"ack",
			selected,
		);
	}

	async #decideControl(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params);
		const requestId = requiredString(params.requestId, "requestId");
		const decision = requiredString(params.decision, "decision");
		if (!["allow_10m", "allow_session", "deny"].includes(decision)) {
			throw new DesktopRemoteError("Invalid control decision.", "invalid_request");
		}
		return this.#route(
			selected.instanceId,
			"control_decide",
			{ sessionId: selected.sessionId, requestId, decision },
			"ack",
			selected,
		);
	}

	async #revokeControl(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params);
		const grantId = requiredString(params.grantId, "grantId");
		return this.#route(
			selected.instanceId,
			"control_revoke",
			{ sessionId: selected.sessionId, grantId },
			"ack",
			selected,
		);
	}

	async #newSession(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params);
		return this.#route(
			selected.instanceId,
			"action",
			{
				sessionId: selected.sessionId,
				action: { kind: "new_session" },
			},
			"ack",
			selected,
		);
	}

	async #report(params: JsonObject): Promise<RemoteUsageReport | RemoteDashboardReport> {
		const computerId = requiredString(params.computerId, "computerId");
		const instanceId = requiredString(params.instanceId, "instanceId");
		this.#requireOnlineInstance(computerId, instanceId);
		const report = params.report === "usage" ? "usage" : params.report === "dashboard" ? "dashboard" : undefined;
		if (!report) throw new DesktopRemoteError("Unknown report type.", "invalid_request");
		const fields: JsonObject = { computerId, instanceId, report };
		if (report === "usage") {
			if (params.refresh === true) fields.refresh = true;
		} else {
			const range = optionalString(params.range) ?? "24h";
			if (!isDashboardRange(range)) throw new DesktopRemoteError("Unsupported dashboard range.", "invalid_range");
			fields.range = range;
		}
		const response = await this.#route(instanceId, "report", fields, "report");
		if (response.report !== report || !isObject(response.data)) {
			throw new DesktopRemoteError("Remote returned an invalid report.", "invalid_report");
		}
		return response.data as unknown as RemoteUsageReport | RemoteDashboardReport;
	}

	async #setSessionOpen(params: JsonObject): Promise<JsonObject> {
		const selected = this.#requireSelected(params);
		const open = requiredBoolean(params.open, "open");
		if (this.#controlMode() !== "owner") {
			throw new DesktopRemoteError("Only the session owner can change open-control state.", "owner_required");
		}
		const response = await this.#route(
			selected.instanceId,
			"control_open",
			{ sessionId: selected.sessionId, open },
			"ack",
			selected,
		);
		// The property remains server-authoritative: only control_state/snapshot updates it.
		return response;
	}

	async #route(
		instanceId: string,
		type: string,
		fields: JsonObject,
		expected: string,
		target?: { computerId: string; instanceId: string; sessionId: string },
	): Promise<JsonObject> {
		const { wire } = await this.#ensureConnected();
		if (target) {
			if (!this.#matchesSelected(target)) {
				throw new DesktopRemoteError(
					"The remote selection changed before sending the operation.",
					"stale_selection",
				);
			}
			this.#assertOnlineInstance(target);
		}
		const id = randomUUID();
		const delivery = this.#waitForDelivery(id, expected);
		try {
			wire.send({
				type: "send",
				instanceId,
				payload: { type, id, ...fields },
			});
			const response = await delivery;
			if (expected === "ack") {
				if (typeof response.accepted !== "boolean") {
					throw new DesktopRemoteError("Remote returned an invalid action acknowledgement.", "invalid_response");
				}
				if (!response.accepted) {
					throw new DesktopRemoteError(
						typeof response.message === "string" ? response.message : "Remote rejected the action.",
						typeof response.code === "string" ? response.code : "action_rejected",
					);
				}
			}
			return response;
		} catch (error) {
			this.#cancelDelivery(id, error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
	}

	#waitForDelivery(id: string, expected: string): Promise<JsonObject> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#deliveryWaiters.delete(id);
				reject(new Error("Remote session request timed out."));
			}, REQUEST_TIMEOUT_MS);
			this.#deliveryWaiters.set(id, {
				timer,
				resolve: frame => {
					if (frame.type !== expected) reject(new Error("Remote returned an unexpected session response."));
					else resolve(frame);
				},
				reject,
			});
		});
	}

	#cancelDelivery(id: string, error: Error): void {
		const waiter = this.#deliveryWaiters.get(id);
		if (!waiter) return;
		clearTimeout(waiter.timer);
		this.#deliveryWaiters.delete(id);
		waiter.reject(error);
	}

	async #ensureConnected(): Promise<{ wire: DesktopRemoteWire }> {
		if (this.#wire?.isOpen) return { wire: this.#wire };
		if (!this.#config) throw new DesktopRemoteError("Set up OMP Remote first.", "not_configured");
		await this.#connectStoredConfig();
		if (!this.#wire?.isOpen) throw new DesktopRemoteError("Remote is not connected.", "disconnected");
		return { wire: this.#wire };
	}

	#requireSelected(
		params: JsonObject,
		requireSubscription = true,
	): { computerId: string; instanceId: string; sessionId: string } {
		const target = parseTarget(params);
		if (!this.#matchesSelected(target)) {
			throw new DesktopRemoteError(
				"The remote selection changed; select the target session again.",
				"stale_selection",
			);
		}
		this.#assertOnlineInstance(target);
		if (requireSubscription && !this.#subscriptionReady) {
			throw new DesktopRemoteError("The selected remote session is not subscribed yet.", "not_subscribed");
		}
		return target;
	}

	#assertOnlineInstance(target: { computerId: string; instanceId: string; sessionId: string }): void {
		const instance = this.#instances.find(
			item => item.computerId === target.computerId && item.instanceId === target.instanceId,
		);
		if (!instance?.online || instance.sessionId !== target.sessionId) {
			throw new DesktopRemoteError("The selected remote session is no longer online.", "session_unavailable");
		}
	}

	#requireOnlineInstance(computerId: string, instanceId: string): void {
		const instance = this.#instances.find(item => item.computerId === computerId && item.instanceId === instanceId);
		if (!instance?.online) {
			throw new DesktopRemoteError("The selected remote instance is no longer online.", "instance_offline");
		}
	}

	#matchesSelected(target: { computerId: string; instanceId: string; sessionId: string }): boolean {
		return (
			this.#selected?.computerId === target.computerId &&
			this.#selected.instanceId === target.instanceId &&
			this.#selected.sessionId === target.sessionId
		);
	}

	#replaceInstances(values: unknown[]): void {
		const previous = this.#selected;
		const previousInstances = this.#instances;
		const previousComputers = this.#computeComputers();
		this.#instances = values
			.flatMap(value => {
				const instance = toRemoteInstance(value);
				return instance ? [instance] : [];
			})
			.sort(compareInstances);
		const nextComputers = this.#computeComputers();
		const instancesChanged = JSON.stringify(previousInstances) !== JSON.stringify(this.#instances);
		const computersChanged = JSON.stringify(previousComputers) !== JSON.stringify(nextComputers);
		this.#selected = this.#selected
			? this.#instances.some(
					item =>
						item.instanceId === this.#selected!.instanceId &&
						item.computerId === this.#selected!.computerId &&
						item.sessionId === this.#selected!.sessionId &&
						item.online,
				)
				? this.#selected
				: undefined
			: undefined;
		if (!this.#selected) {
			this.#subscriptionReady = false;
			this.#sessionOpen = false;
			this.#rights = undefined;
		}
		if (instancesChanged) this.#emit("instancesChanged", { instances: this.#instances });
		if (computersChanged) this.#emit("computersChanged", { computers: nextComputers });
		if (instancesChanged || previous !== this.#selected) {
			this.#emit("sessionChanged", { selectedSession: this.#selectedSession() });
		}
		if (previous && !this.#selected) {
			this.#emit("controlChanged", {
				...previous,
				controlMode: "read",
				canControl: false,
				sessionOpen: false,
			});
		}
	}

	#upsertInstance(value: JsonObject): void {
		const instance = toRemoteInstance(value);
		if (!instance) return;
		const previous = this.#selected;
		const previousInstances = this.#instances;
		const previousComputers = this.#computeComputers();
		this.#instances = this.#instances.filter(item => item.instanceId !== instance.instanceId);
		if (instance.online) this.#instances.push(instance);
		this.#instances.sort(compareInstances);
		const nextComputers = this.#computeComputers();
		const instancesChanged = JSON.stringify(previousInstances) !== JSON.stringify(this.#instances);
		const computersChanged = JSON.stringify(previousComputers) !== JSON.stringify(nextComputers);
		if (
			this.#selected?.instanceId === instance.instanceId &&
			(!instance.online ||
				this.#selected.computerId !== instance.computerId ||
				this.#selected.sessionId !== instance.sessionId)
		) {
			this.#selected = undefined;
			this.#subscriptionReady = false;
			this.#sessionOpen = false;
			this.#rights = undefined;
		}
		if (instancesChanged) this.#emit("instancesChanged", { instances: this.#instances });
		if (computersChanged) this.#emit("computersChanged", { computers: nextComputers });
		if (instancesChanged || previous !== this.#selected) {
			this.#emit("sessionChanged", { selectedSession: this.#selectedSession() });
		}
		if (previous && !this.#selected) {
			this.#emit("controlChanged", {
				...previous,
				controlMode: "read",
				canControl: false,
				sessionOpen: false,
			});
		}
	}

	#computeComputers(): JsonObject[] {
		const computers = new Map<string, JsonObject>();
		for (const instance of this.#instances) {
			computers.set(instance.computerId, {
				computerId: instance.computerId,
				label: instance.computerLabel,
				ownerId: instance.ownerId,
				ownerName: instance.ownerName,
				online: instance.online,
			});
		}
		return [...computers.values()].sort((left, right) =>
			String(left.computerId).localeCompare(String(right.computerId)),
		);
	}

	#selectedSession(): JsonObject | undefined {
		if (!this.#selected) return undefined;
		const instance = this.#instances.find(
			item => item.instanceId === this.#selected!.instanceId && item.computerId === this.#selected!.computerId,
		);
		return {
			key: `remote:${this.#selected.computerId}:${this.#selected.instanceId}:${this.#selected.sessionId}`,
			source: "remote",
			computerId: this.#selected.computerId,
			instanceId: this.#selected.instanceId,
			sessionId: this.#selected.sessionId,
			title: instance?.status.title ?? "",
			project: instance?.status.project ?? "",
			state: instance?.status.state ?? "idle",
			online: instance?.online === true,
			controlOpen: this.#sessionOpen,
			controlMode: this.#controlMode(),
			canControl: this.#canControl(),
			rights: this.#rights,
		};
	}

	#controlMode(): string {
		return typeof this.#rights?.mode === "string" ? this.#rights.mode : "read";
	}

	#canControl(): boolean {
		return this.#controlMode() === "owner" || this.#controlMode() === "control";
	}

	#emitState(): void {
		const state = {
			configured: this.#config !== undefined,
			connected: this.#wire?.isOpen === true,
			identityName: this.#config?.name,
			deviceId: this.#config?.deviceId,
		};
		this.#emit("stateChanged", state);
		if (this.#config) this.#emit("settingsChanged", { settings: this.getSettings() });
	}

	#emit(event: string, data: JsonObject): void {
		if (!this.#disposed) this.#onEvent(event, data);
	}

	#emitError(error: unknown): void {
		const code = error instanceof DesktopRemoteError ? error.code : "remote_error";
		const message = error instanceof Error ? error.message : String(error);
		this.#emit("errorOccurred", { code, message });
	}

	#onDisconnected(): void {
		if (this.#disposed) return;
		this.#wire = undefined;
		this.#failDeliveryWaiters(new Error("Remote connection closed."));
		if (this.#selected) {
			this.#subscriptionReady = false;
			this.#rights = undefined;
			this.#sessionOpen = false;
			this.#emit("controlChanged", {
				computerId: this.#selected.computerId,
				instanceId: this.#selected.instanceId,
				sessionId: this.#selected.sessionId,
				controlMode: "read",
				canControl: false,
				sessionOpen: false,
			});
			this.#emit("sessionChanged", { selectedSession: this.#selectedSession() });
		}
		this.#emitState();
		if (!this.#credentialRevoked) this.#scheduleReconnect();
	}

	#scheduleReconnect(): void {
		if (this.#disposed || !this.#config || this.#reconnectTimer) return;
		const delay = this.#reconnectDelay;
		this.#reconnectDelay = Math.min(30_000, this.#reconnectDelay * 2);
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = undefined;
			void this.#connectStoredConfig()
				.then(() => {
					this.#emitState();
				})
				.catch(error => {
					this.#emitError(error);
					if (isTerminalCredentialError(error)) this.#credentialRevoked = true;
					else this.#scheduleReconnect();
				});
		}, delay);
	}

	#clearReconnectTimer(): void {
		if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = undefined;
	}

	#failDeliveryWaiters(error: Error): void {
		for (const id of this.#deliveryWaiters.keys()) this.#cancelDelivery(id, error);
	}
}

export async function runDesktopRemoteStdio(agentDir: string): Promise<void> {
	const backend = new DesktopRemoteBackend({
		agentDir,
		onEvent: (event, data) => writeProtocolLine({ event, data }),
	});
	try {
		await backend.start();
		const input = process.stdin;
		let buffer = "";
		for await (const chunk of input) {
			buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
			if (Buffer.byteLength(buffer, "utf8") > MAX_FRAME_BYTES) {
				writeProtocolLine({
					event: "errorOccurred",
					data: { code: "frame_too_large", message: "IPC frame exceeds 4 MiB." },
				});
				buffer = "";
				continue;
			}
			let newline: number;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line) void handleProtocolLine(backend, line);
			}
		}
		if (buffer.trim()) await handleProtocolLine(backend, buffer.trim());
	} finally {
		backend.dispose();
	}
}

async function handleProtocolLine(backend: DesktopRemoteBackend, line: string): Promise<void> {
	let request: unknown;
	try {
		request = JSON.parse(line);
	} catch {
		writeProtocolLine({ id: "", ok: false, error: { code: "invalid_json", message: "Invalid JSON request." } });
		return;
	}
	if (!isObject(request) || typeof request.id !== "string" || typeof request.method !== "string") {
		writeProtocolLine({
			id: isObject(request) && typeof request.id === "string" ? request.id : "",
			ok: false,
			error: { code: "invalid_request", message: "Request needs string id and method." },
		});
		return;
	}
	try {
		const result = await backend.handle(request.method, isObject(request.params) ? request.params : {});
		writeProtocolLine({ id: request.id, ok: true, result: result ?? null });
	} catch (error) {
		writeProtocolLine({
			id: request.id,
			ok: false,
			error: {
				code: error instanceof DesktopRemoteError ? error.code : "remote_error",
				message: error instanceof Error ? error.message : String(error),
			},
		});
	}
}

function writeProtocolLine(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value)}\n`);
}

const LOCAL_HOST_SETUP_HOST: RemoteDesktopHost = {
	getSessionId: () => undefined,
	getStatus: () => ({ sessionId: "", project: "", title: "", state: "idle" }),
	getSnapshot: () => ({ blocks: [], agents: [], todos: [] }),
	subscribe: () => () => {},
	applyAction: async () => {},
	createSession: async () => undefined,
};

function emptyHostSettings(): JsonObject {
	return { configured: false, paired: false, enabled: false };
}

function parseTarget(value: JsonObject): { computerId: string; instanceId: string; sessionId: string } {
	return {
		computerId: requiredString(value.computerId, "computerId"),
		instanceId: requiredString(value.instanceId, "instanceId"),
		sessionId: requiredString(value.sessionId, "sessionId"),
	};
}

function configPath(agentDir: string): string {
	return path.join(agentDir, "remote", CONFIG_FILE);
}

function secretName(config: Pick<DesktopClientConfig, "identityId" | "deviceId">): string {
	return `${config.identityId}:${config.deviceId}`;
}

async function readClientConfig(agentDir: string): Promise<DesktopClientConfig | undefined> {
	let raw: string;
	try {
		raw = await fs.readFile(configPath(agentDir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new DesktopRemoteError("桌面 Remote 设置文件格式无效。", "invalid_config");
	}
	if (!isClientConfig(value)) throw new DesktopRemoteError("桌面 Remote 设置无效，请重新设置。", "invalid_config");
	remoteWebSocketUrl(value.address);
	await enforceMode(configPath(agentDir), 0o600);
	await enforceMode(path.dirname(configPath(agentDir)), 0o700);
	return value;
}

async function writeClientConfig(agentDir: string, config: DesktopClientConfig): Promise<void> {
	const directory = path.dirname(configPath(agentDir));
	const file = configPath(agentDir);
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	await enforceMode(directory, 0o700);
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		const handle = await fs.open(temporary, "wx", 0o600);
		try {
			await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(temporary, file);
		await enforceMode(file, 0o600);
	} catch (error) {
		await fs.rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
}

async function loadClientCredential(config: DesktopClientConfig): Promise<string | undefined> {
	if (config.credentialStorage === "file") return config.credential;
	if (!(await credentialVaultAvailable())) return undefined;
	return (await Bun.secrets.get({ service: CREDENTIAL_SERVICE, name: secretName(config) })) ?? undefined;
}

async function removeClientCredential(config: DesktopClientConfig): Promise<void> {
	await Bun.secrets.delete({ service: CREDENTIAL_SERVICE, name: secretName(config) });
}

async function enforceMode(file: string, mode: number): Promise<void> {
	const stat = await fs.stat(file);
	if ((stat.mode & 0o777) !== mode) await fs.chmod(file, mode);
}

function isClientConfig(value: unknown): value is DesktopClientConfig {
	if (!isObject(value)) return false;
	return (
		typeof value.address === "string" &&
		typeof value.identityId === "string" &&
		typeof value.deviceId === "string" &&
		typeof value.name === "string" &&
		typeof value.label === "string" &&
		(value.credentialStorage === "platform"
			? value.credential === undefined
			: value.credentialStorage === "file" && typeof value.credential === "string" && value.credential.length > 0) &&
		(value.computer === undefined || isComputer(value.computer))
	);
}

function isRemoteDevice(value: unknown): value is RemoteDevice {
	if (!isObject(value)) return false;
	return (
		typeof value.deviceId === "string" &&
		(value.kind === "phone" || value.kind === "desktop") &&
		typeof value.label === "string" &&
		typeof value.createdAt === "number" &&
		(value.computer === undefined || isComputer(value.computer))
	);
}

function compareInstances(left: RemoteInstance, right: RemoteInstance): number {
	return left.computerId.localeCompare(right.computerId) || left.instanceId.localeCompare(right.instanceId);
}

function isComputer(value: unknown): value is NonNullable<DesktopClientConfig["computer"]> {
	return (
		isObject(value) &&
		typeof value.computerId === "string" &&
		typeof value.label === "string" &&
		typeof value.enabled === "boolean"
	);
}

function toRemoteInstance(value: unknown): RemoteInstance | undefined {
	if (!isObject(value) || !isObject(value.status)) return undefined;
	if (
		typeof value.instanceId !== "string" ||
		typeof value.computerId !== "string" ||
		typeof value.computerLabel !== "string" ||
		typeof value.ownerId !== "string" ||
		typeof value.ownerName !== "string" ||
		typeof value.online !== "boolean" ||
		typeof value.status.sessionId !== "string" ||
		typeof value.status.project !== "string" ||
		typeof value.status.title !== "string" ||
		!["working", "waiting", "idle"].includes(String(value.status.state))
	) {
		return undefined;
	}
	return {
		instanceId: value.instanceId,
		computerId: value.computerId,
		computerLabel: value.computerLabel,
		ownerId: value.ownerId,
		ownerName: value.ownerName,
		online: value.online,
		status: value.status as unknown as RemoteInstanceStatus,
		key: `remote:${value.computerId}:${value.instanceId}:${value.status.sessionId}`,
		source: "remote",
		sessionId: value.status.sessionId,
	};
}

function remoteActionImageTransfers(action: RemoteAction): string[] {
	if (!("images" in action) || action.images === undefined) return [];
	if (!Array.isArray(action.images) || action.images.length > REMOTE_IMAGE_MAX_UPLOADS) {
		throw new DesktopRemoteError(
			"Remote image attachments are invalid or exceed the per-action limit.",
			"upload_budget_exceeded",
		);
	}
	return action.images.map(image => {
		const transferId = isObject(image) ? optionalString(image.transferId) : undefined;
		if (!transferId || transferId.length > 128) {
			throw new DesktopRemoteError("Remote image transfer reference is invalid.", "invalid_action");
		}
		return transferId;
	});
}

function decodeRemoteImageChunk(value: string): Uint8Array | undefined {
	const maximumEncodedLength = Math.ceil(REMOTE_IMAGE_CHUNK_BYTES / 3) * 4;
	if (
		value.length === 0 ||
		value.length > maximumEncodedLength ||
		!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
	) {
		return undefined;
	}
	const bytes = Buffer.from(value, "base64");
	return bytes.byteLength > 0 && bytes.byteLength <= REMOTE_IMAGE_CHUNK_BYTES && bytes.toString("base64") === value
		? bytes
		: undefined;
}

function isRemoteImageMime(value: string): boolean {
	return /^image\/[a-z0-9][a-z0-9.+-]{0,63}$/i.test(value);
}

function sameRemoteTarget(
	left: { computerId: string; instanceId: string; sessionId: string },
	right: { computerId: string; instanceId: string; sessionId: string },
): boolean {
	return (
		left.computerId === right.computerId && left.instanceId === right.instanceId && left.sessionId === right.sessionId
	);
}

function parseRemoteAction(value: unknown): RemoteAction {
	if (!isObject(value) || typeof value.kind !== "string") {
		throw new DesktopRemoteError("Remote action is invalid.", "invalid_action");
	}
	if (["send", "steer", "queue"].includes(value.kind)) {
		if (typeof value.text !== "string")
			throw new DesktopRemoteError("Remote action text is required.", "invalid_action");
		return value as unknown as RemoteAction;
	}
	if (value.kind === "prompt_preset") {
		if (typeof value.preset !== "string")
			throw new DesktopRemoteError("Prompt preset name is required.", "invalid_action");
		return value as unknown as RemoteAction;
	}
	if (value.kind === "global_fast") {
		if (!Object.hasOwn(value, "enabled")) return { kind: "global_fast" };
		if (typeof value.enabled !== "boolean")
			throw new DesktopRemoteError("Global Fast needs an on/off value.", "invalid_action");
		return { kind: "global_fast", enabled: value.enabled };
	}
	if (value.kind === "set_imagine") {
		if (typeof value.enabled !== "boolean")
			throw new DesktopRemoteError("Imagine mode needs an on/off value.", "invalid_action");
		return { kind: "set_imagine", enabled: value.enabled };
	}
	if (["interrupt", "new_session", "ask", "model", "effort", "btw", "compact", "rewind"].includes(value.kind)) {
		return value as unknown as RemoteAction;
	}
	throw new DesktopRemoteError("Unsupported remote action.", "invalid_action");
}

function parseControlRequestAction(value: unknown): string {
	const action = typeof value === "string" ? value : isObject(value) ? value.kind : undefined;
	const allowed = new Set([
		"send",
		"steer",
		"queue",
		"interrupt",
		"new_session",
		"ask",
		"model",
		"effort",
		"set_imagine",
		"prompt_preset",
		"btw",
		"project_files",
		"compact",
		"rewind",
	]);
	if (typeof action !== "string" || !allowed.has(action)) {
		throw new DesktopRemoteError("Remote control action kind is invalid.", "invalid_action");
	}
	return action;
}

function isDashboardRange(value: string): value is DashboardReportRange {
	return ["1h", "24h", "2d", "3d", "7d", "30d", "90d", "all"].includes(value);
}

function isTerminalCredentialError(error: unknown): boolean {
	return (
		error instanceof DesktopRemoteError &&
		["device_revoked", "credential_revoked", "credential_unavailable", "invalid_credential", "revoked"].includes(
			error.code,
		)
	);
}

function requiredString(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new DesktopRemoteError(`The ${field} field is required.`, "invalid_request");
	}
	return value;
}

function requiredBoolean(value: unknown, field: string): boolean {
	if (typeof value !== "boolean") {
		throw new DesktopRemoteError(`The ${field} field must be a boolean.`, "invalid_request");
	}
	return value;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
