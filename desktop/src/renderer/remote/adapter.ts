import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { RemoteBridge } from "../../bridge";
import { splitUpstreamRouting } from "../../../../packages/coding-agent/src/config/model-selector";
import type {
	RemoteAction,
	RemoteAgent,
	RemoteAsk,
	RemoteBlock,
	RemoteControlRequest,
	RemoteGrant,
	RemoteInstanceStatus,
	RemoteRights,
	RemoteTodo,
} from "../../../../packages/coding-agent/src/remote/protocol";
import type { RemoteComputer, RemoteDevice } from "../../../../packages/coding-agent/src/remote/connection";
import type {
	DashboardReportRange,
	RemoteDashboardReport,
	RemoteUsageReport,
} from "../../../../packages/coding-agent/src/remote/report-provider";
import {
	draftImagesToContent,
	TranscriptStore,
	type RemoteSessionSnapshot,
	type ReportSource,
	type RemoteSessionTuple,
	type SessionCommandAPI,
	type SessionConnection,
	type SessionEvent,
	type SessionDescriptor,
	type TranscriptMessage,
} from "../session";
import { parseGlobalFastArgument } from "../global-fast-command";

const REQUEST_TIMEOUT_MS = 15_000;
const HISTORY_PAGE_SIZE = 50;
const REMOTE_PROJECTION_WINDOW = 100;
const REMOTE_IMAGE_CHUNK_BYTES = 128 * 1024;
const REMOTE_IMAGE_MAX_BYTES = 32 * 1024 * 1024;
const REMOTE_IMAGE_MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const REMOTE_IMAGE_MAX_COUNT = 32;

type JsonObject = Record<string, unknown>;
type RemoteTimerHandle = number | NodeJS.Timeout;

export type RemoteTuple = RemoteSessionTuple;

export interface RemoteInstanceInfo {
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

export interface RemoteComputerInfo {
	computerId: string;
	label: string;
	ownerId: string;
	ownerName: string;
	online: boolean;
}

export interface RemoteDiscoverySnapshot {
	computers: RemoteComputerInfo[];
	instances: RemoteInstanceInfo[];
	devices: RemoteDevice[];
}

export interface RemoteViewerSettings {
	configured: boolean;
	connected: boolean;
	address?: string;
	identityId?: string;
	deviceId?: string;
	identityName?: string;
	label?: string;
	credentialStorage?: "platform" | "file";
	enabled: boolean;
	computer?: RemoteComputer;
}

export interface RemoteHostSettings {
	configured: boolean;
	paired: boolean;
	enabled: boolean;
	address?: string;
	identityId?: string;
	deviceId?: string;
	identityName?: string;
	label?: string;
	credentialStorage?: "platform" | "file";
	computer?: RemoteComputer;
}

export interface RemotePairingState {
	code: string;
	expiresAt: number;
}

export interface RemoteSettingsSnapshot {
	viewer: RemoteViewerSettings;
	host: RemoteHostSettings;
	viewerPairing: RemotePairingState | null;
	hostPairing: RemotePairingState | null;
}

export interface RemoteSetupInput {
	address: string;
	activationCode: string;
	name?: string;
	label: string;
	/** Must only be true after the user explicitly accepts protected file fallback. */
	allowFileFallback?: boolean;
}

export type RemoteAdapterEvent =
	| { type: "changed"; settings: RemoteSettingsSnapshot; discovery: RemoteDiscoverySnapshot }
	| { type: "pairing"; scope: "viewer" | "host"; pairing: RemotePairingState | null }
	| { type: "error"; code: string; message: string };

export type RemoteReportOptions =
	| { report: "usage"; refresh?: boolean }
	| { report: "statistics"; range?: DashboardReportRange };

interface PendingSnapshot {
	record: RemoteConnectionRecord;
	generation: number;
	resolve: (payload: JsonObject) => void;
	reject: (error: Error) => void;
	timer: RemoteTimerHandle;
}

interface RemoteConnectionRecord {
	tuple: RemoteTuple;
	key: string;
	descriptor: SessionDescriptor;
	transcript: TranscriptStore;
	snapshot: RemoteSessionSnapshot | null;
	listeners: Set<(event: SessionEvent) => void>;
	blocks: RemoteBlock[];
	projectionBlocks: RemoteBlock[];
	branchRevision?: number;
	before?: string;
	generation?: number;
	closed: boolean;
	loadingOlder?: Promise<boolean>;
	refreshingProjection?: boolean;
	connection: SessionConnection;
}

/** Data adapter for the existing `omp __desktop-remote` NDJSON helper. */
export class RemoteDataAdapter {
	readonly transcript: TranscriptStore;
	readonly #bridge: RemoteBridge;
	readonly #listeners = new Set<(event: RemoteAdapterEvent) => void>();
	readonly #connections = new Map<string, RemoteConnectionRecord>();
	#viewer: RemoteViewerSettings = { configured: false, connected: false, enabled: false };
	#host: RemoteHostSettings = { configured: false, paired: false, enabled: false };
	#viewerPairing: RemotePairingState | null = null;
	#hostPairing: RemotePairingState | null = null;
	#instances: RemoteInstanceInfo[] = [];
	#computers: RemoteComputerInfo[] = [];
	#devices: RemoteDevice[] = [];
	#active: RemoteConnectionRecord | undefined;
	#helperSelected: RemoteTuple | undefined;
	#selectionGeneration = 0;
	#activationQueue: Promise<void> = Promise.resolve();
	#pendingSnapshot: PendingSnapshot | undefined;
	#unsubscribeBridge: () => void;
	#disposed = false;

	constructor(bridge: RemoteBridge, transcript = new TranscriptStore()) {
		this.#bridge = bridge;
		this.transcript = transcript;
		this.#unsubscribeBridge = bridge.onEvent(event => this.#onEvent(event.event, event.data));
	}

