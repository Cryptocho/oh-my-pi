import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RemoteControlRequest, RemoteDesktopHost } from "./protocol";
import type { RemoteReportHandler } from "./report-provider";
import {
	RemoteConnection,
	RemoteConnectionError,
	type RemoteAuthenticatedDevice,
	type RemoteComputer,
} from "./connection";
import { RemoteDesktopActionLedger, RemoteDesktopController } from "./desktop-controller";
import {
	loadRemoteCredential,
	readRemoteConfig,
	remoteCredentialVaultAvailable,
	removeRemoteCredential,
	storeRemoteCredential,
	writeRemoteConfig,
	type RemoteCredentialStorage,
	type RemoteDesktopConfig,
} from "./store";

export interface RemoteDesktopRuntimeOptions {
	agentDir: string;
	host: RemoteDesktopHost;
	reports?: RemoteReportHandler;
	onStatus?: (message: string) => void;
}

interface RegistrationWaiter {
	sessionId: string;
	resolve: () => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
	signal?: AbortSignal;
	onAbort?: () => void;
}

/** Owns one per-process relay connection and its live session controller. */
export class RemoteDesktopRuntime {
	readonly #agentDir: string;
	readonly #host: RemoteDesktopHost;
	readonly #reports: RemoteReportHandler | undefined;
	readonly #onStatus: (message: string) => void;
	readonly #instanceId = randomUUID();
	readonly #ledger = new RemoteDesktopActionLedger();
	readonly #registrationWaiters = new Set<RegistrationWaiter>();
	#config: RemoteDesktopConfig | undefined;
	#connection: RemoteConnection | undefined;
	#controller: RemoteDesktopController | undefined;
	#unsubscribeFrames: (() => void) | undefined;
	#reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	#pairingTimer: ReturnType<typeof setTimeout> | undefined;
	#configReloadTimer: ReturnType<typeof setTimeout> | undefined;
	#agentDirWatcher: fs.FSWatcher | undefined;
	#remoteDirWatcher: fs.FSWatcher | undefined;
	#connectionGeneration = 0;
	#reconnectDelay = 1_000;
	#stopped = false;
	#started = false;

	constructor(options: RemoteDesktopRuntimeOptions) {
		this.#agentDir = options.agentDir;
		this.#host = options.host;
		this.#reports = options.reports;
		this.#onStatus = options.onStatus ?? (() => {});
	}

	get isConnected(): boolean {
		return this.#connection?.isOpen === true;
	}

	get instanceId(): string {
		return this.#instanceId;
	}

	get isPaired(): boolean {
		return !!this.#config?.computer?.computerId;
	}

	get isEnabled(): boolean {
		return this.#config?.enabled === true;
	}

	get computer(): RemoteComputer | undefined {
		return this.#config?.computer;
	}

	get identityName(): string | undefined {
		return this.#config?.name;
	}

