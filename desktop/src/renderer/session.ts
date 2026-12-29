import type { AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import type {
	RemoteAgent,
	RemoteAsk,
	RemoteBlock,
	RemoteControlRequest,
	RemoteInstanceStatus,
	RemoteRights,
	RemoteTodo,
} from "../../../packages/coding-agent/src/remote/protocol";
import type {
	DashboardReportRange,
	RemoteDashboardReport,
	RemoteUsageReport,
} from "../../../packages/coding-agent/src/remote/report-provider";
import type {
	RpcAvailableSlashCommand,
	RpcControlDecision,
	RpcControlRequestsState,
	RpcDesktopStatusSnapshot,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcPromptResultFrame,
	RpcSessionState,
	RpcSubagentSnapshot,
} from "../../../packages/coding-agent/src/modes/rpc/rpc-types";
import type { RpcGoalCommand, RpcGoalResult } from "../../../packages/coding-agent/src/modes/rpc/rpc-goal";
import type { TodoPhase } from "../../../packages/coding-agent/src/tools/details/todo";
import type { Goal } from "../../../packages/coding-agent/src/tools/details/goal";
import type { SubagentRunEnd } from "../../../packages/coding-agent/src/task/session-observer-registry";
import type { DesktopAppBridge, ProjectBridge, ProjectRef } from "../bridge";
import type { DraftStore } from "./draft-store";
import type { RemoteDataAdapter } from "./remote/adapter";
export {
	DraftStore,
	draftImagesToContent,
	fileReferenceToken,
	formatDraftMessage,
	formatSelectedExcerpt,
	safeCodeFence,
	sourceLanguageForPath,
} from "./draft-store";
export type {
	DraftFileReference,
	DraftImageAttachment,
	DraftMessageContext,
	DraftReferenceOptions,
	DraftSnapshot,
	DraftTextAttachment,
	DraftTextFileInput,
} from "./draft-store";

export type SessionId = string;
export type MessageId = string;

const EMPTY_MESSAGE_IDS: readonly MessageId[] = Object.freeze([]);
const TRANSCRIPT_WINDOW_SIZE = 100;

export interface RemoteSessionTuple {
	computerId: string;
	instanceId: string;
	sessionId: string;
}

export type AppRoute =
	| { kind: "chat" }
	| { kind: "usage" }
	| { kind: "statistics" }
	| { kind: "settings" }
	| { kind: "files" }
	| { kind: "instances" };

export interface SessionDescriptor {
	id: SessionId;
	kind: "local" | "remote";
	title: string;
	sessionId: string;
	projectId?: string;
	project?: ProjectRef;
	computerId?: string;
	instanceId?: string;
	modelFamily?: string;
	connected: boolean;
}

/** Stable draft identity for one actual session, independent of its transport connection. */
export function sessionDraftKey(descriptor: SessionDescriptor): string {
	if (descriptor.kind === "local")
		return JSON.stringify(["local", descriptor.projectId ?? descriptor.id, descriptor.sessionId]);
	return JSON.stringify([
		"remote",
		descriptor.computerId ?? descriptor.id,
		descriptor.instanceId ?? "",
		descriptor.sessionId,
	]);
}

/** Keep the composer mounted across ordinary updates, but replace its transient UI on rebind. */
export function sessionComposerKey(descriptor: SessionDescriptor): string {
	return JSON.stringify([descriptor.id, sessionDraftKey(descriptor)]);
}

export type PendingAsk = RpcExtensionUIRequest | RemoteAsk;

export interface LocalSessionSnapshot {
	kind: "local";
	state: RpcSessionState;
	/** The transport has reported another active session and its replacement snapshot is still loading. */
	sessionSwitching?: boolean;
	commands: RpcAvailableSlashCommand[];
	asks: readonly PendingAsk[];
	subagents: RpcSubagentSnapshot[];
	/** Current turn only. No arguments, streaming output or completed task payloads. */
	activeTools?: readonly { id: string; name: string; intent?: string }[];
	recentAgents?: readonly {
		id: string;
		status: SubagentRunEnd;
		activity?: string;
		model?: string;
		intelligence?: number;
	}[];
	/** A just-completed or removed goal can leave get_state before the next paint. */
	recentGoal?: Goal;
	completedCompactions?: number;
	desktopStatus: RpcDesktopStatusSnapshot;
	models: Model[];
	thinkingLevels: ThinkingLevel[];
	controlOpen?: boolean;
	controlRequests?: RpcControlRequestsState["requests"];
}

export interface RemoteSessionSnapshot {
	kind: "remote";
	status: RemoteInstanceStatus;
	fastModeActive?: boolean;
	globalFastModeEnabled?: boolean;
	asks: readonly PendingAsk[];
	agents: RemoteAgent[];
	todos: RemoteTodo[];
	models?: string[];
	efforts?: string[];
	rights: RemoteRights;
	controlOpen?: boolean;
	controlRequests: RemoteControlRequest[];
}

export type SessionSnapshot = LocalSessionSnapshot | RemoteSessionSnapshot;

export type SessionEvent =
	| { type: "snapshot"; snapshot: SessionSnapshot }
	| { type: "command.output"; text: string }
	| { type: "transcript.append"; entries: TranscriptMessage[] }
	| { type: "transcript.update"; entry: TranscriptMessage }
	| { type: "transcript.reset"; entries: TranscriptMessage[] }
	| { type: "asks"; asks: readonly PendingAsk[] }
	| { type: "subagents"; subagents: RpcSubagentSnapshot[] }
	| { type: "remote.agents"; agents: RemoteAgent[] }
	| { type: "remote.todos"; todos: RemoteTodo[] }
	| {
			type: "remote.control";
			rights?: RemoteRights;
			controlOpen?: boolean;
			controlRequests?: RemoteControlRequest[];
			request?: RemoteControlRequest;
			decision?: { requestId: string; decision: "allow_10m" | "allow_session" | "deny" | "expired" };
	  }
	| { type: "prompt.result"; result: RpcPromptResultFrame }
	| { type: "extension.request"; request: RpcExtensionUIRequest }
	| { type: "connection"; connected: boolean; error?: string };

export interface ToolActivity {
	toolCallId: string;
	toolName: string;
	state: "running" | "complete" | "error";
	args: unknown;
	intent?: string;
	partialResult?: unknown;
}

export interface TranscriptMessage {
	id: MessageId;
	source: "local" | "remote";
	message: AgentMessage | RemoteBlock;
	status: "history" | "streaming" | "complete";
	/** Exact appended text from one delta frame; absent on snapshots, replacements, and non-text events. */
	textDelta?: string;
	/** Provider content-block index for textDelta. */
	deltaContentIndex?: number;
	/** Provider text-block index whose start event resets any snapshot text before streamed deltas. */
	textBlockStartContentIndex?: number;
	/** Full authoritative text for one completed text block; replaces that block's streamed fragments. */
	textBlockFinal?: { contentIndex: number; text: string };
	/** Raw incremental tool-call JSON, when the active tool arguments are still streaming. */
	toolCallDelta?: { contentIndex: number; json: string };
	/** Content index whose authoritative ToolCall block arrived in this event. */
	toolCallFinalContentIndex?: number;
	/** Current local tool execution state, keyed by the matching assistant tool-call ID. */
	toolActivities?: Readonly<Record<string, ToolActivity>>;
}

interface TranscriptSession {
	allIds: MessageId[];
	ids: readonly MessageId[];
	entries: Map<MessageId, TranscriptMessage>;
	visibleStart: number;
	followingLatest: boolean;
	hasOlder: boolean;
	loadOlder?: () => Promise<boolean>;
	idListeners: Set<() => void>;
	messageListeners: Map<MessageId, Set<(entry: TranscriptMessage | undefined) => void>>;
}

/** Per-session IDs stay stable during token updates; listeners are scoped to one message. */
export class TranscriptStore {
	#sessions = new Map<SessionId, TranscriptSession>();

	getMessageIds(sessionId: SessionId): readonly MessageId[] {
		return this.#sessions.get(sessionId)?.ids ?? EMPTY_MESSAGE_IDS;
	}

	subscribeMessageIds(sessionId: SessionId, listener: () => void): () => void {
		const session = this.#session(sessionId);
		session.idListeners.add(listener);
		return () => session.idListeners.delete(listener);
	}

	getMessage(sessionId: SessionId, messageId: MessageId): TranscriptMessage | undefined {
		return this.#sessions.get(sessionId)?.entries.get(messageId);
	}

	subscribeMessage(
		sessionId: SessionId,
		messageId: MessageId,
		listener: (entry: TranscriptMessage | undefined) => void,
	): () => void {
		const session = this.#session(sessionId);
		let listeners = session.messageListeners.get(messageId);
		if (!listeners) {
			listeners = new Set();
			session.messageListeners.set(messageId, listeners);
		}
		listeners.add(listener);
		return () => {
			listeners?.delete(listener);
			if (listeners?.size === 0) session.messageListeners.delete(messageId);
		};
	}

	hasOlder(sessionId: SessionId): boolean {
		const session = this.#sessions.get(sessionId);
		return session !== undefined && (session.visibleStart > 0 || session.hasOlder);
	}

	async loadOlder(sessionId: SessionId): Promise<boolean> {
		const session = this.#sessions.get(sessionId);
		if (!session) return false;
		session.followingLatest = false;
		if (session.loadOlder && session.hasOlder) return session.loadOlder();
		if (session.visibleStart === 0) return false;
		session.visibleStart = Math.max(0, session.visibleStart - TRANSCRIPT_WINDOW_SIZE);
		session.ids = this.#visibleIds(session);
		session.hasOlder = session.visibleStart > 0 || session.loadOlder !== undefined;
		this.#notifyIds(session);
		return true;
	}

	jumpLatest(sessionId: SessionId): void {
		const session = this.#sessions.get(sessionId);
		if (!session) return;
		session.followingLatest = true;
		session.visibleStart = Math.max(0, session.allIds.length - TRANSCRIPT_WINDOW_SIZE);
		session.ids = this.#visibleIds(session);
		this.#notifyIds(session);
	}

	setLoadOlder(sessionId: SessionId, loadOlder?: () => Promise<boolean>): void {
		const session = this.#session(sessionId);
		session.loadOlder = loadOlder;
		session.hasOlder = loadOlder !== undefined || session.visibleStart > 0;
	}

	replace(sessionId: SessionId, entries: readonly TranscriptMessage[], hasOlder = false): void {
		const session = this.#session(sessionId);
		const changedIds = new Set([...session.allIds, ...entries.map(entry => entry.id)]);
		session.entries.clear();
		const nextIds: MessageId[] = [];
		for (const entry of entries) {
			if (session.entries.has(entry.id)) continue;
			nextIds.push(entry.id);
			session.entries.set(entry.id, { ...entry, textDelta: undefined });
		}
		session.allIds = nextIds;
		session.visibleStart = Math.max(0, nextIds.length - TRANSCRIPT_WINDOW_SIZE);
		session.followingLatest = true;
		session.hasOlder = hasOlder || session.visibleStart > 0;
		session.ids = this.#visibleIds(session);
		for (const id of changedIds) this.#notifyMessage(session, id, session.entries.get(id));
		this.#notifyIds(session);
	}

	append(sessionId: SessionId, entries: readonly TranscriptMessage[]): void {
		if (entries.length === 0) return;
		const session = this.#session(sessionId);
		const previousVisible = session.ids;
		const changedEntries: TranscriptMessage[] = [];
		let idsChanged = false;
		for (const entry of entries) {
			if (!session.entries.has(entry.id)) {
				session.allIds.push(entry.id);
				idsChanged = true;
			}
			session.entries.set(entry.id, entry);
			changedEntries.push(entry);
		}
		if (session.followingLatest) session.visibleStart = Math.max(0, session.allIds.length - TRANSCRIPT_WINDOW_SIZE);
		if (idsChanged) session.ids = this.#visibleIds(session);
		if (idsChanged && !this.#sameIds(previousVisible, session.ids)) this.#notifyIds(session);
		for (const entry of changedEntries) this.#notifyMessage(session, entry.id, entry);
	}

	remove(sessionId: SessionId, messageIds: readonly MessageId[]): void {
		if (messageIds.length === 0) return;
		const session = this.#sessions.get(sessionId);
		if (!session) return;
		const removed = new Set(messageIds);
		const previousVisible = session.ids;
		const previousVisibleStart = session.visibleStart;
		const previousHasOlder = previousVisibleStart > 0 || session.hasOlder;
		let visibleRemoved = 0;
		let write = 0;
		let changed = false;
		for (let read = 0; read < session.allIds.length; read++) {
			const id = session.allIds[read]!;
			if (!removed.has(id)) {
				session.allIds[write++] = id;
				continue;
			}
			removed.delete(id);
			if (read < previousVisibleStart) visibleRemoved++;
			changed = true;
			session.entries.delete(id);
			this.#notifyMessage(session, id, undefined);
		}
		session.allIds.length = write;
		if (!changed) return;
		session.visibleStart = session.followingLatest
			? Math.max(0, session.allIds.length - TRANSCRIPT_WINDOW_SIZE)
			: Math.max(0, previousVisibleStart - visibleRemoved);
		session.ids = this.#visibleIds(session);
		session.hasOlder = session.loadOlder !== undefined || session.visibleStart > 0;
		const hasOlderChanged = previousHasOlder !== (session.hasOlder || session.visibleStart > 0);
		if (hasOlderChanged || !this.#sameIds(previousVisible, session.ids)) this.#notifyIds(session);
	}

	prepend(sessionId: SessionId, entries: readonly TranscriptMessage[], hasOlder: boolean): void {
		const session = this.#session(sessionId);
		const previousVisible = session.ids;
		const added: MessageId[] = [];
		for (const entry of entries) {
			if (!session.entries.has(entry.id)) added.push(entry.id);
			session.entries.set(entry.id, entry);
		}
		if (added.length > 0) {
			session.allIds.unshift(...added);
			session.visibleStart = Math.max(0, session.visibleStart - added.length);
		}
		session.ids = this.#visibleIds(session);
		session.hasOlder = hasOlder || session.visibleStart > 0;
		for (const entry of entries) this.#notifyMessage(session, entry.id, entry);
		if (!this.#sameIds(previousVisible, session.ids)) this.#notifyIds(session);
	}

	update(sessionId: SessionId, entry: TranscriptMessage): void {
		const session = this.#session(sessionId);
		if (session.entries.has(entry.id)) {
			session.entries.set(entry.id, entry);
			this.#notifyMessage(session, entry.id, entry);
			return;
		}
		const previousVisible = session.ids;
		session.allIds.push(entry.id);
		if (session.followingLatest) session.visibleStart = Math.max(0, session.allIds.length - TRANSCRIPT_WINDOW_SIZE);
		session.entries.set(entry.id, entry);
		session.ids = this.#visibleIds(session);
		if (!this.#sameIds(previousVisible, session.ids)) this.#notifyIds(session);
		this.#notifyMessage(session, entry.id, entry);
	}

	clear(sessionId: SessionId): void {
		const session = this.#sessions.get(sessionId);
		if (!session) return;
		const oldIds = session.allIds;
		this.#sessions.delete(sessionId);
		for (const id of oldIds) this.#notifyMessage(session, id, undefined);
		this.#notifyIds(session);
		session.idListeners.clear();
		session.messageListeners.clear();
	}

	#session(sessionId: SessionId): TranscriptSession {
		let session = this.#sessions.get(sessionId);
		if (!session) {
			session = {
				allIds: [],
				ids: [],
				entries: new Map(),
				visibleStart: 0,
				followingLatest: true,
				hasOlder: false,
				idListeners: new Set(),
				messageListeners: new Map(),
			};
			this.#sessions.set(sessionId, session);
		}
		return session;
	}

	#visibleIds(session: TranscriptSession): MessageId[] {
		return session.allIds.slice(session.visibleStart);
	}

	#notifyIds(session: TranscriptSession): void {
		for (const listener of session.idListeners) listener();
	}

	#notifyMessage(session: TranscriptSession, messageId: MessageId, entry: TranscriptMessage | undefined): void {
		for (const listener of session.messageListeners.get(messageId) ?? []) listener(entry);
	}

	#sameIds(left: readonly MessageId[], right: readonly MessageId[]): boolean {
		return left.length === right.length && left.every((id, index) => id === right[index]);
	}
}