	subscribe(listener: (event: RemoteAdapterEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async getSettings(): Promise<RemoteSettingsSnapshot> {
		const [viewer, host] = await Promise.all([this.#request("settings"), this.#request("hostSettings")]);
		this.#viewer = viewerSettings(viewer);
		this.#host = hostSettings(host);
		this.#expirePairings();
		return this.#settingsSnapshot();
	}

	async getDiscovery(settings?: RemoteSettingsSnapshot): Promise<RemoteDiscoverySnapshot> {
		settings ??= await this.getSettings();
		if (!settings.viewer.configured) {
			this.#replaceDiscovery([], []);
			return this.#discoverySnapshot();
		}
		const [instances, devices] = await Promise.all([
			this.#request("refreshInstances"),
			this.#request("refreshDevices"),
		]);
		this.#replaceDiscovery(
			arrayValue(instances).map(remoteInstance).filter(isDefined),
			arrayValue(devices).filter(isRemoteDevice),
		);
		return this.#discoverySnapshot();
	}

	async getReportSources(): Promise<ReportSource[]> {
		await this.getDiscovery();
		return this.#instances
			.filter(instance => instance.online)
			.map(instance => ({
				id: reportSourceId(instance.computerId, instance.instanceId),
				label: instance.ownerName ? `${instance.computerLabel} — ${instance.ownerName}` : instance.computerLabel,
				kind: "remote" as const,
			}));
	}

	async getReport(sourceId: string, options: RemoteReportOptions): Promise<RemoteUsageReport | RemoteDashboardReport> {
		const source = this.#instances.find(
			instance => reportSourceId(instance.computerId, instance.instanceId) === sourceId && instance.online,
		);
		if (!source)
			throw new RemoteAdapterError(
				"The selected Remote report source is offline or no longer available.",
				"remote_source_unavailable",
			);
		const params: JsonObject = {
			computerId: source.computerId,
			instanceId: source.instanceId,
			report: options.report === "usage" ? "usage" : "dashboard",
		};
		if (options.report === "usage") {
			if (options.refresh === true) params.refresh = true;
		} else if (options.range !== undefined) {
			params.range = options.range;
		}
		return this.#request("report", params) as Promise<RemoteUsageReport | RemoteDashboardReport>;
	}

	async setupViewer(input: RemoteSetupInput): Promise<RemoteSettingsSnapshot> {
		await this.#request("setup", setupParams(input));
		return this.getSettings();
	}

	async beginPairing(label?: string): Promise<RemotePairingState> {
		const response = objectValue(await this.#request("beginPairing", label ? { label } : {}));
		const pairing = pairingState(response);
		this.#setPairing("viewer", pairing);
		return pairing;
	}

	async cancelPairing(): Promise<void> {
		await this.#request("cancelPairing");
		this.#setPairing("viewer", null);
	}

	async setEnabled(enabled: boolean): Promise<RemoteSettingsSnapshot> {
		await this.#request("setEnabled", { enabled });
		return this.getSettings();
	}

	async revokeDevice(deviceId: string): Promise<RemoteDiscoverySnapshot> {
		await this.#request("revokeDevice", { deviceId });
		return this.getDiscovery();
	}

	async setupHost(input: RemoteSetupInput): Promise<RemoteSettingsSnapshot> {
		const response = objectValue(await this.#request("hostSetup", setupParams(input)));
		if (isObject(response.pairing)) this.#setPairing("host", pairingState(response.pairing));
		return this.getSettings();
	}

	async beginHostPairing(): Promise<RemotePairingState> {
		const response = objectValue(await this.#request("hostBeginPairing"));
		const pairing = pairingState(response);
		this.#setPairing("host", pairing);
		return pairing;
	}

	async cancelHostPairing(): Promise<void> {
		await this.#request("hostCancelPairing");
		this.#setPairing("host", null);
	}

	async setHostEnabled(enabled: boolean): Promise<RemoteSettingsSnapshot> {
		await this.#request("hostSetEnabled", { enabled });
		return this.getSettings();
	}

	async refreshHost(): Promise<RemoteSettingsSnapshot> {
		await this.#request("hostRefresh");
		return this.getSettings();
	}

	async setSessionOpen(tuple: RemoteTuple, open: boolean): Promise<void> {
		const record = this.#requireActive(tuple);
		await this.#callForSession(record, "setSessionOpen", { open });
	}

	async requestControl(tuple: RemoteTuple, action: RemoteAction["kind"] = "send"): Promise<void> {
		const record = this.#requireActive(tuple);
		await this.#callForSession(record, "requestControl", { action });
	}

	async decideControl(
		tuple: RemoteTuple,
		requestId: string,
		decision: "allow_10m" | "allow_session" | "deny",
	): Promise<boolean> {
		const record = this.#requireActive(tuple);
		const response = objectValue(await this.#callForSession(record, "decideControl", { requestId, decision }));
		return response.accepted === true;
	}

	async revokeControl(tuple: RemoteTuple, grantId: string): Promise<void> {
		const record = this.#requireActive(tuple);
		await this.#callForSession(record, "revokeControl", { grantId });
	}

	async openSession(tuple: RemoteTuple, transcript = this.transcript): Promise<SessionConnection> {
		this.#assertTuple(tuple);
		const instance = this.#instances.find(
			item => item.computerId === tuple.computerId && item.instanceId === tuple.instanceId,
		);
		if (!instance?.online || instance.sessionId !== tuple.sessionId) {
			throw new RemoteAdapterError("The selected remote session is offline or has changed.", "session_unavailable");
		}
		const key = tupleKey(tuple);
		const existing = this.#connections.get(key);
		if (existing && !existing.closed) {
			if (existing.transcript !== transcript) {
				throw new RemoteAdapterError(
					"This remote session is already bound to another renderer transcript store.",
					"transcript_store_mismatch",
				);
			}
			return existing.connection;
		}
		const record = this.#createConnectionRecord(tuple, instance, transcript);
		this.#connections.set(key, record);
		return record.connection;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#unsubscribeBridge();
		this.#selectionGeneration++;
		this.#rejectPendingSnapshot(new RemoteAdapterError("Remote adapter stopped.", "adapter_stopped"));
		for (const record of this.#connections.values()) {
			record.closed = true;
			record.listeners.clear();
		}
		this.#connections.clear();
		this.#active = undefined;
		this.#listeners.clear();
	}

	#createConnectionRecord(
		tuple: RemoteTuple,
		instance: RemoteInstanceInfo,
		transcript: TranscriptStore,
	): RemoteConnectionRecord {
		const key = tupleKey(tuple);
		const descriptor: SessionDescriptor = {
			id: sessionDescriptorId(tuple),
			kind: "remote",
			title: instance.status.title,
			sessionId: tuple.sessionId,
			project: { id: instance.status.project, label: instance.status.project },
			computerId: tuple.computerId,
			instanceId: tuple.instanceId,
			modelFamily: modelFamily(instance.status.model),
			connected: this.#viewer.connected,
		};
		const record: RemoteConnectionRecord = {
			tuple: { ...tuple },
			key,
			descriptor,
			transcript,
			snapshot: null,
			listeners: new Set(),
			blocks: [],
			projectionBlocks: [],
			closed: false,
			connection: undefined as unknown as SessionConnection,
		};
		const commands = this.#commands(record);
		const connection: SessionConnection = {
			get descriptor() {
				return record.descriptor;
			},
			getSnapshot: () => record.snapshot,
			loadInitial: () => this.#activate(record),
			subscribe: listener => {
				record.listeners.add(listener);
				return () => record.listeners.delete(listener);
			},
			getAttachment: (attachmentId, signal) => this.#getAttachment(record, attachmentId, signal),
			commands,
			transcript,
			close: () => this.#close(record),
		};
		record.connection = connection;
		return record;
	}

	#commands(record: RemoteConnectionRecord): SessionCommandAPI {
		const send = async (action: RemoteAction, images?: readonly ImageContent[]): Promise<string> => {
			const generation = record.generation;
			this.#assertCanControl(record, generation);
			const transfers: string[] = [];
			try {
				const imageRefs: { transferId: string }[] = [];
				if (images?.length) {
					if (images.length > REMOTE_IMAGE_MAX_COUNT) {
						throw new RemoteAdapterError("单条远程消息最多附加 32 张图片。", "invalid_image");
					}
					let totalBytes = 0;
					for (const image of images) {
						const bytes = decodeImageData(image.data);
						totalBytes += bytes.byteLength;
						if (totalBytes > REMOTE_IMAGE_MAX_UPLOAD_BYTES) {
							throw new RemoteAdapterError("单条远程消息图片总量不能超过 64 MiB。", "upload_budget_exceeded");
						}
						const transferId = await this.#uploadImage(record, generation, image.mimeType, bytes);
						transfers.push(transferId);
						imageRefs.push({ transferId });
					}
				}
				this.#assertCanControl(record, generation);
				if (imageRefs.length && action.kind !== "send" && action.kind !== "steer" && action.kind !== "queue") {
					throw new RemoteAdapterError("此远程操作不支持图片附件。", "unsupported_action");
				}
				const wireAction: RemoteAction =
					imageRefs.length && (action.kind === "send" || action.kind === "steer" || action.kind === "queue")
						? { ...action, images: imageRefs }
						: action;
				const response = objectValue(
					await this.#callForSession(record, "send", { action: wireAction }, generation),
				);
				return typeof response.id === "string" ? response.id : "";
			} catch (error) {
				for (const transferId of transfers) {
					try {
						this.#assertActive(record, generation);
						await this.#callForSession(record, "cancelImageUpload", { transferId }, generation);
					} catch {
						// The selection or control grant may already have changed; the helper expires uploads.
					}
				}
				throw error;
			}
		};
		return {
			prompt: (message, behavior, images) =>
				send(
					{
						kind: behavior === "steer" ? "steer" : behavior === "followUp" ? "queue" : "send",
						text: message,
					},
					images,
				),
			steer: async (message, images) => {
				await send({ kind: "steer", text: message }, images);
			},
			followUp: async (message, images) => {
				await send({ kind: "queue", text: message }, images);
			},
			abort: async () => {
				await send({ kind: "interrupt" });
			},
			resume: async () => {
				throw new RemoteAdapterError("Resume is not available for a live Remote session.", "unsupported_action");
			},
			setModel: async (provider, modelId) => {
				await send({ kind: "model", model: `${provider}/${modelId}` });
			},
			setThinkingLevel: async level => {
				if (level === "inherit")
					throw new RemoteAdapterError(
						"Remote sessions do not support inherited thinking levels.",
						"unsupported_action",
					);
				await send({ kind: "effort", effort: String(level) });
			},
			answerAsk: async (askId, answers) => {
				await send({ kind: "ask", askId, answers });
			},
			respondUI: async () => {
				throw new RemoteAdapterError(
					"Remote sessions expose Ask forms, not local extension UI responses.",
					"unsupported_action",
				);
			},
			runCommand: async (name, args) => {
				if (name.toLowerCase() === "globalfast") {
					this.#assertCanControl(record, record.generation);
					if (record.snapshot?.rights.mode !== "owner") {
						throw new RemoteAdapterError("只有远程会话所有者可以更改全局快速模式。", "owner_only");
					}
					const enabled = parseGlobalFastArgument(args);
					await send(enabled === undefined ? { kind: "global_fast" } : { kind: "global_fast", enabled });
					return "全局快速模式变更请求已提交，状态将由远端更新。";
				}
				return send({ kind: "send", text: `/${name}${args?.trim() ? ` ${args.trim()}` : ""}` });
			},
			setControlOpen: async open => {
				await this.setSessionOpen(record.tuple, open);
			},
			decideControlRequest: async (requestId, decision) => this.decideControl(record.tuple, requestId, decision),
			requestControl: async () => this.requestControl(record.tuple),
			revokeControl: async grantId => this.revokeControl(record.tuple, grantId),
		};
	}

	async #activate(record: RemoteConnectionRecord): Promise<RemoteSessionSnapshot> {
		this.#assertOpen(record);
		const generation = ++this.#selectionGeneration;
		const previous = this.#active;
		this.#active = undefined;
		if (previous) {
			previous.loadingOlder = undefined;
			this.#invalidateRemoteAccess(previous);
		}
		this.#rejectPendingSnapshot(
			new RemoteAdapterError("The remote selection changed before subscription completed.", "stale_selection"),
		);
		const operation = this.#activationQueue.then(async () => {
			if (generation !== this.#selectionGeneration || record.closed) throw staleSelection();
			if (this.#helperSelected && !sameTuple(this.#helperSelected, record.tuple)) {
				try {
					await this.#request("unsubscribe", { ...this.#helperSelected });
				} catch {
					// The helper may already have lost or changed its previous selection.
				}
				this.#helperSelected = undefined;
			}
			await this.#request("selectRemoteSession", { ...record.tuple });
			this.#helperSelected = { ...record.tuple };
			if (generation !== this.#selectionGeneration || record.closed) throw staleSelection();
			this.#active = record;
			record.generation = generation;
			const snapshotPromise = this.#waitForSnapshot(record, generation);
			try {
				await this.#request("subscribe", { ...record.tuple });
			} catch (error) {
				this.#rejectPendingSnapshot(error instanceof Error ? error : new Error(String(error)));
				throw error;
			}
			return { snapshotPromise };
		});
		this.#activationQueue = operation.then(
			() => undefined,
			() => undefined,
		);
		const { snapshotPromise } = await operation;
		const payload = await snapshotPromise;
		if (!this.#isActive(record, generation)) throw staleSelection();
		if (!record.snapshot) this.#applySnapshot(record, payload);
		if (!record.snapshot)
			throw new RemoteAdapterError("Remote returned an invalid session snapshot.", "invalid_snapshot");
		return record.snapshot;
	}

	#waitForSnapshot(record: RemoteConnectionRecord, generation: number): Promise<JsonObject> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.#pendingSnapshot?.record === record && this.#pendingSnapshot.generation === generation) {
					this.#pendingSnapshot = undefined;
				}
				reject(new RemoteAdapterError("Remote did not provide an initial session snapshot.", "snapshot_timeout"));
			}, REQUEST_TIMEOUT_MS);
			this.#pendingSnapshot = { record, generation, resolve, reject, timer };
		});
	}

	#applySnapshot(record: RemoteConnectionRecord, payload: JsonObject): void {
		const status = remoteStatus(payload.status);
		const rights = remoteRights(payload.rights);
		if (!status || !rights || status.sessionId !== record.tuple.sessionId) return;
		const blocks = arrayValue(payload.blocks).map(remoteBlock).filter(isDefined);
		const asks = isRemoteAsk(payload.ask) ? [payload.ask] : [];
		const snapshot: RemoteSessionSnapshot = {
			kind: "remote",
			status,
			...(typeof payload.fastModeActive === "boolean" ? { fastModeActive: payload.fastModeActive } : {}),
			...(typeof payload.globalFastModeEnabled === "boolean"
				? { globalFastModeEnabled: payload.globalFastModeEnabled }
				: {}),
			asks,
			agents: arrayValue(payload.agents).filter(isRemoteAgent),
			todos: arrayValue(payload.todos).filter(isRemoteTodo),
			...(stringArray(payload.models) ? { models: payload.models as string[] } : {}),
			...(stringArray(payload.efforts) ? { efforts: payload.efforts as string[] } : {}),
			rights,
			...(typeof payload.controlOpen === "boolean" ? { controlOpen: payload.controlOpen } : {}),
			controlRequests: arrayValue(payload.controlRequests).filter(isRemoteControlRequest),
		};
		const branchRevision = typeof payload.branchRevision === "number" ? payload.branchRevision : undefined;
		const previousBlocks = record.blocks;
		const previousBefore = record.before;
		const canPreservePrevious =
			record.snapshot !== null &&
			record.snapshot.status.sessionId === status.sessionId &&
			branchRevision !== undefined &&
			record.branchRevision === branchRevision;
		const merged = canPreservePrevious
			? mergeSnapshotBlocks(previousBlocks, record.projectionBlocks, blocks)
			: { blocks, hasRetainedOlder: false };
		const allBlocks = merged.blocks;
		record.snapshot = snapshot;
		record.blocks = allBlocks;
		record.projectionBlocks = blocks;
		record.branchRevision = branchRevision;
		record.before = merged.hasRetainedOlder
			? previousBefore
			: typeof payload.before === "string"
				? payload.before
				: undefined;
		record.transcript.setLoadOlder(record.descriptor.id, record.before ? () => this.#loadOlder(record) : undefined);
		this.#updateDescriptor(record, status);
		const entries = allBlocks.map(transcriptEntry);
		record.transcript.replace(record.descriptor.id, entries, Boolean(record.before));
		this.#emitSession(record, { type: "snapshot", snapshot });
		this.#emitSession(record, { type: "transcript.reset", entries });
		const pending = this.#pendingSnapshot;
		if (pending?.record === record && pending.generation === record.generation) {
			clearTimeout(pending.timer);
			this.#pendingSnapshot = undefined;
			pending.resolve(payload);
		}
	}

	#applyPayload(record: RemoteConnectionRecord, payload: JsonObject): void {
		if (payload.sessionId !== record.tuple.sessionId) return;
		if (payload.type === "snapshot") {
			this.#applySnapshot(record, payload);
			return;
		}
		if (payload.type === "error") {
			this.#emit({
				type: "error",
				code: typeof payload.code === "string" ? payload.code : "remote_error",
				message: typeof payload.message === "string" ? payload.message : "Remote session request failed.",
			});
			return;
		}
		const current = record.snapshot;
		if (!current) return;
		if (payload.type === "delta") {
			let next = current;
			let changed = false;
			let refreshProjection = false;
			const previousProjectionIds = new Set(record.projectionBlocks.map(block => block.blockId));
			const hadRetainedHistory = record.blocks.some(block => !previousProjectionIds.has(block.blockId));
			if (isObject(payload.status)) {
				const status = remoteStatus(payload.status);
				if (status?.sessionId === record.tuple.sessionId) {
					next = { ...next, status };
					this.#updateDescriptor(record, status);
					changed = true;
				}
			}
			if (typeof payload.fastModeActive === "boolean" && payload.fastModeActive !== next.fastModeActive) {
				next = { ...next, fastModeActive: payload.fastModeActive };
				changed = true;
			}
			if (
				typeof payload.globalFastModeEnabled === "boolean" &&
				payload.globalFastModeEnabled !== next.globalFastModeEnabled
			) {
				next = { ...next, globalFastModeEnabled: payload.globalFastModeEnabled };
				changed = true;
			}
			const removed = stringArray(payload.remove) ? (payload.remove as string[]) : [];
			const updatedBlocks = arrayValue(payload.blocks).map(remoteBlock).filter(isDefined);
			if (removed.length > 0 || updatedBlocks.length > 0) {
				const removeSet = new Set(removed);
				const rollingEviction = isRollingProjectionEviction(record.projectionBlocks, removed, updatedBlocks);
				const projected = new Map(record.projectionBlocks.map(block => [block.blockId, block]));
				for (const id of removeSet) projected.delete(id);
				for (const block of updatedBlocks) projected.set(block.blockId, block);
				record.projectionBlocks = [...projected.values()];
				const blocks = rollingEviction
					? mergeBlocks(record.blocks, updatedBlocks)
					: mergeBlocks(
							record.blocks.filter(block => !removeSet.has(block.blockId)),
							updatedBlocks,
						);
				record.blocks = blocks;
				const entries = updatedBlocks.map(transcriptEntry);
				if (removed.length > 0 && !rollingEviction) {
					const allEntries = blocks.map(transcriptEntry);
					record.transcript.replace(record.descriptor.id, allEntries, Boolean(record.before));
					this.#emitSession(record, { type: "transcript.reset", entries: allEntries });
				} else {
					record.transcript.append(record.descriptor.id, entries);
					this.#emitSession(record, { type: "transcript.append", entries });
				}
				if (rollingEviction && !record.before && typeof payload.before !== "string") refreshProjection = true;
				changed = true;
			}
			if (typeof payload.before === "string" && !record.before && !hadRetainedHistory) {
				record.before = payload.before;
				record.transcript.setLoadOlder(record.descriptor.id, () => this.#loadOlder(record));
				changed = true;
			}
			if (payload.ask !== undefined) {
				next = { ...next, asks: isRemoteAsk(payload.ask) ? [payload.ask] : [] };
				this.#emitSession(record, { type: "asks", asks: next.asks });
				changed = true;
			}
			if (Array.isArray(payload.agents)) {
				next = { ...next, agents: payload.agents.filter(isRemoteAgent) };
				this.#emitSession(record, { type: "remote.agents", agents: next.agents });
				changed = true;
			}
			if (Array.isArray(payload.todos)) {
				next = { ...next, todos: payload.todos.filter(isRemoteTodo) };
				this.#emitSession(record, { type: "remote.todos", todos: next.todos });
				changed = true;
			}
			if (stringArray(payload.models)) {
				next = { ...next, models: payload.models as string[] };
				changed = true;
			}
			if (stringArray(payload.efforts)) {
				next = { ...next, efforts: payload.efforts as string[] };
				changed = true;
			}
			if (changed) {
				record.snapshot = next;
				this.#emitSession(record, { type: "snapshot", snapshot: next });
			}
			if (refreshProjection) this.#refreshProjection(record);
			return;
		}
		if (payload.type === "rights") {
			const rights = remoteRights(payload.rights);
			if (!rights) return;
			record.snapshot = { ...current, rights };
			this.#emitSession(record, { type: "remote.control", rights });
			this.#emitSession(record, { type: "snapshot", snapshot: record.snapshot });
			return;
		}
		if (payload.type === "control_state" && typeof payload.open === "boolean") {
			record.snapshot = { ...current, controlOpen: payload.open };
			this.#emitSession(record, { type: "remote.control", controlOpen: payload.open });
			this.#emitSession(record, { type: "snapshot", snapshot: record.snapshot });
			return;
		}
		if (payload.type === "control_request" && isRemoteControlRequest(payload.request)) {
			const request = payload.request;
			const requests = [...current.controlRequests.filter(item => item.requestId !== request.requestId), request];
			record.snapshot = { ...current, controlRequests: requests };
			this.#emitSession(record, { type: "remote.control", request, controlRequests: requests });
			this.#emitSession(record, { type: "snapshot", snapshot: record.snapshot });
			return;
		}
		if (
			payload.type === "control_decision" &&
			typeof payload.requestId === "string" &&
			isControlDecision(payload.decision)
		) {
			const requests = current.controlRequests.filter(request => request.requestId !== payload.requestId);
			record.snapshot = { ...current, controlRequests: requests };
			this.#emitSession(record, {
				type: "remote.control",
				decision: { requestId: payload.requestId, decision: payload.decision },
				controlRequests: requests,
			});
			this.#emitSession(record, { type: "snapshot", snapshot: record.snapshot });
		}
	}

	async #loadOlder(record: RemoteConnectionRecord): Promise<boolean> {
		if (record.loadingOlder) return record.loadingOlder;
		if (!record.before) return false;
		const generation = record.generation;
		this.#assertActive(record, generation);
		const before = record.before;
		const loading = (async () => {
			const response = objectValue(
				await this.#callForSession(record, "history", { before, limit: HISTORY_PAGE_SIZE }, generation),
			);
			this.#assertActive(record, generation);
			if (!Array.isArray(response.blocks))
				throw new RemoteAdapterError("Remote returned invalid history.", "invalid_history");
			if (typeof response.branchRevision === "number" && record.branchRevision !== response.branchRevision) {
				return false;
			}
			if (record.before !== before) return false;
			const older = response.blocks.map(remoteBlock).filter(isDefined);
			const known = new Set(record.blocks.map(block => block.blockId));
			const page = older.filter(block => !known.has(block.blockId));
			record.blocks = [...page, ...record.blocks];
			const nextBefore = typeof response.before === "string" ? response.before : undefined;
			record.before = nextBefore === before ? undefined : nextBefore;
			record.transcript.setLoadOlder(
				record.descriptor.id,
				record.before ? () => this.#loadOlder(record) : undefined,
			);
			record.transcript.prepend(record.descriptor.id, page.map(transcriptEntry), Boolean(record.before));
			return page.length > 0;
		})();
		record.loadingOlder = loading;
		try {
			return await loading;
		} finally {
			if (record.loadingOlder === loading) record.loadingOlder = undefined;
		}
	}

	async #uploadImage(
		record: RemoteConnectionRecord,
		generation: number | undefined,
		mimeType: string,
		bytes: Uint8Array,
	): Promise<string> {
		this.#assertCanControl(record, generation);
		if (bytes.byteLength === 0 || bytes.byteLength > REMOTE_IMAGE_MAX_BYTES) {
			throw new RemoteAdapterError("远程图片大小无效或超过 32 MiB。", "invalid_image");
		}
		const begun = objectValue(
			await this.#callForSession(record, "beginImageUpload", { mime: mimeType, size: bytes.byteLength }, generation),
		);
		const transferId = typeof begun.transferId === "string" ? begun.transferId : "";
		if (!transferId || begun.nextOffset !== 0) {
			throw new RemoteAdapterError("远程端返回了无效的图片传输句柄。", "invalid_response");
		}
		try {
			for (let offset = 0; offset < bytes.byteLength; offset += REMOTE_IMAGE_CHUNK_BYTES) {
				this.#assertCanControl(record, generation);
				const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + REMOTE_IMAGE_CHUNK_BYTES));
				const imageData = draftImagesToContent([{ id: transferId, name: "", mimeType, bytes: chunk }])[0]?.data;
				if (!imageData) throw new RemoteAdapterError("无法编码远程图片数据。", "invalid_image");
				const response = objectValue(
					await this.#callForSession(
						record,
						"sendImageChunk",
						{ transferId, offset, data: imageData },
						generation,
					),
				);
				if (response.transferId !== transferId || response.nextOffset !== offset + chunk.byteLength) {
					throw new RemoteAdapterError("远程端返回了错误的图片传输偏移。", "invalid_response");
				}
			}
		} catch (error) {
			try {
				this.#assertActive(record, generation);
				await this.#callForSession(record, "cancelImageUpload", { transferId }, generation);
			} catch {
				// A changed selection or grant may already have expired the transfer.
			}
			throw error;
		}
		return transferId;
	}

	async #getAttachment(record: RemoteConnectionRecord, attachmentId: string, signal?: AbortSignal): Promise<Blob> {
		if (!isNonEmptyString(attachmentId)) {
			throw new RemoteAdapterError("Remote attachment ID is invalid.", "invalid_request");
		}
		if (signal?.aborted) throw signal.reason ?? new DOMException("Image load cancelled.", "AbortError");
		const generation = record.generation;
		this.#assertActive(record, generation);
		let resultBuffer: ArrayBuffer | undefined;
		let result: Uint8Array | undefined;
		let size: number | undefined;
		let mimeType: string | undefined;
		let received = 0;
		while (size === undefined || received < size) {
			if (signal?.aborted) throw signal.reason ?? new DOMException("Image load cancelled.", "AbortError");
			this.#assertActive(record, generation);
			const response = objectValue(
				await this.#callForSession(record, "readAttachmentChunk", { attachmentId, offset: received }, generation),
			);
			if (signal?.aborted) throw signal.reason ?? new DOMException("Image load cancelled.", "AbortError");
			const responseSize = response.size;
			const responseMime = response.mime;
			const responseOffset = response.offset;
			const data =
				typeof response.data === "string" ? decodeImageData(response.data, REMOTE_IMAGE_CHUNK_BYTES) : undefined;
			if (
				response.attachmentId !== attachmentId ||
				typeof responseSize !== "number" ||
				!Number.isSafeInteger(responseSize) ||
				responseSize <= 0 ||
				responseSize > REMOTE_IMAGE_MAX_BYTES ||
				typeof responseMime !== "string" ||
				typeof responseOffset !== "number" ||
				responseOffset !== received ||
				!data ||
				data.byteLength === 0 ||
				data.byteLength > REMOTE_IMAGE_CHUNK_BYTES ||
				received + data.byteLength > responseSize ||
				(size !== undefined && (responseSize !== size || responseMime !== mimeType))
			) {
				throw new RemoteAdapterError("远程端返回了无效的图片附件数据。", "invalid_response");
			}
			size = responseSize;
			mimeType = responseMime;
			if (!result) {
				resultBuffer = new ArrayBuffer(responseSize);
				result = new Uint8Array(resultBuffer);
			}
			result.set(data, received);
			received += data.byteLength;
		}
		if (!mimeType || size === undefined || !result || !resultBuffer) {
			throw new RemoteAdapterError("远程端返回了空图片附件。", "invalid_response");
		}
		this.#assertActive(record, generation);
		return new Blob([resultBuffer], { type: mimeType });
	}

	#assertCanControl(record: RemoteConnectionRecord, generation: number | undefined): void {
		this.#assertActive(record, generation);
		if (!record.snapshot || record.snapshot.rights.mode === "read") {
			throw new RemoteAdapterError("当前远程会话为只读；请先获得控制权再发送。", "read_only");
		}
	}

	#refreshProjection(record: RemoteConnectionRecord): void {
		const generation = record.generation;
		if (!generation || record.refreshingProjection || !this.#isActive(record, generation)) return;
		record.refreshingProjection = true;
		void this.#request("subscribe", { ...record.tuple })
			.catch(error => {
				if (this.#isActive(record, generation)) {
					this.#emit({ type: "error", code: errorCode(error), message: errorMessage(error) });
				}
			})
			.finally(() => {
				record.refreshingProjection = false;
			});
	}

	async #callForSession(
		record: RemoteConnectionRecord,
		method: string,
		fields: JsonObject = {},
		generation = record.generation,
	): Promise<unknown> {
		this.#assertActive(record, generation);
		try {
			return await this.#request(method, { ...record.tuple, ...fields });
		} catch (error) {
			this.#emit({
				type: "error",
				code: errorCode(error),
				message: errorMessage(error),
			});
			throw error;
		}
	}

	#requireActive(tuple: RemoteTuple): RemoteConnectionRecord {
		this.#assertTuple(tuple);
		const record = this.#active;
		if (!record || !sameTuple(record.tuple, tuple)) throw staleSelection();
		this.#assertActive(record, record.generation);
		return record;
	}

	#assertActive(record: RemoteConnectionRecord, generation: number | undefined): void {
		this.#assertOpen(record);
		if (
			generation === undefined ||
			this.#active !== record ||
			generation !== this.#selectionGeneration ||
			record.generation !== generation
		) {
			throw staleSelection();
		}
		if (!record.descriptor.connected) {
			throw new RemoteAdapterError("The remote session is disconnected or no longer online.", "disconnected");
		}
	}

	#assertOpen(record: RemoteConnectionRecord): void {
		if (this.#disposed) throw new RemoteAdapterError("Remote adapter is stopped.", "adapter_stopped");
		if (record.closed) throw new RemoteAdapterError("Remote session connection is closed.", "connection_closed");
	}

	#isActive(record: RemoteConnectionRecord, generation: number): boolean {
		return (
			!record.closed &&
			this.#active === record &&
			this.#selectionGeneration === generation &&
			record.generation === generation
		);
	}

	async #close(record: RemoteConnectionRecord): Promise<void> {
		if (record.closed) return;
		if (this.#active === record) this.#invalidateRemoteAccess(record);
		record.closed = true;
		record.listeners.clear();
		if (this.#connections.get(record.key) === record) {
			this.#connections.delete(record.key);
			record.transcript.setLoadOlder(record.descriptor.id);
		}
		if (this.#active !== record) return;
		this.#selectionGeneration++;
		this.#active = undefined;
		this.#rejectPendingSnapshot(new RemoteAdapterError("Remote session connection closed.", "connection_closed"));
		try {
			await this.#request("unsubscribe", { ...record.tuple });
			if (this.#helperSelected && sameTuple(this.#helperSelected, record.tuple)) this.#helperSelected = undefined;
		} catch {
			// The helper may already have switched selections or lost its connection.
		}
	}

	#updateDescriptor(record: RemoteConnectionRecord, status: RemoteInstanceStatus): void {
		record.descriptor = {
			...record.descriptor,
			title: status.title,
			project: { id: status.project, label: status.project },
			modelFamily: modelFamily(status.model),
		};
	}

	#onEvent(event: string, data: JsonObject): void {
		if (this.#disposed) return;
		if (event === "ready") {
			if (isObject(data.settings)) this.#viewer = viewerSettings(data.settings);
			if (isObject(data.hostSettings)) this.#host = hostSettings(data.hostSettings);
			this.#setConnected(data.connected === true);
			this.#emit({ type: "changed" });
			return;
		}
		if (event === "stateChanged") {
			this.#setConnected(data.connected === true);
			this.#emit({ type: "changed" });
			return;
		}
		if (event === "settingsChanged" && isObject(data.settings)) {
			this.#viewer = viewerSettings(data.settings);
			this.#emit({ type: "changed" });
			return;
		}
		if (event === "hostSettingsChanged" && isObject(data.hostSettings)) {
			this.#host = hostSettings(data.hostSettings);
			this.#emit({ type: "changed" });
			return;
		}
		if (event === "pairingChanged" || event === "hostPairingChanged") {
			const pairing = pairingStateOrNull(data);
			this.#setPairing(event === "pairingChanged" ? "viewer" : "host", pairing);
			return;
		}
		if (event === "instancesChanged" && Array.isArray(data.instances)) {
			this.#replaceDiscovery(data.instances.map(remoteInstance).filter(isDefined), this.#devices);
			return;
		}
		if (event === "computersChanged" && Array.isArray(data.computers)) {
			this.#computers = data.computers.map(remoteComputerInfo).filter(isDefined);
			this.#emit({ type: "changed" });
			return;
		}
		if (event === "devicesChanged" && Array.isArray(data.devices)) {
			this.#devices = data.devices.filter(isRemoteDevice);
			this.#emit({ type: "changed" });
			return;
		}
		if (event === "sessionChanged" && this.#active) {
			const selected = tupleFromEvent(data.selectedSession);
			if (!selected || !sameTuple(selected, this.#active.tuple)) {
				const record = this.#active;
				this.#active = undefined;
				this.#selectionGeneration++;
				record.generation = undefined;
				record.descriptor = { ...record.descriptor, connected: false };
				this.#invalidateRemoteAccess(record);
				this.#rejectPendingSnapshot(staleSelection());
				this.#emitSession(record, {
					type: "connection",
					connected: false,
					error: "Remote helper selection changed.",
				});
			}
			return;
		}
		if (event === "session") {
			const tuple = tupleFromEvent(data);
			const record = this.#active;
			if (!tuple || !record || !sameTuple(tuple, record.tuple) || record.generation !== this.#selectionGeneration)
				return;
			if (isObject(data.payload)) this.#applyPayload(record, data.payload);
			return;
		}
		if (event === "errorOccurred") {
			const code = typeof data.code === "string" ? data.code : "remote_error";
			const message = typeof data.message === "string" ? data.message : "Remote request failed.";
			this.#emit({ type: "error", code, message });
			return;
		}
		if (event === "device_revoked") {
			this.#viewer = { ...this.#viewer, connected: false };
			this.#setConnected(false);
			this.#emit({ type: "changed" });
		}
	}

	#setConnected(connected: boolean): void {
		this.#viewer = { ...this.#viewer, connected };
		for (const record of this.#connections.values()) {
			const instance = this.#instances.find(
				item =>
					item.computerId === record.tuple.computerId &&
					item.instanceId === record.tuple.instanceId &&
					item.sessionId === record.tuple.sessionId &&
					item.online,
			);
			record.descriptor = { ...record.descriptor, connected: connected && instance !== undefined };
			if (this.#active === record) {
				if (!connected) this.#invalidateRemoteAccess(record);
				this.#emitSession(record, { type: "connection", connected });
			}
		}
	}

	#replaceDiscovery(instances: RemoteInstanceInfo[], devices: RemoteDevice[]): void {
		this.#instances = instances;
		this.#devices = devices;
		this.#computers = computeComputers(instances);
		for (const record of this.#connections.values()) {
			const instance = instances.find(
				item => item.computerId === record.tuple.computerId && item.instanceId === record.tuple.instanceId,
			);
			if (!instance?.online || instance.sessionId !== record.tuple.sessionId) {
				record.descriptor = { ...record.descriptor, connected: false };
				if (this.#active === record) {
					this.#invalidateRemoteAccess(record);
					this.#emitSession(record, {
						type: "connection",
						connected: false,
						error: "Remote session is no longer available.",
					});
				}
			} else {
				this.#updateDescriptor(record, instance.status);
				record.descriptor = { ...record.descriptor, connected: this.#viewer.connected };
				if (record.snapshot && JSON.stringify(record.snapshot.status) !== JSON.stringify(instance.status)) {
					record.snapshot = { ...record.snapshot, status: instance.status };
					if (this.#active === record) this.#emitSession(record, { type: "snapshot", snapshot: record.snapshot });
				}
			}
		}
		this.#emit({ type: "changed" });
	}

	#invalidateRemoteAccess(record: RemoteConnectionRecord): void {
		const current = record.snapshot;
		if (!current) return;
		const rights: RemoteRights = { mode: "read" };
		const controlRequests: RemoteControlRequest[] = [];
		record.snapshot = { ...current, rights, controlRequests };
		this.#emitSession(record, { type: "remote.control", rights, controlRequests });
		this.#emitSession(record, { type: "snapshot", snapshot: record.snapshot });
	}

	#discoverySnapshot(): RemoteDiscoverySnapshot {
		return {
			computers: this.#computers.map(computer => ({ ...computer })),
			instances: this.#instances.map(instance => ({ ...instance, status: { ...instance.status } })),
			devices: this.#devices.map(device => ({
				...device,
				...(device.computer ? { computer: { ...device.computer } } : {}),
			})),
		};
	}

	#settingsSnapshot(): RemoteSettingsSnapshot {
		this.#expirePairings();
		return {
			viewer: { ...this.#viewer, ...(this.#viewer.computer ? { computer: { ...this.#viewer.computer } } : {}) },
			host: { ...this.#host, ...(this.#host.computer ? { computer: { ...this.#host.computer } } : {}) },
			viewerPairing: this.#viewerPairing ? { ...this.#viewerPairing } : null,
			hostPairing: this.#hostPairing ? { ...this.#hostPairing } : null,
		};
	}

	#setPairing(scope: "viewer" | "host", pairing: RemotePairingState | null): void {
		if (scope === "viewer") this.#viewerPairing = pairing;
		else this.#hostPairing = pairing;
		this.#emit({ type: "pairing", scope, pairing: pairing ? { ...pairing } : null });
		this.#emit({ type: "changed" });
	}

	#expirePairings(): void {
		if (this.#viewerPairing && this.#viewerPairing.expiresAt <= Date.now()) this.#viewerPairing = null;
		if (this.#hostPairing && this.#hostPairing.expiresAt <= Date.now()) this.#hostPairing = null;
	}

	#emitSession(record: RemoteConnectionRecord, event: SessionEvent): void {
		if (record.closed) return;
		for (const listener of record.listeners) listener(event);
	}

	#emit(event: RemoteAdapterEvent | { type: "changed" }): void {
		const emitted =
			event.type === "changed"
				? { type: "changed" as const, settings: this.#settingsSnapshot(), discovery: this.#discoverySnapshot() }
				: event;
		for (const listener of this.#listeners) listener(emitted);
	}

	async #request(method: string, params: JsonObject = {}): Promise<unknown> {
		if (this.#disposed) throw new RemoteAdapterError("Remote adapter is stopped.", "adapter_stopped");
		return this.#bridge.request(method, params);
	}

	#rejectPendingSnapshot(error: Error): void {
		const pending = this.#pendingSnapshot;
		if (!pending) return;
		clearTimeout(pending.timer);
		this.#pendingSnapshot = undefined;
		pending.reject(error);
	}

	#assertTuple(tuple: RemoteTuple): void {
		if (
			!isNonEmptyString(tuple.computerId) ||
			!isNonEmptyString(tuple.instanceId) ||
			!isNonEmptyString(tuple.sessionId)
		) {
			throw new RemoteAdapterError(
				"Remote operations require computerId, instanceId and sessionId.",
				"invalid_target",
			);
		}
	}
}

