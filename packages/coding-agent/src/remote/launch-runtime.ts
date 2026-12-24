import { RemoteConnection, RemoteConnectionError } from "./connection";
import { loadRemoteCredential, readRemoteConfig, type RemoteDesktopConfig } from "./store";
import type {
	RemoteLaunchActor,
	RemoteLaunchAuthorization,
	RemoteLaunchCreateManagedInstance,
	RemoteLaunchDecisionPayload,
	RemoteLaunchRequestPayload,
	RemoteLaunchResultState,
	RemoteLaunchRuntimeOptions,
	RemoteLaunchTrustedProject,
} from "./launch-protocol";
import { isTrustedLaunchProjectCurrent } from "./launch-projects";

const MAX_PENDING_LAUNCHES = 32;

interface PendingLaunch {
	requestId: string;
	actor: RemoteLaunchActor;
	request: RemoteLaunchRequestPayload;
	expiresAt: number;
	timer: NodeJS.Timeout;
	abort: AbortController;
	starting: boolean;
	terminal: boolean;
	decisionConsumed: boolean;
}

interface CachedLaunchResult {
	actor: Pick<RemoteLaunchActor, "identityId" | "deviceId">;
	request: RemoteLaunchRequestPayload;
	state: RemoteLaunchResultState;
	projectId: string;
	model?: string;
	effort?: string;
	sessionId?: string;
	instanceId?: string;
	message?: string;
}

/**
 * A manually authorized, sessionless Remote launcher. It never exposes paths
 * to the relay and never creates a Remote control grant.
 */
export class RemoteLaunchRuntime {
	readonly #agentDir: string;
	readonly #projects: Map<string, RemoteLaunchTrustedProject>;
	readonly #authorization: RemoteLaunchAuthorization;
	readonly #createManagedInstance: RemoteLaunchCreateManagedInstance;
	readonly #onStatus: (message: string) => void;
	readonly #pending = new Map<string, PendingLaunch>();
	readonly #results = new Map<string, CachedLaunchResult>();
	readonly #done: Promise<void>;
	#resolveDone: (() => void) | undefined;
	#config: RemoteDesktopConfig | undefined;
	#connection: RemoteConnection | undefined;
	#unsubscribeFrames: (() => void) | undefined;
	#reconnectTimer: NodeJS.Timeout | undefined;
	#reconnectDelayMs = 1_000;
	#connecting = false;
	#registered = false;
	#started = false;
	#stopped = false;