	getControlOpen(sessionId: string): boolean | undefined {
		if (this.#host.getSessionId() !== sessionId) return undefined;
		return this.#controller?.getControlOpen(sessionId);
	}

	setControlOpen(sessionId: string, open: boolean): boolean | undefined {
		if (this.#host.getSessionId() !== sessionId) return undefined;
		return this.#controller?.setControlOpen(sessionId, open);
	}

	getControlRequests(sessionId: string): RemoteControlRequest[] | undefined {
		if (this.#host.getSessionId() !== sessionId) return undefined;
		return this.#controller?.getControlRequests(sessionId);
	}

	/** Resolve only after the relay acknowledges this exact live session's instance registration. */
	waitUntilRegistered(sessionId: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
		if (!sessionId) return Promise.reject(new Error("Cannot wait for a Remote registration without a session ID."));
		if (this.#stopped || !this.#started) return Promise.reject(new Error("Remote runtime is not active."));
		if (this.#host.getSessionId() !== sessionId) {
			return Promise.reject(new Error("The active OMP session does not match the requested Remote registration."));
		}
		if (this.#controller?.isRegistered) return Promise.resolve();
		if (!this.#config?.enabled || !this.#config.computer?.computerId || !this.#config.computer.enabled) {
			return Promise.reject(new Error("OMP Remote is not paired and enabled for this session."));
		}
		const timeoutMs = options.timeoutMs ?? 90_000;
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
			return Promise.reject(new Error("Remote registration timeout must be a positive integer."));
		}
		if (options.signal?.aborted) {
			return Promise.reject(
				options.signal.reason instanceof Error
					? options.signal.reason
					: new Error("Remote registration wait was cancelled."),
			);
		}
		return new Promise((resolve, reject) => {
			const waiter: RegistrationWaiter = {
				sessionId,
				resolve,
				reject,
				timer: setTimeout(() => {
					this.#settleRegistrationWaiter(
						waiter,
						new Error("Timed out waiting for the relay to register the OMP session."),
					);
				}, timeoutMs),
				...(options.signal ? { signal: options.signal } : {}),
			};
			if (options.signal) {
				const signal = options.signal;
				waiter.onAbort = () => {
					const reason = signal.reason;
					this.#settleRegistrationWaiter(
						waiter,
						reason instanceof Error ? reason : new Error("Remote registration wait was cancelled."),
					);
				};
				signal.addEventListener("abort", waiter.onAbort, { once: true });
			}
			this.#registrationWaiters.add(waiter);
			if (this.#controller?.isRegistered) {
				this.#settleRegistrationWaiter(waiter);
			} else {
				this.#startController();
			}
		});
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#stopped = false;
		this.#watchRemoteConfig();
		this.#config = await readRemoteConfig(this.#agentDir);
		if (!this.#config?.enabled || !this.#config.computer?.computerId || !this.#config.computer.enabled) return;
		void this.#connectStoredConfig();
	}

	async setup(options: {
		address: string;
		code: string;
		name?: string;
		label: string;
		allowFileFallback?: boolean;
		requestName?: () => Promise<string | undefined>;
	}): Promise<{ pairing?: { code: string; expiresAt: number }; credentialStorage: RemoteCredentialStorage }> {
		const vaultAvailable = await remoteCredentialVaultAvailable();
		if (!vaultAvailable && !options.allowFileFallback) {
			throw new Error(
				"Platform secure storage is unavailable. Re-run /remote setup and explicitly approve the restricted file fallback.",
			);
		}
		const credentialStorage: RemoteCredentialStorage = vaultAvailable ? "platform" : "file";
		this.#clearReconnectTimer();
		this.#stopController();
		this.#stopConnection();
		const previous = this.#config ?? (await readRemoteConfig(this.#agentDir).catch(() => undefined));
		const generation = this.#connectionGeneration;
		const client = new RemoteConnection(options.address);
		let activated: Awaited<ReturnType<RemoteConnection["activate"]>>;
		try {
			const name = options.name?.trim() || undefined;
			try {
				activated = await client.activate({ code: options.code, name, label: options.label });
			} catch (error) {
				if (
					!(error instanceof RemoteConnectionError) ||
					error.code !== "name_required" ||
					name !== undefined ||
					!options.requestName
				) {
					throw error;
				}
				const requestedName = (await options.requestName())?.trim();
				if (!requestedName) throw new Error("Remote setup was cancelled.");
				activated = await client.activate({ code: options.code, name: requestedName, label: options.label });
			}
		} catch (error) {
			client.close();
			throw error;
		}
		if (generation !== this.#connectionGeneration || this.#stopped) {
			client.close();
			throw new Error("Remote setup was cancelled.");
		}
		const { credential, device } = activated;
		const config: RemoteDesktopConfig = {
			address: options.address.trim(),
			identityId: device.identityId,
			deviceId: device.deviceId,
			name: device.name,
			label: device.label,
			computer: device.computer,
			enabled: device.computer?.enabled === true,
			credentialStorage,
			...(credentialStorage === "file" ? { credential } : {}),
		};
		const reusesPlatformCredential =
			previous?.credentialStorage === "platform" &&
			previous.identityId === config.identityId &&
			previous.deviceId === config.deviceId;
		try {
			if (credentialStorage === "platform") await storeRemoteCredential(config, credential);
			await writeRemoteConfig(this.#agentDir, config);
		} catch (error) {
			if (credentialStorage === "platform" && !reusesPlatformCredential) {
				await removeRemoteCredential(config).catch(() => {});
			}
			client.close();
			throw error;
		}
		this.#config = config;
		if (
			previous?.credentialStorage === "platform" &&
			(credentialStorage !== "platform" ||
				previous.identityId !== config.identityId ||
				previous.deviceId !== config.deviceId)
		) {
			if (vaultAvailable) await removeRemoteCredential(previous).catch(() => {});
		}
		this.#attach(client, device);
		if (device.computer?.computerId) {
			this.#startController();
			return { credentialStorage };
		}
		try {
			const pairing = await client.pairBegin(options.label);
			this.#armPairingExpiry(pairing.expiresAt);
			return { pairing, credentialStorage };
		} catch (error) {
			this.#stopConnection();
			throw error;
		}
	}

	async beginPairing(): Promise<{ code: string; expiresAt: number }> {
		const { client, config } = await this.#ensureConnected();
		if (config.computer?.computerId) throw new Error("This computer is already paired.");
		const pairing = await client.pairBegin(config.label);
		this.#armPairingExpiry(pairing.expiresAt);
		return pairing;
	}

	async cancelPairing(): Promise<void> {
		if (this.#connection?.isOpen) await this.#connection.pairCancel();
		this.#clearPairingTimer();
		this.#stopConnection();
	}

	async setEnabled(enabled: boolean): Promise<void> {
		const { client, config } = await this.#ensureConnected();
		if (!config.computer?.computerId) {
			if (enabled) throw new Error("Pair this computer before enabling remote access.");
			this.#config = { ...config, enabled: false };
			await writeRemoteConfig(this.#agentDir, this.#config);
			this.#stopController();
			this.#stopConnection();
			return;
		}
		const computer = await client.setEnabled(enabled);
		this.#config = { ...config, enabled, computer };
		await writeRemoteConfig(this.#agentDir, this.#config);
		if (enabled) {
			this.#startController();
		} else {
			this.#stopController();
			this.#stopConnection();
		}
	}

	async listDevices(): Promise<Awaited<ReturnType<RemoteConnection["getDevices"]>>> {
		const { client } = await this.#ensureConnected();
		try {
			return await client.getDevices();
		} finally {
			if (!this.#config?.enabled || this.#config.computer?.enabled === false) this.#stopConnection();
		}
	}

	async revokeDevice(deviceId: string): Promise<void> {
		const { client } = await this.#ensureConnected();
		try {
			await client.revokeDevice(deviceId);
		} finally {
			if (!this.#config?.enabled || this.#config.computer?.enabled === false) this.#stopConnection();
		}
	}

	decideControlRequest(requestId: string, decision: "allow_10m" | "allow_session" | "deny"): boolean {
		return this.#controller?.decideControlRequest(requestId, decision) ?? false;
	}

	decideControlRequestForSession(
		sessionId: string,
		requestId: string,
		decision: "allow_10m" | "allow_session" | "deny",
	): boolean | undefined {
		if (this.#host.getSessionId() !== sessionId) return undefined;
		if (!this.#controller) return undefined;
		return this.#controller.decideControlRequest(requestId, decision, sessionId);
	}

	revokeGrant(grantId: string): boolean {
		return this.#controller?.revokeGrant(grantId) ?? false;
	}

	dispose(): void {
		this.#stopped = true;
		this.#started = false;
		this.#clearReconnectTimer();
		this.#stopConfigWatchers();
		this.#stopController();
		this.#stopConnection();
	}

	async #ensureConnected(): Promise<{ client: RemoteConnection; config: RemoteDesktopConfig }> {
		const config = this.#config ?? (await readRemoteConfig(this.#agentDir));
		if (!config) throw new Error("Run /remote setup first.");
		this.#config = config;
		if (this.#connection?.isOpen) return { client: this.#connection, config };
		const client = new RemoteConnection(config.address);
		const generation = this.#connectionGeneration;
		try {
			const credential = await loadRemoteCredential(config);
			if (!credential) throw new Error("The stored Remote credential is unavailable. Re-run /remote setup.");
			await client.open();
			const device = await client.authenticate(credential);
			this.#assertSameDevice(config, device);
			if (generation !== this.#connectionGeneration || this.#stopped) {
				client.close();
				throw new Error("Remote connection attempt was superseded.");
			}
			this.#attach(client, device);
			return { client, config };
		} catch (error) {
			client.close();
			throw error;
		}
	}

	async #connectStoredConfig(): Promise<void> {
		const config = this.#config;
		if (!config || this.#stopped) return;
		if (this.#connection?.isOpen) {
			if (config.enabled && config.computer?.enabled) this.#startController();
			return;
		}
		const generation = this.#connectionGeneration;
		try {
			const { client, device } = await this.#authenticate(config);
			if (generation !== this.#connectionGeneration || this.#stopped) {
				client.close();
				return;
			}
			if (device.computer && !device.computer.enabled) {
				this.#config = { ...config, enabled: false, computer: device.computer };
				await writeRemoteConfig(this.#agentDir, this.#config);
				this.#stopController();
				client.close();
				return;
			}
			if (!device.computer?.computerId) {
				this.#stopController();
				client.close();
				return;
			}
			this.#config = { ...config, computer: device.computer };
			await writeRemoteConfig(this.#agentDir, this.#config);
			this.#attach(client, device);
			this.#startController();
			this.#reconnectDelay = 1_000;
		} catch (error) {
			if (
				error instanceof RemoteConnectionError &&
				["device_revoked", "credential_revoked", "invalid_credential", "revoked"].includes(error.code ?? "")
			) {
				this.#config = { ...config, enabled: false };
				await writeRemoteConfig(this.#agentDir, this.#config).catch(() => {});
				this.#stopController();
				this.#onStatus("Remote 设备凭据已撤销；连接已停用。");
				return;
			}
			this.#onStatus("Remote 离线；将在稍后重连。");
			this.#scheduleReconnect();
		}
	}

	async #authenticate(config: RemoteDesktopConfig): Promise<{
		client: RemoteConnection;
		device: RemoteAuthenticatedDevice;
	}> {
		const client = new RemoteConnection(config.address);
		try {
			const credential = await loadRemoteCredential(config);
			if (!credential) throw new Error("The stored Remote credential is unavailable. Re-run /remote setup.");
			await client.open();
			const device = await client.authenticate(credential);
			this.#assertSameDevice(config, device);
			return { client, device };
		} catch (error) {
			client.close();
			throw error;
		}
	}

	#assertSameDevice(config: RemoteDesktopConfig, device: RemoteAuthenticatedDevice): void {
		if (device.identityId !== config.identityId || device.deviceId !== config.deviceId) {
			throw new Error("Remote authenticated a different desktop device.");
		}
	}

	#attach(client: RemoteConnection, device: RemoteAuthenticatedDevice): void {
		this.#stopConnection(false);
		this.#connection = client;
		this.#unsubscribeFrames = client.onFrame(frame => {
			if (!frame || typeof frame !== "object") return;
			const message = frame as Record<string, unknown>;
			if (message.type === "request" || message.type === "ok" || message.type === "error") {
				this.#controller?.receive(frame);
			}
			if (
				message.type === "identity_updated" &&
				message.identityId === this.#config?.identityId &&
				typeof message.name === "string"
			) {
				this.#updateIdentityName(message.name);
			}
			if (message.type === "device_revoked" && message.deviceId === this.#config?.deviceId) {
				this.#stopController();
				if (this.#config) {
					this.#config = { ...this.#config, enabled: false };
					void writeRemoteConfig(this.#agentDir, this.#config).catch(() => {});
				}
				this.#stopConnection();
				this.#onStatus("Remote 桌面设备已撤销。");
				return;
			}
			if (message.type === "device_revoked") this.#controller?.receive(frame);
			if (message.type === "paired" && isComputer(message.computer)) {
				void this.#onPaired(message.computer);
			}
			if (message.type === "computer" && isComputer(message.computer)) {
				void this.#onComputerState(message.computer);
			}
			if (message.type === "closed") {
				this.#controller?.transportDisconnected();
				this.#rejectRegistrationWaiters(new Error("Remote transport disconnected before instance registration."));
				if (!this.#stopped && this.#config?.enabled) this.#scheduleReconnect();
			}
		});
		if (device.name !== this.#config?.name) this.#updateIdentityName(device.name);
		if (device.computer?.computerId) {
			this.#config = { ...this.#config!, computer: device.computer };
		}
	}

	#updateIdentityName(name: string): void {
		if (!this.#config || this.#config.name === name) return;
		this.#config = { ...this.#config, name };
		void writeRemoteConfig(this.#agentDir, this.#config).catch(() => {});
		this.#onStatus(`Remote 身份名称已更新为「${name}」。`);
	}

	async #onPaired(computer: RemoteComputer): Promise<void> {
		if (!this.#config) return;
		this.#clearPairingTimer();
		this.#config = { ...this.#config, computer, enabled: computer.enabled };
		await writeRemoteConfig(this.#agentDir, this.#config);
		if (computer.enabled) {
			this.#startController();
			this.#onStatus(`Remote 已配对到电脑「${computer.label}」。`);
		} else {
			this.#stopConnection();
		}
	}

	async #onComputerState(computer: RemoteComputer): Promise<void> {
		if (!this.#config || this.#stopped) return;
		this.#config = { ...this.#config, computer, enabled: computer.enabled };
		await writeRemoteConfig(this.#agentDir, this.#config).catch(() => {});
		if (!computer.enabled) {
			this.#stopController();
			this.#stopConnection();
			this.#onStatus("Remote 已停用，所有本机实例均已断开。");
			return;
		}
		if (this.#connection?.isOpen) {
			this.#startController();
		} else {
			void this.#connectStoredConfig();
		}
	}

	#startController(): void {
		if (!this.#connection?.isOpen || !this.#config?.enabled || !this.#config.computer?.enabled) return;
		if (this.#controller) {
			if (!this.#controller.isRegistered) this.#controller.transportReconnected();
			return;
		}
		this.#controller = new RemoteDesktopController({
			host: this.#host,
			identityId: this.#config.identityId,
			deviceId: this.#config.deviceId,
			instanceId: this.#instanceId,
			computerId: this.#config.computer.computerId,
			reports:
				this.#reports ??
				({
					handle: async (request, actor) => {
						const { RemoteReportProvider } = await import("./report-provider");
						return new RemoteReportProvider({
							computerId: this.#config!.computer!.computerId,
							instanceId: this.#instanceId,
						}).handle(request, actor);
					},
				} satisfies RemoteReportHandler),
			ledger: this.#ledger,
			send: frame => this.#connection?.sendDesktopFrame(frame),
			onRegistrationResult: (sessionId, error) => this.#settleRegistrationWaiters(sessionId, error),
		});
		this.#controller.start();
	}

	#stopController(): void {
		this.#controller?.dispose();
		this.#controller = undefined;
		this.#rejectRegistrationWaiters(new Error("Remote instance registration was cancelled."));
	}

	#stopConnection(rejectWaiters = true): void {
		this.#connectionGeneration++;
		if (rejectWaiters) {
			this.#rejectRegistrationWaiters(new Error("Remote connection closed before instance registration."));
		}
		this.#clearReconnectTimer();
		this.#clearPairingTimer();
		this.#unsubscribeFrames?.();
		this.#unsubscribeFrames = undefined;
		this.#connection?.close();
		this.#connection = undefined;
	}

	#settleRegistrationWaiters(sessionId: string, error?: Error): void {
		for (const waiter of this.#registrationWaiters) {
			if (waiter.sessionId === sessionId) this.#settleRegistrationWaiter(waiter, error);
			else if (!error) {
				this.#settleRegistrationWaiter(
					waiter,
					new Error("The relay registered a different OMP session than requested."),
				);
			}
		}
	}

	#rejectRegistrationWaiters(error: Error): void {
		for (const waiter of this.#registrationWaiters) this.#settleRegistrationWaiter(waiter, error);
	}

	#settleRegistrationWaiter(waiter: RegistrationWaiter, error?: Error): void {
		if (!this.#registrationWaiters.delete(waiter)) return;
		clearTimeout(waiter.timer);
		if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
		if (error) waiter.reject(error);
		else waiter.resolve();
	}

	#watchRemoteConfig(): void {
		try {
			this.#agentDirWatcher = fs.watch(this.#agentDir, { persistent: false }, () => {
				this.#watchRemoteDirectory();
				this.#scheduleConfigReload();
			});
		} catch {
			return;
		}
		this.#watchRemoteDirectory();
	}

	#watchRemoteDirectory(): void {
		const directory = path.join(this.#agentDir, "remote");
		if (this.#remoteDirWatcher || !fs.existsSync(directory)) return;
		try {
			this.#remoteDirWatcher = fs.watch(directory, { persistent: false }, () => this.#scheduleConfigReload());
		} catch {
			// The agent-directory watcher can retry when the directory is created.
		}
	}

	#scheduleConfigReload(): void {
		if (this.#configReloadTimer || this.#stopped) return;
		this.#configReloadTimer = setTimeout(() => {
			this.#configReloadTimer = undefined;
			void this.#reloadRemoteConfig();
		}, 25);
	}

	async #reloadRemoteConfig(): Promise<void> {
		let next: RemoteDesktopConfig | undefined;
		try {
			next = await readRemoteConfig(this.#agentDir);
		} catch {
			return;
		}
		const previous = this.#config;
		if (sameRemoteConfig(previous, next)) return;
		const identityChanged =
			previous?.address !== next?.address ||
			previous?.computer?.computerId !== next?.computer?.computerId ||
			previous?.credentialStorage !== next?.credentialStorage ||
			previous?.credential !== next?.credential ||
			previous?.identityId !== next?.identityId ||
			previous?.deviceId !== next?.deviceId;
		this.#config = next;
		if (identityChanged) {
			this.#stopController();
			this.#stopConnection();
		}
		if (!next?.enabled || !next.computer?.enabled) {
			this.#stopController();
			this.#stopConnection();
			return;
		}
		if (!this.#connection?.isOpen || identityChanged) void this.#connectStoredConfig();
	}

	#stopConfigWatchers(): void {
		if (this.#configReloadTimer) clearTimeout(this.#configReloadTimer);
		this.#configReloadTimer = undefined;
		this.#agentDirWatcher?.close();
		this.#agentDirWatcher = undefined;
		this.#remoteDirWatcher?.close();
		this.#remoteDirWatcher = undefined;
	}

	#scheduleReconnect(): void {
		if (this.#reconnectTimer || this.#stopped || !this.#config?.enabled || !this.#config.computer?.enabled) return;
		const delay = this.#reconnectDelay;
		this.#reconnectDelay = Math.min(30_000, this.#reconnectDelay * 2);
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = undefined;
			void this.#connectStoredConfig();
		}, delay);
	}

	#clearReconnectTimer(): void {
		if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = undefined;
	}

	#armPairingExpiry(expiresAt: number): void {
		this.#clearPairingTimer();
		this.#pairingTimer = setTimeout(
			() => {
				this.#pairingTimer = undefined;
				if (!this.#config?.computer?.computerId) this.#stopConnection();
			},
			Math.max(0, expiresAt - Date.now()),
		);
	}

	#clearPairingTimer(): void {
		if (this.#pairingTimer) clearTimeout(this.#pairingTimer);
		this.#pairingTimer = undefined;
	}
}

function isComputer(value: unknown): value is RemoteComputer {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		typeof (value as RemoteComputer).computerId === "string" &&
		typeof (value as RemoteComputer).label === "string" &&
		typeof (value as RemoteComputer).enabled === "boolean"
	);
}

function sameRemoteConfig(left: RemoteDesktopConfig | undefined, right: RemoteDesktopConfig | undefined): boolean {
	if (!left || !right) return left === right;
	return (
		left.address === right.address &&
		left.credentialStorage === right.credentialStorage &&
		left.credential === right.credential &&
		left.identityId === right.identityId &&
		left.deviceId === right.deviceId &&
		left.name === right.name &&
		left.label === right.label &&
		left.enabled === right.enabled &&
		left.computer?.computerId === right.computer?.computerId &&
		left.computer?.label === right.computer?.label &&
		left.computer?.enabled === right.computer?.enabled
	);
}