class RemoteAdapterError extends Error {
	constructor(
		message: string,
		readonly code: string,
	) {
		super(message);
		this.name = "RemoteAdapterError";
	}
}

function setupParams(input: RemoteSetupInput): JsonObject {
	const params: JsonObject = {
		address: input.address.trim(),
		activationCode: input.activationCode.trim(),
		label: input.label.trim(),
		allowFileFallback: input.allowFileFallback === true,
	};
	if (input.name?.trim()) params.name = input.name.trim();
	return params;
}

function viewerSettings(value: unknown): RemoteViewerSettings {
	const object = objectValue(value);
	return {
		configured:
			object.configured === true ||
			(isNonEmptyString(object.address) && isNonEmptyString(object.identityId) && isNonEmptyString(object.deviceId)),
		connected: object.connected === true,
		...(optionalString(object.address) ? { address: object.address as string } : {}),
		...(optionalString(object.identityId) ? { identityId: object.identityId as string } : {}),
		...(optionalString(object.deviceId) ? { deviceId: object.deviceId as string } : {}),
		...(optionalString(object.identityName) ? { identityName: object.identityName as string } : {}),
		...(optionalString(object.label) ? { label: object.label as string } : {}),
		...(object.credentialStorage === "platform" || object.credentialStorage === "file"
			? { credentialStorage: object.credentialStorage }
			: {}),
		enabled: object.enabled === true,
		...(isRemoteComputer(object.computer) ? { computer: object.computer } : {}),
	};
}