	constructor(options: RemoteLaunchRuntimeOptions) {
		this.#agentDir = options.agentDir;
		this.#projects = new Map(options.projects.map(project => [project.projectId, project]));
		this.#authorization = options.authorization;
		this.#createManagedInstance = options.createManagedInstance;
		this.#onStatus = options.onStatus ?? (() => {});
		this.#done = new Promise(resolve => {
			this.#resolveDone = resolve;
		});
	}

	get isRegistered(): boolean {
		return !this.#stopped && this.#registered && this.#connection?.isOpen === true;
	}

	/** Authenticate, confirm the paired computer is enabled, then register. */
	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		if (!this.#authorization.isActive()) throw new Error("Local privilege authorization has expired.");
		try {
			await this.#connectAndRegister();
			await this.#done;
		} catch (error) {
			if (this.#stopped) return;
			if (isTransientTransportError(error)) {
				this.#onStatus("OMP Remote is offline; the launcher will reconnect without restoring pending requests.");
				this.#scheduleReconnect();
				await this.#done;
				return;
			}
			this.#stop(errorMessage(error));
			throw error;
		}
	}

	/** Manual shutdown; sessions that already registered remain alive. */
	stop(message = "OMP Remote launcher stopped."): void {
		this.#stop(message);
	}

	#onFrame(frame: unknown): void {
		if (!isRecord(frame) || frame.v !== 1 || this.#stopped) return;
		if (frame.type === "closed") {
			this.#onTransportLost();
			return;
		}
		if (frame.type === "computer" && isRecord(frame.computer) && frame.computer.enabled === false) {
			this.#stop("OMP Remote was disabled; pending launches were rejected.", "rejected");
			return;
		}
		if (
			frame.type === "device_revoked" &&
			typeof frame.deviceId === "string" &&
			frame.deviceId === this.#config?.deviceId
		) {
			this.#stop("OMP Remote credential was revoked; pending launches were rejected.", "rejected");
			return;
		}
		if (frame.type === "launch_request") {
			const actor = parseActor(frame.from);
			const request = parseLaunchRequest(frame.payload);
			if (!actor || !request) return;
			void this.#acceptRequest(actor, request);
			return;
		}
		if (frame.type === "launch_decide") {
			const actor = parseActor(frame.from);
			const decision = parseLaunchDecision(frame.payload);
			if (!actor || !decision) return;
			this.#decide(actor, decision);
		}
	}

	async #connectAndRegister(): Promise<void> {
		if (this.#stopped || this.#connecting) return;
		this.#connecting = true;
		try {
			if (!this.#authorization.isActive())
				throw new LaunchConfigurationError("Local privilege authorization expired.");
			let config: RemoteDesktopConfig | undefined;
			try {
				config = await readRemoteConfig(this.#agentDir);
			} catch (error) {
				throw new LaunchConfigurationError(errorMessage(error));
			}
			if (!config?.enabled || !config.computer?.computerId || !config.computer.enabled) {
				throw new LaunchConfigurationError(
					"Pair this computer and enable OMP Remote before running `omp privilege`.",
				);
			}
			this.#config = config;
			const credential = await loadRemoteCredential(config);
			if (!credential) {
				throw new LaunchConfigurationError("The paired OMP Remote credential is unavailable; run `/remote setup`.");
			}

			const connection = new RemoteConnection(config.address);
			this.#connection = connection;
			this.#unsubscribeFrames = connection.onFrame(frame => this.#onFrame(frame));
			await connection.open();
			if (this.#stopped) return;
			const device = await connection.authenticate(credential);
			if (this.#stopped) return;
			if (
				device.identityId !== config.identityId ||
				device.deviceId !== config.deviceId ||
				device.computer?.computerId !== config.computer.computerId ||
				device.computer.enabled !== true ||
				!config.enabled ||
				!this.#authorization.isActive()
			) {
				throw new LaunchConfigurationError(
					"OMP Remote did not confirm the paired computer is enabled for this credential.",
				);
			}

			await connection.registerLauncher({
				projects: [...this.#projects.values()].map(({ projectId, label, models, effortsByModel }) => ({
					projectId,
					label,
					models: [...models],
					effortsByModel: Object.fromEntries(
						Object.entries(effortsByModel).map(([model, efforts]) => [model, [...efforts]]),
					),
				})),
			});
			if (!this.#authorization.isActive() || this.#stopped) {
				throw new LaunchConfigurationError(
					"Local privilege authorization expired before the launcher was registered.",
				);
			}
			this.#registered = true;
			this.#reconnectDelayMs = 1_000;
			this.#onStatus("OMP Remote launcher is online.");
		} catch (error) {
			this.#dropConnection();
			throw error;
		} finally {
			this.#connecting = false;
		}
	}

	#onTransportLost(): void {
		if (this.#stopped) return;
		for (const pending of this.#pending.values()) {
			this.#finish(pending, "rejected", undefined, "OMP Remote went offline; this request was not resumed.");
		}
		this.#dropConnection();
		this.#onStatus("OMP Remote is offline; the launcher will reconnect without restoring pending requests.");
		this.#scheduleReconnect();
	}

	#scheduleReconnect(): void {
		if (this.#stopped || this.#reconnectTimer) return;
		const delay = this.#reconnectDelayMs;
		this.#reconnectDelayMs = Math.min(this.#reconnectDelayMs * 2, 30_000);
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = undefined;
			void this.#connectAndRegister().catch(error => {
				if (this.#stopped) return;
				if (error instanceof LaunchConfigurationError || (error instanceof RemoteConnectionError && error.code)) {
					this.#stop(errorMessage(error), "rejected");
					return;
				}
				this.#onStatus("OMP Remote is still offline; the launcher will retry.");
				this.#scheduleReconnect();
			});
		}, delay);
	}

	#dropConnection(): void {
		this.#registered = false;
		this.#unsubscribeFrames?.();
		this.#unsubscribeFrames = undefined;
		this.#connection?.close();
		this.#connection = undefined;
	}

	async #acceptRequest(actor: RemoteLaunchActor, request: RemoteLaunchRequestPayload): Promise<void> {
		if (!this.#isAvailable()) {
			this.#sendUntrackedResult(actor, request, "rejected", "The local launcher is no longer authorized.");
			return;
		}
		const cached = this.#results.get(request.id);
		if (cached) {
			if (sameActor(cached.actor, actor) && sameLaunchRequest(cached.request, request)) {
				this.#sendResult(request.id, cached);
			}
			return;
		}
		const existing = this.#pending.get(request.id);
		if (existing) {
			return;
		}
		if (request.expiresAt <= Date.now()) {
			this.#sendUntrackedResult(actor, request, "expired", "The launch request expired.");
			return;
		}
		if (this.#pending.size >= MAX_PENDING_LAUNCHES) {
			this.#sendUntrackedResult(actor, request, "rejected", "The launcher already has too many pending requests.");
			return;
		}
		if (request.computerId !== this.#config?.computer?.computerId) {
			this.#sendUntrackedResult(actor, request, "rejected", "This launch request targets a different computer.");
			return;
		}

		const project = this.#projects.get(request.projectId);
		if (!project) {
			this.#sendUntrackedResult(
				actor,
				request,
				"rejected",
				"That project is no longer trusted by the local operator.",
			);
			return;
		}
		if (!(await isTrustedLaunchProjectCurrent(project))) {
			this.#sendUntrackedResult(actor, request, "rejected", "That trusted project directory changed on disk.");
			return;
		}
		if (!this.#isAvailable()) return;
		if (request.model !== undefined && !project.models.includes(request.model)) {
			this.#sendUntrackedResult(actor, request, "rejected", "That model is not allowed for the selected project.");
			return;
		}
		if (request.effort !== undefined) {
			const allowed = request.model ? project.effortsByModel[request.model] : undefined;
			if (!allowed?.includes(request.effort)) {
				this.#sendUntrackedResult(actor, request, "rejected", "That effort is not allowed for the selected model.");
				return;
			}
		}
		const remainingMs = request.expiresAt - Date.now();
		if (remainingMs <= 0) {
			this.#sendUntrackedResult(actor, request, "expired", "The launch request expired.");
			return;
		}
		const expiresAt = request.expiresAt;
		const pending: PendingLaunch = {
			requestId: request.id,
			actor,
			request,
			expiresAt,
			timer: setTimeout(
				() => this.#finish(pending, "expired", undefined, "The launch request expired."),
				remainingMs,
			),
			abort: new AbortController(),
			starting: false,
			terminal: false,
			decisionConsumed: false,
		};
		this.#pending.set(request.id, pending);

		if (actor.identityId === this.#config?.identityId) {
			void this.#startPending(pending);
			return;
		}

		try {
			this.#connection?.sendLaunchFrame({
				v: 1,
				type: "launch_notify",
				requestId: request.id,
				recipient: "owner",
				projectId: request.projectId,
				...(request.model === undefined ? {} : { model: request.model }),
				...(request.effort === undefined ? {} : { effort: request.effort }),
				expiresAt,
			});
		} catch {
			this.#finish(pending, "rejected", undefined, "The launcher went offline before owner approval.");
		}
	}

	#decide(actor: RemoteLaunchActor, decision: RemoteLaunchDecisionPayload): void {
		if (!this.#isAvailable() || actor.identityId !== this.#config?.identityId) return;
		const pending = this.#pending.get(decision.requestId);
		if (
			!pending ||
			pending.terminal ||
			pending.decisionConsumed ||
			pending.actor.identityId === this.#config.identityId
		)
			return;
		if (pending.expiresAt <= Date.now()) {
			this.#finish(pending, "expired", undefined, "The launch request expired.");
			return;
		}
		pending.decisionConsumed = true;
		if (decision.decision === "deny") {
			this.#finish(pending, "denied", undefined, "The computer owner denied this launch request.");
			return;
		}
		void this.#startPending(pending);
	}

	async #startPending(pending: PendingLaunch): Promise<void> {
		if (pending.starting || pending.terminal || !this.#isAvailable()) return;
		if (pending.expiresAt <= Date.now()) {
			this.#finish(pending, "expired", undefined, "The launch request expired.");
			return;
		}
		pending.starting = true;
		try {
			const project = this.#projects.get(pending.request.projectId);
			if (
				!project ||
				!(await isTrustedLaunchProjectCurrent(project)) ||
				!this.#isAvailable() ||
				!this.#hasCurrentOptions(pending.request)
			) {
				this.#finish(pending, "rejected", undefined, "Launch options changed before the session started.");
				return;
			}
			const handle = await this.#createManagedInstance({
				projectDir: project.directory,
				projectIdentity: project.identity,
				model: pending.request.model,
				effort: pending.request.effort,
				ownerRequestId: pending.requestId,
				signal: pending.abort.signal,
			});
			if (pending.terminal) return;
			await handle.waitUntilRegistered();
			if (pending.terminal) return;
			if (!handle.sessionId || !handle.remoteInstanceId) {
				this.#finish(pending, "rejected", undefined, "The child did not register a live OMP session.");
				return;
			}
			this.#finish(pending, "started", handle.sessionId, undefined, handle.remoteInstanceId);
		} catch (error) {
			if (pending.terminal) return;
			const message = pending.abort.signal.aborted
				? "The launch was cancelled before its session registered."
				: errorMessage(error);
			this.#finish(pending, pending.abort.signal.aborted ? "cancelled" : "rejected", undefined, message);
		}
	}

	#hasCurrentOptions(request: RemoteLaunchRequestPayload): boolean {
		const project = this.#projects.get(request.projectId);
		return (
			project !== undefined &&
			(request.model === undefined || project.models.includes(request.model)) &&
			(request.effort === undefined ||
				(request.model !== undefined && project.effortsByModel[request.model]?.includes(request.effort) === true))
		);
	}

	#finish(
		pending: PendingLaunch,
		state: RemoteLaunchResultState,
		sessionId?: string,
		message?: string,
		instanceId?: string,
	): void {
		if (pending.terminal) return;
		pending.terminal = true;
		clearTimeout(pending.timer);
		this.#pending.delete(pending.requestId);
		if (state !== "started") pending.abort.abort();
		const result: CachedLaunchResult = {
			actor: { identityId: pending.actor.identityId, deviceId: pending.actor.deviceId },
			request: pending.request,
			state,
			projectId: pending.request.projectId,
			...(pending.request.model === undefined ? {} : { model: pending.request.model }),
			...(pending.request.effort === undefined ? {} : { effort: pending.request.effort }),
			...(sessionId === undefined ? {} : { sessionId }),
			...(instanceId === undefined ? {} : { instanceId }),
			...(message === undefined ? {} : { message }),
		};
		this.#rememberResult(pending.requestId, result);
		this.#sendResult(pending.requestId, result);
		if (state === "started") {
			this.#onStatus(`Remote launch started session ${sessionId}.`);
		} else {
			this.#onStatus(`Remote launch ${state}: ${message ?? "request resolved"}`);
		}
	}

	#sendUntrackedResult(
		actor: RemoteLaunchActor,
		request: RemoteLaunchRequestPayload,
		state: RemoteLaunchResultState,
		message: string,
	): void {
		const result: CachedLaunchResult = {
			actor: { identityId: actor.identityId, deviceId: actor.deviceId },
			request,
			state,
			projectId: request.projectId,
			...(request.model === undefined ? {} : { model: request.model }),
			...(request.effort === undefined ? {} : { effort: request.effort }),
			message,
		};
		this.#rememberResult(request.id, result);
		this.#sendResult(request.id, result);
	}

	#sendResult(requestId: string, result: CachedLaunchResult): void {
		try {
			const common = {
				v: 1 as const,
				type: "launch_result" as const,
				requestId,
				projectId: result.projectId,
				...(result.model === undefined ? {} : { model: result.model }),
				...(result.effort === undefined ? {} : { effort: result.effort }),
				...(result.message === undefined ? {} : { message: result.message }),
			};
			if (result.state === "started") {
				if (!result.sessionId || !result.instanceId) return;
				this.#connection?.sendLaunchFrame({
					...common,
					state: "started",
					sessionId: result.sessionId,
					instanceId: result.instanceId,
				});
			} else {
				this.#connection?.sendLaunchFrame({ ...common, state: result.state });
			}
		} catch {
			// The relay is already offline; its presence removal is the terminal event.
		}
	}

	#rememberResult(requestId: string, result: CachedLaunchResult): void {
		this.#results.set(requestId, result);
	}

	#isAvailable(): boolean {
		return (
			!this.#stopped &&
			this.#registered &&
			this.#connection?.isOpen === true &&
			this.#authorization.isActive() &&
			this.#config?.enabled === true &&
			this.#config.computer?.enabled === true
		);
	}

	#stop(message: string, state: RemoteLaunchResultState = "cancelled"): void {
		if (this.#stopped) return;
		this.#stopped = true;
		if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = undefined;
		for (const pending of this.#pending.values()) {
			this.#finish(pending, state, undefined, message);
		}
		this.#dropConnection();
		this.#onStatus(message);
		this.#resolveDone?.();
		this.#resolveDone = undefined;
	}
}

class LaunchConfigurationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LaunchConfigurationError";
	}
}

function isTransientTransportError(error: unknown): boolean {
	return !(error instanceof LaunchConfigurationError) && !(error instanceof RemoteConnectionError && error.code);
}

function sameActor(
	left: Pick<RemoteLaunchActor, "identityId" | "deviceId">,
	right: Pick<RemoteLaunchActor, "identityId" | "deviceId">,
): boolean {
	return left.identityId === right.identityId && left.deviceId === right.deviceId;
}

function sameLaunchRequest(left: RemoteLaunchRequestPayload, right: RemoteLaunchRequestPayload): boolean {
	return (
		left.computerId === right.computerId &&
		left.projectId === right.projectId &&
		left.expiresAt === right.expiresAt &&
		left.model === right.model &&
		left.effort === right.effort
	);
}

function parseActor(value: unknown): RemoteLaunchActor | undefined {
	if (
		!isRecord(value) ||
		!nonEmptyString(value.connectionId) ||
		!nonEmptyString(value.identityId) ||
		!nonEmptyString(value.deviceId) ||
		typeof value.name !== "string"
	) {
		return undefined;
	}
	return {
		connectionId: value.connectionId,
		identityId: value.identityId,
		deviceId: value.deviceId,
		name: value.name,
	};
}