export interface SessionCommandAPI {
	prompt(message: string, behavior?: "steer" | "followUp", images?: ImageContent[]): Promise<string>;
	steer(message: string, images?: ImageContent[]): Promise<void>;
	followUp(message: string, images?: ImageContent[]): Promise<void>;
	abort(): Promise<void>;
	resume(): Promise<void>;
	setModel(provider: string, modelId: string): Promise<Model | void>;
	setThinkingLevel(level: ThinkingLevel | "auto" | "inherit"): Promise<void>;
	clearContext?(): Promise<number>;
	setFastMode?(enabled: boolean): Promise<boolean>;
	setSlowMode?(enabled: boolean): Promise<boolean>;
	getLastAssistantText?(): Promise<string | null>;
	goal?(command: RpcGoalCommand): Promise<RpcGoalResult>;
	answerAsk(askId: string, answers: Record<string, string | string[]>): Promise<void>;
	respondUI(response: RpcExtensionUIResponse): Promise<void>;
	runCommand(name: string, args?: string): Promise<string>;
	setControlOpen?(open: boolean): Promise<void>;
	decideControlRequest?(requestId: string, decision: RpcControlDecision): Promise<boolean>;
	requestControl?(): Promise<void>;
	revokeControl?(grantId: string): Promise<void>;
	setTodos?(phases: TodoPhase[]): Promise<TodoPhase[]>;
	cancelSubagent?(subagentId: string): Promise<void>;
	steerSubagent?(subagentId: string, message: string): Promise<void>;
}