function hostSettings(value: unknown): RemoteHostSettings {
	const object = objectValue(value);
	return {
		configured: object.configured === true,
		paired: object.paired === true,
		enabled: object.enabled === true,
		...(optionalString(object.address) ? { address: object.address as string } : {}),
		...(optionalString(object.identityId) ? { identityId: object.identityId as string } : {}),
		...(optionalString(object.deviceId) ? { deviceId: object.deviceId as string } : {}),
		...(optionalString(object.identityName) ? { identityName: object.identityName as string } : {}),
		...(optionalString(object.label) ? { label: object.label as string } : {}),
		...(object.credentialStorage === "platform" || object.credentialStorage === "file"
			? { credentialStorage: object.credentialStorage }
			: {}),
		...(isRemoteComputer(object.computer) ? { computer: object.computer } : {}),
	};
}

function remoteInstance(value: unknown): RemoteInstanceInfo | undefined {
	const object = objectValue(value);
	const status = remoteStatus(object.status);
	if (
		!status ||
		!isNonEmptyString(object.instanceId) ||
		!isNonEmptyString(object.computerId) ||
		!isNonEmptyString(object.computerLabel) ||
		!isNonEmptyString(object.ownerId) ||
		!isNonEmptyString(object.ownerName) ||
		typeof object.online !== "boolean"
	)
		return undefined;
	return {
		instanceId: object.instanceId,
		computerId: object.computerId,
		computerLabel: object.computerLabel,
		ownerId: object.ownerId,
		ownerName: object.ownerName,
		online: object.online,
		status,
		key: `remote:${object.computerId}:${object.instanceId}:${status.sessionId}`,
		source: "remote",
		sessionId: status.sessionId,
	};
}