function parseLaunchRequest(value: unknown): RemoteLaunchRequestPayload | undefined {
	if (
		!isRecord(value) ||
		value.type !== "launch_request" ||
		!validId(value.id) ||
		!nonEmptyString(value.computerId) ||
		!nonEmptyString(value.projectId) ||
		typeof value.expiresAt !== "number" ||
		!Number.isSafeInteger(value.expiresAt) ||
		(value.model !== undefined && !nonEmptyString(value.model)) ||
		(value.effort !== undefined && !nonEmptyString(value.effort))
	) {
		return undefined;
	}
	return {
		type: "launch_request",
		id: value.id,
		computerId: value.computerId,
		projectId: value.projectId,
		expiresAt: value.expiresAt,
		...(value.model === undefined ? {} : { model: value.model }),
		...(value.effort === undefined ? {} : { effort: value.effort }),
	};
}

function parseLaunchDecision(value: unknown): RemoteLaunchDecisionPayload | undefined {
	if (
		!isRecord(value) ||
		value.type !== "launch_decide" ||
		!validId(value.id) ||
		!validId(value.requestId) ||
		(value.decision !== "allow" && value.decision !== "deny")
	) {
		return undefined;
	}
	return {
		type: "launch_decide",
		id: value.id,
		requestId: value.requestId,
		decision: value.decision,
	};
}

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function validId(value: unknown): value is string {
	return nonEmptyString(value) && value.length <= 128;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : "The OMP session could not be started.";
}