export interface SessionConnection {
	descriptor: SessionDescriptor;
	getSnapshot(): SessionSnapshot | null;
	loadInitial(): Promise<SessionSnapshot>;
	subscribe(listener: (event: SessionEvent) => void): () => void;
	getPendingAsks?(): readonly PendingAsk[];
	getAttachment?(attachmentId: string, signal?: AbortSignal): Promise<Blob>;
	commands: SessionCommandAPI;
	transcript: TranscriptStore;
	getReport?(options: ReportRequest): Promise<RemoteUsageReport | RemoteDashboardReport>;
	close(): Promise<void>;
}

export interface SessionManager {
	list(): readonly SessionDescriptor[];
	recent(): readonly SessionDescriptor[];
	archived(): readonly SessionDescriptor[];
	archive(descriptor: SessionDescriptor): boolean;
	restore(descriptor: SessionDescriptor): boolean;
	get(id: SessionId): SessionConnection | undefined;
	activeId(): SessionId | null;
	select(id: SessionId | null): Promise<void>;
	subscribe(listener: () => void): () => void;
	register(connection: SessionConnection, requestedSessionId?: string): () => void;
	openLocal(
		project: ProjectRef,
		options?: { sessionId?: string; provider?: string; modelId?: string },
	): Promise<SessionConnection>;
	openRecent(descriptor: SessionDescriptor): Promise<SessionConnection>;
	openRemote(tuple: RemoteSessionTuple, adapter: RemoteDataAdapter): Promise<SessionConnection>;
	close(id: SessionId): Promise<void>;
}

export interface ReportSource {
	id: string;
	label: string;
	kind: "local" | "remote";
}

export type ReportRequest =
	| { report: "usage"; refresh?: boolean }
	| { report: "statistics"; range?: DashboardReportRange };

export interface RendererAPI {
	sessions: SessionManager;
	transcript: TranscriptStore;
	drafts: DraftStore;
	projects: ProjectBridge;
	app: Pick<DesktopAppBridge, "quit" | "openExternal">;
	getReportSources(): Promise<ReportSource[]>;
	getReport(sourceId: string, options: ReportRequest): Promise<RemoteUsageReport | RemoteDashboardReport>;
	openRemoteSession(tuple: RemoteSessionTuple): Promise<void>;
	remote?: RemoteDataAdapter;
}