function remoteComputerInfo(value: unknown): RemoteComputerInfo | undefined {
	const object = objectValue(value);
	if (
		!isNonEmptyString(object.computerId) ||
		!isNonEmptyString(object.label) ||
		!isNonEmptyString(object.ownerId) ||
		!isNonEmptyString(object.ownerName) ||
		typeof object.online !== "boolean"
	)
		return undefined;
	return {
		computerId: object.computerId,
		label: object.label,
		ownerId: object.ownerId,
		ownerName: object.ownerName,
		online: object.online,
	};
}

function computeComputers(instances: readonly RemoteInstanceInfo[]): RemoteComputerInfo[] {
	const result = new Map<string, RemoteComputerInfo>();
	for (const instance of instances) {
		const previous = result.get(instance.computerId);
		result.set(instance.computerId, {
			computerId: instance.computerId,
			label: instance.computerLabel,
			ownerId: instance.ownerId,
			ownerName: instance.ownerName,
			online: Boolean(previous?.online || instance.online),
		});
	}
	return [...result.values()].sort((left, right) => left.computerId.localeCompare(right.computerId));
}

function mergeBlocks(existing: readonly RemoteBlock[], updates: readonly RemoteBlock[]): RemoteBlock[] {
	const blocks = new Map(existing.map(block => [block.blockId, block]));
	for (const block of updates) blocks.set(block.blockId, block);
	return [...blocks.values()];
}

function mergeSnapshotBlocks(
	existing: readonly RemoteBlock[],
	previousProjection: readonly RemoteBlock[],
	incoming: readonly RemoteBlock[],
): { blocks: RemoteBlock[]; hasRetainedOlder: boolean } {
	const incomingIndex = new Map(incoming.map((block, index) => [block.blockId, index]));
	const common = previousProjection.flatMap(block => {
		const nextIndex = incomingIndex.get(block.blockId);
		return nextIndex === undefined ? [] : [{ blockId: block.blockId, nextIndex }];
	});
	if (common.length === 0) return { blocks: [...incoming], hasRetainedOlder: false };
	const first = common[0]!;
	let previousNextIndex = -1;
	for (const item of common) {
		if (item.nextIndex <= previousNextIndex) {
			return { blocks: [...incoming], hasRetainedOlder: false };
		}
		previousNextIndex = item.nextIndex;
	}
	const firstSharedIndex = existing.findIndex(block => block.blockId === first.blockId);
	if (firstSharedIndex < 0) return { blocks: [...incoming], hasRetainedOlder: false };
	const incomingIds = new Set(incoming.map(block => block.blockId));
	const retained = existing.slice(0, firstSharedIndex).filter(block => !incomingIds.has(block.blockId));
	return { blocks: [...retained, ...incoming], hasRetainedOlder: retained.length > 0 };
}

function isRollingProjectionEviction(
	projected: readonly RemoteBlock[],
	removed: readonly string[],
	updates: readonly RemoteBlock[],
): boolean {
	if (projected.length !== REMOTE_PROJECTION_WINDOW || removed.length === 0 || removed.length >= projected.length)
		return false;
	const removedIds = new Set(removed);
	if (removedIds.size !== removed.length) return false;
	let prefixLength = 0;
	while (prefixLength < projected.length && removedIds.has(projected[prefixLength]!.blockId)) prefixLength++;
	if (prefixLength !== removedIds.size) return false;
	const projectedIds = new Set(projected.map(block => block.blockId));
	return updates.some(block => !projectedIds.has(block.blockId));
}

function remoteStatus(value: unknown): RemoteInstanceStatus | undefined {
	const object = objectValue(value);
	if (
		!isNonEmptyString(object.sessionId) ||
		typeof object.project !== "string" ||
		typeof object.title !== "string" ||
		(object.state !== "working" && object.state !== "waiting" && object.state !== "idle")
	)
		return undefined;
	return object as unknown as RemoteInstanceStatus;
}

function remoteRights(value: unknown): RemoteRights | undefined {
	const object = objectValue(value);
	if (object.mode === "read") return { mode: "read" };
	if (object.mode === "owner") {
		const grant = remoteGrant(object.grant);
		return { mode: "owner", ...(grant ? { grant } : {}) };
	}
	const grant = remoteGrant(object.grant);
	if (object.mode === "control" && grant) return { mode: "control", grant };
	return undefined;
}

function remoteGrant(value: unknown): RemoteGrant | undefined {
	const object = objectValue(value);
	if (!isNonEmptyString(object.grantId) || !isNonEmptyString(object.deviceId) || typeof object.name !== "string")
		return undefined;
	return {
		grantId: object.grantId,
		deviceId: object.deviceId,
		name: object.name,
		...(typeof object.expiresAt === "number" ? { expiresAt: object.expiresAt } : {}),
		...(object.source === "open" ? { source: "open" } : {}),
	};
}

function remoteBlock(value: unknown): RemoteBlock | undefined {
	const object = objectValue(value);
	if (
		!isNonEmptyString(object.blockId) ||
		(object.kind !== "user" &&
			object.kind !== "assistant" &&
			object.kind !== "tool" &&
			object.kind !== "diff" &&
			object.kind !== "system") ||
		typeof object.text !== "string"
	)
		return undefined;
	return object as unknown as RemoteBlock;
}

function isRemoteAsk(value: unknown): value is RemoteAsk {
	const object = objectValue(value);
	return isNonEmptyString(object.askId) && Array.isArray(object.questions);
}

function isRemoteAgent(value: unknown): value is RemoteAgent {
	const object = objectValue(value);
	return (
		isNonEmptyString(object.id) &&
		typeof object.title === "string" &&
		["running", "idle", "parked", "aborted"].includes(String(object.status))
	);
}

function isRemoteTodo(value: unknown): value is RemoteTodo {
	const object = objectValue(value);
	return (
		isNonEmptyString(object.id) &&
		typeof object.text === "string" &&
		["pending", "in_progress", "completed", "abandoned"].includes(String(object.status))
	);
}

function isRemoteControlRequest(value: unknown): value is RemoteControlRequest {
	const object = objectValue(value);
	return (
		isNonEmptyString(object.requestId) &&
		isNonEmptyString(object.deviceId) &&
		typeof object.name === "string" &&
		typeof object.action === "string" &&
		typeof object.expiresAt === "number"
	);
}

function isRemoteComputer(value: unknown): value is RemoteComputer {
	const object = objectValue(value);
	return (
		isNonEmptyString(object.computerId) && typeof object.label === "string" && typeof object.enabled === "boolean"
	);
}

function isRemoteDevice(value: unknown): value is RemoteDevice {
	const object = objectValue(value);
	return (
		isNonEmptyString(object.deviceId) &&
		(object.kind === "phone" || object.kind === "desktop") &&
		typeof object.label === "string" &&
		typeof object.createdAt === "number"
	);
}

function transcriptEntry(block: RemoteBlock): TranscriptMessage {
	const status: TranscriptMessage["status"] =
		block.state === "running"
			? "streaming"
			: block.state === "done" || block.state === "error" || block.state === "timeout"
				? "complete"
				: "history";
	return { id: block.blockId, source: "remote" as const, message: block, status };
}

function tupleFromEvent(value: unknown): RemoteTuple | undefined {
	const object = objectValue(value);
	if (
		!isNonEmptyString(object.computerId) ||
		!isNonEmptyString(object.instanceId) ||
		!isNonEmptyString(object.sessionId)
	)
		return undefined;
	return { computerId: object.computerId, instanceId: object.instanceId, sessionId: object.sessionId };
}

function tupleKey(tuple: RemoteTuple): string {
	return JSON.stringify([tuple.computerId, tuple.instanceId, tuple.sessionId]);
}

function sessionDescriptorId(tuple: RemoteTuple): string {
	return `remote:${tuple.computerId}:${tuple.instanceId}:${tuple.sessionId}`;
}

function reportSourceId(computerId: string, instanceId: string): string {
	return `remote:${computerId}:${instanceId}`;
}

function decodeImageData(data: string, maximumBytes = REMOTE_IMAGE_MAX_BYTES): Uint8Array {
	if (!data || data.length > Math.ceil(maximumBytes / 3) * 4 + 4) {
		throw new RemoteAdapterError("图片数据为空或超过传输上限。", "invalid_image");
	}
	let binary: string;
	try {
		binary = atob(data);
	} catch {
		throw new RemoteAdapterError("图片数据不是有效的 Base64。", "invalid_image");
	}
	if (binary.length === 0 || binary.length > maximumBytes) {
		throw new RemoteAdapterError("图片大小无效或超过传输上限。", "invalid_image");
	}
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

function modelFamily(selector: string | undefined): string | undefined {
	if (!selector) return undefined;
	const base = splitUpstreamRouting(selector)?.base ?? selector;
	const separator = base.indexOf("/");
	const provider = separator < 0 ? "" : base.slice(0, separator);
	const modelId = separator < 0 ? base : base.slice(separator + 1);
	return classifyModel(provider, modelId, { lenient: true }).family;
}

function sameTuple(left: RemoteTuple, right: RemoteTuple): boolean {
	return (
		left.computerId === right.computerId && left.instanceId === right.instanceId && left.sessionId === right.sessionId
	);
}

function pairingState(value: JsonObject): RemotePairingState {
	if (!isNonEmptyString(value.code) || typeof value.expiresAt !== "number") {
		throw new RemoteAdapterError("Remote returned an invalid pairing challenge.", "invalid_pairing");
	}
	return { code: value.code, expiresAt: value.expiresAt };
}

function pairingStateOrNull(value: JsonObject): RemotePairingState | null {
	if (!isNonEmptyString(value.code) || typeof value.expiresAt !== "number" || value.expiresAt <= Date.now())
		return null;
	return { code: value.code, expiresAt: value.expiresAt };
}

function isControlDecision(value: unknown): value is "allow_10m" | "allow_session" | "deny" | "expired" {
	return value === "allow_10m" || value === "allow_session" || value === "deny" || value === "expired";
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function stringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function objectValue(value: unknown): JsonObject {
	return isObject(value) ? value : {};
}

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isDefined<T>(value: T | undefined): value is T {
	return value !== undefined;
}

function errorCode(error: unknown): string {
	const object = objectValue(error);
	return typeof object.code === "string" ? object.code : "remote_error";
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	const object = objectValue(error);
	return typeof object.message === "string" ? object.message : String(error);
}

function staleSelection(): RemoteAdapterError {
	return new RemoteAdapterError("The remote selection changed; select the target session again.", "stale_selection");
}
