import type { AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import type { DesktopBridge, LocalSessionOptions, ProjectRef, RpcDesktopFrame } from "../bridge";
import type {
	RpcCommand,
	RpcControlDecision,
	RpcControlRequestsState,
	RpcDesktopStatusSnapshot,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcGlobalFastModeState,
	RpcResponse,
	RpcSessionState,
	RpcSubagentLifecycleFrame,
	RpcSubagentProgressFrame,
	RpcSubagentSnapshot,
	RpcProjectedSessionEventFrame,
} from "../../../packages/coding-agent/src/modes/rpc/rpc-types";
import type { RpcGoalCommand, RpcGoalResult } from "../../../packages/coding-agent/src/modes/rpc/rpc-goal";
import type { RpcMessagesPage } from "../../../packages/coding-agent/src/modes/rpc/rpc-messages";
import type { RemoteBlock } from "../../../packages/coding-agent/src/remote/protocol";
import type {
	RemoteDashboardReport,
	RemoteUsageReport,
} from "../../../packages/coding-agent/src/remote/report-provider";
import type { TodoPhase } from "../../../packages/coding-agent/src/tools/details/todo";
import type {
	LocalSessionSnapshot,
	PendingAsk,
	ReportRequest,
	SessionCommandAPI,
	SessionConnection,
	SessionDescriptor,
	SessionEvent,
	SessionSnapshot,
	TranscriptMessage,
	TranscriptStore,
	ToolActivity,
} from "./session";
import { parseGlobalFastArgument } from "./global-fast-command";
import { agentModel, agentStep } from "./work-state";

type RpcCommandBody = RpcCommand extends infer Command
	? Command extends { id?: string }
		? Omit<Command, "id">
		: never
	: never;

const SESSION_RELOAD_READS: ReadonlySet<RpcCommandBody["type"]> = new Set([
	"get_state",
	"get_desktop_status",
	"get_subagents",
	"get_messages",
	"get_messages_page",
	"get_control_open",
	"get_control_requests",
]);

const SESSION_TARGETED_COMMANDS: ReadonlySet<RpcCommandBody["type"]> = new Set([
	"prompt",
	"steer",
	"follow_up",
	"abort_and_prompt",
	"abort",
	"clear_context",
	"set_fast_mode",
	"set_slow_mode",
	"goal",
	"set_model",
	"set_thinking_level",
]);

type MessageLifecycleFrame = Extract<
	RpcProjectedSessionEventFrame,
	{ type: "message_start" | "message_update" | "message_end" }
>;

interface PendingRpcRequest {
	resolve(response: RpcResponse): void;
	reject(error: Error): void;
	timer: number | NodeJS.Timeout;
}

interface PendingSlashCommand {
	name: string;
	output: string[];
	resolve(output: string): void;
	reject(error: Error): void;
	timer: number | NodeJS.Timeout;
}

interface BufferedFrame {
	sequence: number;
	frame: RpcDesktopFrame;
}

export class RpcSessionCommandError extends Error {
	constructor(
		message: string,
		readonly command: string,
		readonly code?: string,
	) {
		super(message);
		this.name = "RpcSessionCommandError";
	}
}

function responseData<T>(response: RpcResponse): T {
	if (response.success === false) throw new RpcSessionCommandError(response.error, response.command, response.code);
	if (!("data" in response)) throw new Error(`RPC ${response.command} response has no data`);
	return response.data as T;
}

function messageIdentity(message: AgentMessage, fallback: string): string {
	const timestamp = "timestamp" in message ? message.timestamp : undefined;
	if (typeof timestamp !== "number") return `local:${fallback}`;
	const suffix = message.role === "toolResult" ? `:${message.toolCallId}` : "";
	return `local:${message.role}:${timestamp}${suffix}`;
}

function visibleMessage(message: AgentMessage): AgentMessage {
	if (message.role !== "assistant") return message;
	return {
		...message,
		content: message.content.map(block => {
			if (block.type === "thinking" && block.narration === true) return { type: "text", text: block.thinking };
			if (block.type === "thinking") return { ...block, thinking: "" };
			if (block.type === "redactedThinking") return { ...block, data: "" };
			return block;
		}),
	};
}

function isAssistantEntry(
	entry: TranscriptMessage | undefined,
): entry is TranscriptMessage & { message: AssistantMessage } {
	return (
		entry !== undefined && entry.source === "local" && "role" in entry.message && entry.message.role === "assistant"
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asyncJobState(value: unknown): string | undefined {
	if (!isRecord(value) || !isRecord(value.details)) return undefined;
	const async = value.details.async;
	if (!isRecord(async) || typeof async.jobId !== "string") return undefined;
	return typeof async.state === "string" ? async.state : undefined;
}

function asyncJobType(value: unknown): string | undefined {
	if (!isRecord(value) || !isRecord(value.details)) return undefined;
	const async = value.details.async;
	if (!isRecord(async) || typeof async.jobId !== "string") return undefined;
	return typeof async.type === "string" ? async.type : undefined;
}

function isMessageLifecycleFrame(frame: RpcDesktopFrame): frame is MessageLifecycleFrame {
	return frame.type === "message_start" || frame.type === "message_update" || frame.type === "message_end";
}

function isWaitingForResponse(request: RpcExtensionUIRequest): boolean {
	return (
		request.method === "select" ||
		request.method === "confirm" ||
		request.method === "input" ||
		request.method === "editor" ||
		request.method === "ask" ||
		request.method === "form"
	);
}

export class LocalRpcSession implements SessionConnection {
	readonly commands: SessionCommandAPI;
	readonly transcript: TranscriptStore;
	descriptor: SessionDescriptor;
	#connectionId: string | undefined;
	#unsubscribeFrame: (() => void) | undefined;
	#listeners = new Set<(event: SessionEvent) => void>();
	#pending = new Map<string, PendingRpcRequest>();
	#pendingSlashCommands = new Map<string, PendingSlashCommand>();
	#activeSlashCommandId: string | undefined;
	#requestSequence = 0;
	#frameSequence = 0;
	#lastMessageSnapshotBoundary: number | undefined;
	#messageBoundaryById = new Map<string, number>();
	#responseBoundaries = new Map<string, number>();
	#loading = true;
	#closed = false;
	#snapshot: LocalSessionSnapshot | null = null;
	#initialization: Promise<SessionSnapshot> | undefined;
	#bufferedFrames: BufferedFrame[] = [];
	#messageIds = new Map<string, string>();
	#toolRows = new Map<string, string>();
	#asks = new Map<string, RpcExtensionUIRequest>();
	#asksSnapshot: readonly PendingAsk[] = [];
	#refreshQueued = false;
	#ready = Promise.withResolvers<void>();

	constructor(
		readonly bridge: DesktopBridge,
		readonly project: ProjectRef,
		readonly options: Omit<LocalSessionOptions, "projectId">,
		readonly sharedTranscript: TranscriptStore,
	) {
		this.transcript = sharedTranscript;
		this.descriptor = {
			id: `local:${project.id}:${options.sessionId ?? "new"}`,
			kind: "local",
			title: project.label,
			sessionId: options.sessionId ?? "",
			projectId: project.id,
			project,
			connected: false,
		};
		this.commands = {
			prompt: (message, behavior, images) => this.#prompt(message, behavior, images),
			steer: (message, images) =>
				this.#sendCommand({ type: "steer", message, ...(images?.length ? { images } : {}) }),
			followUp: (message, images) =>
				this.#sendCommand({ type: "follow_up", message, ...(images?.length ? { images } : {}) }),
			abort: () => this.#sendCommand({ type: "abort" }),
			resume: () => this.#sendCommand({ type: "resume" }),
			setModel: (provider, modelId) => this.#data<Model>({ type: "set_model", provider, modelId }),
			setThinkingLevel: level => this.#sendCommand({ type: "set_thinking_level", level }),
			clearContext: () => this.#clearContext(),
			setFastMode: enabled => this.#setFastMode(enabled),
			setSlowMode: enabled => this.#setSlowMode(enabled),
			getLastAssistantText: () =>
				this.#data<{ text: string | null }>({ type: "get_last_assistant_text" }).then(data => data.text),
			goal: async (command: RpcGoalCommand) => {
				const result = await this.#data<RpcGoalResult>({ type: "goal", ...command });
				await this.#refreshState();
				return result;
			},
			answerAsk: (askId, answers) => this.#answerAsk(askId, answers),
			respondUI: response => this.#respondUI(response),
			runCommand: (name, args) => {
				if (name.toLowerCase() === "globalfast") return this.#runGlobalFast(args);
				return this.#runSlashCommand(name, args);
			},
			setControlOpen: open =>
				this.#sendCommand({ type: "set_control_open", sessionId: this.descriptor.sessionId, open }),
			decideControlRequest: (requestId, decision: RpcControlDecision) =>
				this.#data<{ applied: boolean }>({
					type: "decide_control_request",
					sessionId: this.descriptor.sessionId,
					requestId,
					decision,
				}).then(result => result.applied),
			setTodos: async (phases: TodoPhase[]) => {
				const { todoPhases } = await this.#data<{ todoPhases: TodoPhase[] }>({ type: "set_todos", phases });
				this.#patchState({ todoPhases });
				return todoPhases;
			},
			cancelSubagent: subagentId =>
				this.#data<{ cancelled: boolean }>({ type: "cancel_subagent", subagentId }).then(() => undefined),
			steerSubagent: (subagentId, message) => this.#sendCommand({ type: "steer_subagent", subagentId, message }),
		};
	}

	getSnapshot(): SessionSnapshot | null {
		return this.#snapshot;
	}

	getReport(options: ReportRequest): Promise<RemoteUsageReport | RemoteDashboardReport> {
		if (options.report === "usage") {
			return this.#data<RemoteUsageReport>({
				type: "get_desktop_report",
				report: "usage",
				refresh: options.refresh,
			});
		}
		return this.#data<RemoteDashboardReport>({
			type: "get_desktop_report",
			report: "statistics",
			range: options.range,
		});
	}

	loadInitial(): Promise<SessionSnapshot> {
		this.#initialization ??= this.#initialize();
		return this.#initialization;
	}

	subscribe(listener: (event: SessionEvent) => void): () => void {
		this.#listeners.add(listener);
		if (this.#snapshot) listener({ type: "snapshot", snapshot: this.#snapshot });
		return () => this.#listeners.delete(listener);
	}

	getPendingAsks(): readonly PendingAsk[] {
		return this.#asksSnapshot;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#ready.resolve();
		this.#unsubscribeFrame?.();
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error("Session closed"));
		}
		this.#pending.clear();
		this.#failPendingSlashCommands(new Error("Session closed"));
		this.transcript.clear(this.descriptor.id);
		this.#snapshot = null;
		this.#messageIds.clear();
		this.#messageBoundaryById.clear();
		this.#responseBoundaries.clear();
		this.#toolRows.clear();
		this.#bufferedFrames = [];
		this.#asks.clear();
		this.#listeners.clear();
		if (this.#connectionId) await this.bridge.local.stop(this.#connectionId);
	}

	async #initialize(): Promise<SessionSnapshot> {
		const started = await this.bridge.local.start({
			projectId: this.project.id,
			sessionId: this.options.sessionId,
			provider: this.options.provider,
			modelId: this.options.modelId,
		});
		if (this.#closed) {
			await this.bridge.local.stop(started.connectionId);
			throw new Error("Session closed during startup");
		}
		this.#connectionId = started.connectionId;
		this.#unsubscribeFrame = this.bridge.local.onFrame(started.connectionId, frame => this.#receiveFrame(frame));
		await this.#ready.promise;
		const ready = await this.#request({ type: "negotiate_protocol", protocolVersion: 2 });
		responseData(ready);
		const filter = await this.#request({
			type: "set_event_filter",
			events: null,
			messageUpdates: "delta",
		});
		responseData(filter);
		responseData(await this.#request({ type: "set_subagent_subscription", level: "progress" }));
		responseData(await this.#request({ type: "set_ask_dialog", enabled: true }));

		const [state, commands, models, thinkingLevels, desktopStatus, subagents, messages] = await Promise.all([
			this.#data<RpcSessionState>({ type: "get_state" }),
			this.#data<{ commands: LocalSessionSnapshot["commands"] }>({ type: "get_available_commands" }).then(
				data => data.commands,
			),
			this.#data<{ models: Model[] }>({ type: "get_available_models" }).then(data => data.models),
			this.#data<{ levels: ThinkingLevel[] }>({ type: "get_available_thinking_levels" }).then(data => data.levels),
			this.#data<RpcDesktopStatusSnapshot>({ type: "get_desktop_status" }),
			this.#data<{ subagents: RpcSubagentSnapshot[] }>({ type: "get_subagents" }).then(data => data.subagents),
			this.#loadMessageHistory(),
		]);

		this.#replaceTranscriptHistory(messages, state);
		this.descriptor.sessionId = state.sessionId;
		// `id` is the renderer's stable connection key; the RPC may resolve a different
		// persisted session id, but that must not move its TranscriptStore namespace.
		this.descriptor.title = state.sessionName || this.project.label;
		this.descriptor.connected = true;
		this.descriptor.modelFamily = state.model
			? classifyModel(state.model.provider, state.model.id, { lenient: true }).family
			: undefined;
		this.#snapshot = {
			kind: "local",
			state,
			commands,
			asks: this.#asksSnapshot,
			subagents,
			desktopStatus,
			models,
			thinkingLevels,
		};
		await this.#refreshControlState();
		const snapshot = this.#snapshot;
		if (!snapshot) throw new Error("Local session snapshot was not initialized");

		const buffered = this.#bufferedFrames;
		this.#bufferedFrames = [];
		this.#loading = false;
		this.#emit({ type: "snapshot", snapshot });
		for (const item of buffered) {
			if (isMessageLifecycleFrame(item.frame)) {
				let messageId = this.#messageIds.get(item.frame.messageId);
				if (item.frame.type === "message_start") {
					messageId = this.#rememberMessageId(item.frame.messageId, item.frame.message);
				} else if (item.frame.type === "message_end") {
					messageId ??= messageIdentity(item.frame.message, item.frame.messageId);
				}
				const pageBoundary = messageId === undefined ? undefined : this.#messageBoundaryById.get(messageId);
				if (pageBoundary !== undefined && item.sequence <= pageBoundary) {
					if (item.frame.type === "message_end") this.#messageIds.delete(item.frame.messageId);
					continue;
				}
				this.#applyMessageFrame(item.frame);
				continue;
			}
			if (this.#coveredByInitialSnapshot(item.frame, item.sequence)) continue;
			this.#applyFrame(item.frame);
		}
		this.#pruneCompletedToolRows(messages);
		this.#messageBoundaryById.clear();
		this.#responseBoundaries.clear();
		return this.#snapshot ?? snapshot;
	}

	async #loadMessageHistory(): Promise<AgentMessage[]> {
		for (let attempt = 0; attempt < 3; attempt++) {
			this.#lastMessageSnapshotBoundary = undefined;
			this.#messageBoundaryById.clear();
			const messages: AgentMessage[] = [];
			const seenCursors = new Set<string>();
			let cursor: string | undefined;
			let totalMessages: number | undefined;
			try {
				do {
					const page = await this.#data<RpcMessagesPage>({
						type: "get_messages_page",
						cursor,
						limit: 256,
					});
					const pageBoundary = this.#lastMessageSnapshotBoundary ?? this.#frameSequence;
					for (let index = 0; index < page.messages.length; index++) {
						const message = page.messages[index];
						this.#messageBoundaryById.set(
							messageIdentity(message, `${this.#connectionId}:${messages.length + index}`),
							pageBoundary,
						);
					}
					if (
						!Number.isSafeInteger(page.totalMessages) ||
						page.totalMessages < 0 ||
						(totalMessages !== undefined && page.totalMessages !== totalMessages)
					)
						throw new Error("RPC message pagination returned inconsistent totals");
					totalMessages = page.totalMessages;
					messages.push(...page.messages);
					cursor = page.nextCursor;
					if (cursor && seenCursors.has(cursor)) throw new Error("RPC message pagination repeated a cursor");
					if (cursor) seenCursors.add(cursor);
					if (cursor && page.messages.length === 0) throw new Error("RPC message pagination made no progress");
				} while (cursor);
				if (messages.length !== totalMessages)
					throw new Error("RPC message pagination ended before the advertised total");
				return messages;
			} catch (error) {
				if (
					!(error instanceof RpcSessionCommandError) ||
					(error.code !== "stale_cursor" && error.code !== "session_busy") ||
					attempt === 2
				)
					throw error;
				const data = await this.#data<{ messages: AgentMessage[] }>({ type: "get_messages" });
				const boundary = this.#lastMessageSnapshotBoundary ?? this.#frameSequence;
				this.#messageBoundaryById.clear();
				for (let index = 0; index < data.messages.length; index++) {
					const message = data.messages[index];
					this.#messageBoundaryById.set(messageIdentity(message, `${this.#connectionId}:${index}`), boundary);
				}
				return data.messages;
			}
		}
		throw new Error("RPC message history could not be read");
	}

	#replaceTranscriptHistory(messages: readonly AgentMessage[], state: RpcSessionState): void {
		const entries: TranscriptMessage[] = messages.map((message, index) => ({
			id: messageIdentity(message, String(this.#connectionId) + ":" + index),
			source: "local" as const,
			message: visibleMessage(message),
			status: "history" as const,
		}));
		if (state.isStreaming) {
			const last = entries.at(-1);
			if (isAssistantEntry(last) && last.message.completedAt === undefined)
				entries[entries.length - 1] = { ...last, status: "streaming" };
		}
		this.#messageIds.clear();
		this.#toolRows.clear();
		for (const entry of entries) this.#registerToolRows(entry.id, entry.message);
		this.transcript.replace(this.descriptor.id, entries, false);
	}

	async #reloadSessionAfterChange(): Promise<void> {
		if (this.#closed || this.#loading) return;
		this.#loading = true;
		this.#responseBoundaries.clear();
		let loaded = false;
		let historyMessages: AgentMessage[] | undefined;
		try {
			const [state, desktopStatus, subagents, messages] = await Promise.all([
				this.#data<RpcSessionState>({ type: "get_state" }),
				this.#data<RpcDesktopStatusSnapshot>({ type: "get_desktop_status" }),
				this.#data<{ subagents: RpcSubagentSnapshot[] }>({ type: "get_subagents" }).then(data => data.subagents),
				this.#loadMessageHistory(),
			]);
			if (this.#closed) return;
			historyMessages = messages;
			this.#replaceTranscriptHistory(messages, state);
			this.descriptor.sessionId = state.sessionId;
			this.descriptor.title = state.sessionName || this.project.label;
			this.descriptor.modelFamily = state.model
				? classifyModel(state.model.provider, state.model.id, { lenient: true }).family
				: undefined;
			this.#replaceSnapshot({
				state,
				desktopStatus,
				subagents,
				activeTools: undefined,
				recentAgents: undefined,
				recentGoal: undefined,
			});
			await this.#refreshControlState();
			loaded = true;
		} catch (error) {
			this.#emit({
				type: "connection",
				connected: false,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			this.#loading = false;
			const buffered = this.#bufferedFrames;
			this.#bufferedFrames = [];
			if (!this.#closed && loaded) {
				this.#emit({ type: "snapshot", snapshot: this.#snapshot! });
				for (const item of buffered) {
					if (isMessageLifecycleFrame(item.frame)) {
						this.#applyMessageFrame(item.frame);
						continue;
					}
					if (this.#coveredByInitialSnapshot(item.frame, item.sequence)) continue;
					this.#applyFrame(item.frame);
				}
				if (!this.#loading) this.#replaceSnapshot({ sessionSwitching: false });
			}
			if (historyMessages) this.#pruneCompletedToolRows(historyMessages);
			this.#messageBoundaryById.clear();
			this.#responseBoundaries.clear();
		}
	}

	async #refreshControlState(): Promise<void> {
		if (!this.#snapshot) return;
		try {
			const [open, requests] = await Promise.all([
				this.#data<{ sessionId: string; open: boolean }>({
					type: "get_control_open",
					sessionId: this.descriptor.sessionId,
				}),
				this.#data<RpcControlRequestsState>({
					type: "get_control_requests",
					sessionId: this.descriptor.sessionId,
				}),
			]);
			this.#replaceSnapshot({ controlOpen: open.open, controlRequests: requests.requests });
		} catch {
			// Hosts without an attached remote controller do not have control state.
		}
	}

	#receiveFrame(frame: RpcDesktopFrame): void {
		if (this.#closed) return;
		this.#frameSequence++;
		if (frame.type === "ready") {
			this.#ready.resolve();
			return;
		}
		if (frame.type === "response") {
			if (this.#loading) this.#responseBoundaries.set(frame.command, this.#frameSequence);
			if (this.#loading && (frame.command === "get_messages_page" || frame.command === "get_messages"))
				this.#lastMessageSnapshotBoundary = this.#frameSequence;
			const pending = frame.id ? this.#pending.get(frame.id) : undefined;
			if (!pending || !frame.id) return;
			clearTimeout(pending.timer);
			this.#pending.delete(frame.id);
			pending.resolve(frame);
			return;
		}
		if (frame.type === "process_error" || frame.type === "process_exit") {
			const message =
				frame.type === "process_error"
					? frame.message
					: `OMP session process exited${frame.exitCode === null ? "" : ` (${frame.exitCode})`}`;
			this.descriptor.connected = false;
			this.#ready.reject(new Error(message));
			for (const pending of this.#pending.values()) {
				clearTimeout(pending.timer);
				pending.reject(new Error(message));
			}
			this.#pending.clear();
			this.#failPendingSlashCommands(new Error(message));
			this.#emit({ type: "connection", connected: false, error: message });
			return;
		}
		if (this.#loading && frame.type === "extension_ui_request") {
			this.#handleUIRequest(frame);
			return;
		}
		if (this.#loading) {
			this.#bufferedFrames.push({ sequence: this.#frameSequence, frame });
			return;
		}
		this.#applyFrame(frame);
	}

	#coveredByInitialSnapshot(frame: RpcDesktopFrame, sequence: number): boolean {
		let command: string | undefined;
		switch (frame.type) {
			case "control_open_state":
				command = "get_control_open";
				break;
			case "control_requests_update":
				command = "get_control_requests";
				break;
			case "available_commands_update":
				command = "get_available_commands";
				break;
			case "goal_updated":
			case "manual_compaction_start":
			case "auto_compaction_start":
			case "manual_compaction_end":
			case "auto_compaction_end":
			case "fast_mode_changed":
				command = "get_state";
				break;
			case "subagent_lifecycle":
			case "subagent_progress":
			case "subagent_event":
				command = "get_subagents";
				break;
			case "agent_start":
			case "agent_end":
			case "session_settled":
			case "model_changed":
			case "thinking_level_changed":
			case "queue_update":
				command = "get_state";
				break;
			case "tool_execution_start":
			case "tool_execution_update":
			case "tool_execution_end": {
				const messageId = this.#toolRows.get(frame.toolCallId);
				const boundary = messageId ? this.#messageBoundaryById.get(messageId) : undefined;
				return boundary !== undefined && sequence <= boundary;
			}
			default:
				return false;
		}
		const boundary = this.#responseBoundaries.get(command);
		return boundary !== undefined && sequence <= boundary;
	}

	#applyFrame(frame: RpcDesktopFrame): void {
		if (isMessageLifecycleFrame(frame)) {
			this.#applyMessageFrame(frame);
			return;
		}
		switch (frame.type) {
			case "extension_ui_request":
				this.#handleUIRequest(frame);
				return;
			case "control_open_state":
				if (this.#snapshot && frame.sessionId === this.descriptor.sessionId)
					this.#replaceSnapshot({ controlOpen: frame.open });
				return;
			case "control_requests_update":
				if (this.#snapshot && frame.sessionId === this.descriptor.sessionId)
					this.#replaceSnapshot({ controlRequests: frame.requests });
				return;
			case "available_commands_update":
				if (this.#snapshot) this.#replaceSnapshot({ commands: frame.commands });
				return;
			case "session_info_update":
				if (frame.sessionId !== this.descriptor.sessionId) {
					this.#replaceSnapshot({ sessionSwitching: true });
					void this.#reloadSessionAfterChange();
					return;
				}
				this.descriptor.title = frame.title || this.project.label;
				if (this.#snapshot)
					this.#replaceSnapshot({
						state: { ...this.#snapshot.state, sessionName: frame.title },
					});
				return;
			case "fast_mode_changed":
				this.#patchState({
					fastModeEnabled: frame.enabled,
					fastModeActive: frame.active,
					globalFastModeEnabled: frame.globalEnabled,
				});
				return;
			case "subagent_lifecycle":
			case "subagent_progress":
				this.#updateAgent(frame);
				return;
			case "goal_updated": {
				const snapshot = this.#snapshot;
				if (!snapshot) return;
				const goal = frame.goal;
				const previous = snapshot.state.goal?.goal ?? snapshot.recentGoal;
				if (
					goal &&
					goal.id === previous?.id &&
					goal.status === previous.status &&
					goal.objective === previous.objective
				)
					return;
				if (!goal && !previous) return;
				const last = goal ?? previous;
				const terminal = last?.status === "complete" || last?.status === "dropped";
				this.#replaceSnapshot({
					state: { ...snapshot.state, goal: frame.state ?? null },
					recentGoal: terminal ? last : frame.state ? undefined : (goal ?? undefined),
				});
				return;
			}
			case "manual_compaction_start":
			case "auto_compaction_start":
				this.#patchState({ isCompacting: true });
				return;
			case "manual_compaction_end":
			case "auto_compaction_end": {
				const snapshot = this.#snapshot;
				if (!snapshot) return;
				const committed = frame.result && !frame.aborted && !frame.skipped && !frame.errorMessage;
				this.#replaceSnapshot({
					state: { ...snapshot.state, isCompacting: false },
					completedCompactions: (snapshot.completedCompactions ?? 0) + (committed ? 1 : 0),
				});
				this.#scheduleStateRefresh();
				return;
			}
			case "agent_start":
				this.#patchState({ isStreaming: true });
				return;
			case "agent_end":
			case "session_settled":
				if (this.#snapshot?.activeTools?.length) this.#replaceSnapshot({ activeTools: undefined });
				this.#scheduleStateRefresh();
				return;
			case "model_changed":
			case "thinking_level_changed":
			case "queue_update":
				this.#scheduleStateRefresh();
				return;
			case "tool_execution_start":
			case "tool_execution_update":
				this.#updateToolActivity(frame);
				return;
			case "tool_execution_end":
				this.#updateToolActivity(frame);
				this.#scheduleStateRefresh();
				return;
			case "prompt_result":
				if (this.#settleSlashCommand(frame)) return;
				this.#emit({ type: "prompt.result", result: frame });
				return;
			case "command_output": {
				const pending = this.#activeSlashCommandId
					? this.#pendingSlashCommands.get(this.#activeSlashCommandId)
					: undefined;
				pending?.output.push(frame.text);
				this.#emit({ type: "command.output", text: frame.text });
				return;
			}
			default:
				return;
		}
	}

	#applyMessageFrame(frame: MessageLifecycleFrame): void {
		// A background delivery or goal continuation can start another run before the
		// last agent's result has even been painted. Keep receipts until real input.
		if (frame.type !== "message_update" && frame.message.role === "user" && !frame.message.synthetic) {
			const goal = this.#snapshot?.recentGoal;
			const terminal = goal?.status === "complete" || goal?.status === "dropped";
			if (this.#snapshot?.recentAgents?.length || terminal)
				this.#replaceSnapshot({ recentAgents: undefined, recentGoal: terminal ? undefined : goal });
		}
		switch (frame.type) {
			case "message_start": {
				const id = this.#rememberMessageId(frame.messageId, frame.message);
				const previous = this.transcript.getMessage(this.descriptor.id, id);
				if (previous?.status === "history") return;
				const entry: TranscriptMessage = {
					id,
					source: "local",
					message: visibleMessage(frame.message),
					status: "streaming",
				};
				this.#registerToolRows(id, entry.message);
				this.transcript.update(this.descriptor.id, entry);
				return;
			}
			case "message_end": {
				const id = this.#messageIds.get(frame.messageId) ?? messageIdentity(frame.message, frame.messageId);
				const entry: TranscriptMessage = {
					id,
					source: "local",
					message: visibleMessage(frame.message),
					status: "complete",
				};
				this.#registerToolRows(id, entry.message);
				this.transcript.update(this.descriptor.id, entry);
				if (
					frame.message.role === "toolResult" &&
					asyncJobState(frame.message) !== "running" &&
					asyncJobType(frame.message) !== "task"
				) {
					this.#toolRows.delete(frame.message.toolCallId);
				}
				this.#messageIds.delete(frame.messageId);
				return;
			}
			case "message_update":
				this.#applyAssistantDelta(frame);
				return;
		}
	}

	#applyAssistantDelta(frame: Extract<MessageLifecycleFrame, { type: "message_update" }>): void {
		const update = frame.assistantMessageEvent;
		if (update.type === "start") {
			const message = "message" in update ? update.message : update.partial;
			const id = this.#messageIds.get(frame.messageId) ?? messageIdentity(message, frame.messageId);
			this.#messageIds.set(frame.messageId, id);
			const entry: TranscriptMessage = {
				id,
				source: "local",
				message: visibleMessage(message),
				status: "streaming",
			};
			this.#registerToolRows(id, entry.message);
			this.transcript.update(this.descriptor.id, entry);
			return;
		}
		const id = this.#messageIds.get(frame.messageId);
		if (!id) return;
		const current = this.transcript.getMessage(this.descriptor.id, id);
		if (!isAssistantEntry(current)) return;
		let entry: TranscriptMessage = {
			...current,
			textDelta: undefined,
			deltaContentIndex: undefined,
			textBlockStartContentIndex: undefined,
			textBlockFinal: undefined,
			toolCallDelta: undefined,
			toolCallFinalContentIndex: undefined,
		};
		switch (update.type) {
			case "text_delta":
				entry = { ...entry, textDelta: update.delta, deltaContentIndex: update.contentIndex };
				break;
			case "text_end":
				entry = { ...entry, textBlockFinal: { contentIndex: update.contentIndex, text: update.content } };
				break;
			case "toolcall_delta":
				entry = {
					...entry,
					toolCallDelta: { contentIndex: update.contentIndex, json: update.delta },
				};
				break;
			case "text_start":
				if ("block" in update && update.block) {
					entry = {
						...entry,
						message: this.#replaceBlock(current.message, update.contentIndex, update.block),
						textBlockStartContentIndex: update.block.type === "text" ? update.contentIndex : undefined,
					};
				}
				break;
			case "thinking_start":
			case "toolcall_start":
				if ("block" in update && update.block)
					entry = { ...entry, message: this.#replaceBlock(current.message, update.contentIndex, update.block) };
				break;
			case "image_end":
				entry = { ...entry, message: this.#replaceBlock(current.message, update.contentIndex, update.content) };
				break;
			case "toolcall_end":
				entry = {
					...entry,
					message: this.#replaceBlock(current.message, update.contentIndex, update.toolCall),
					toolCallFinalContentIndex: update.contentIndex,
				};
				break;
			case "thinking_delta":
				if (current.message.content[update.contentIndex]?.type === "text")
					entry = { ...entry, textDelta: update.delta, deltaContentIndex: update.contentIndex };
				else return;
				break;
			case "thinking_end":
				if (current.message.content[update.contentIndex]?.type === "text")
					entry = {
						...entry,
						textBlockFinal: { contentIndex: update.contentIndex, text: update.content },
					};
				else return;
				break;
			case "done":
				entry = { ...entry, message: visibleMessage(update.message) };
				break;
			case "error":
				entry = { ...entry, message: visibleMessage(update.error) };
				break;
		}
		this.#registerToolRows(id, entry.message);
		this.transcript.update(this.descriptor.id, entry);
	}

	#replaceBlock(
		message: AgentMessage,
		contentIndex: number,
		block: AssistantMessage["content"][number] | undefined,
	): AgentMessage {
		if (message.role !== "assistant" || !block) return message;
		const content = [...message.content];
		if (contentIndex < 0 || contentIndex > content.length) return message;
		content[contentIndex] = block;
		return visibleMessage({ ...message, content });
	}

	#rememberMessageId(messageId: string, message: AgentMessage): string {
		const id = messageIdentity(message, `${this.#connectionId}:${messageId}`);
		this.#messageIds.set(messageId, id);
		return id;
	}

	#pruneCompletedToolRows(messages: readonly AgentMessage[]): void {
		for (const message of messages) {
			if (
				message.role === "toolResult" &&
				asyncJobState(message) !== "running" &&
				asyncJobType(message) !== "task"
			) {
				this.#toolRows.delete(message.toolCallId);
			}
		}
	}

	#registerToolRows(messageId: string, message: AgentMessage | RemoteBlock): void {
		if (!("role" in message) || message.role !== "assistant") return;
		for (const block of message.content) {
			if (block.type === "toolCall") this.#toolRows.set(block.id, messageId);
		}
	}

	#updateToolActivity(
		frame: Extract<
			RpcProjectedSessionEventFrame,
			{ type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end" }
		>,
	): void {
		const asyncState =
			frame.type === "tool_execution_end"
				? asyncJobState(frame.result)
				: frame.type === "tool_execution_update"
					? asyncJobState(frame.partialResult)
					: undefined;
		const isTerminalAsyncUpdate =
			frame.type === "tool_execution_update" &&
			asyncState !== undefined &&
			asyncState !== "running" &&
			asyncJobType(frame.partialResult) !== "task";
		const messageId = this.#toolRows.get(frame.toolCallId);
		const current = messageId ? this.transcript.getMessage(this.descriptor.id, messageId) : undefined;
		const matchingCall = isAssistantEntry(current)
			? current.message.content.find(block => block.type === "toolCall" && block.id === frame.toolCallId)
			: undefined;
		const callArgs = matchingCall?.type === "toolCall" ? matchingCall.arguments : undefined;
		const callIntent = matchingCall?.type === "toolCall" ? matchingCall.intent : undefined;
		// Execution can start before its transcript row arrives. Ignore output chunks here.
		if (frame.type !== "tool_execution_update") {
			const tools = this.#snapshot?.activeTools ?? [];
			const others = tools.filter(tool => tool.id !== frame.toolCallId);
			if (frame.type === "tool_execution_start") {
				this.#replaceSnapshot({
					activeTools: [
						{ id: frame.toolCallId, name: frame.toolName, intent: frame.intent ?? callIntent },
						...others,
					],
				});
			} else if (others.length !== tools.length) this.#replaceSnapshot({ activeTools: others });
		}
		if (!isAssistantEntry(current)) {
			if (
				(frame.type === "tool_execution_end" &&
					asyncState !== "running" &&
					asyncJobType(frame.result) !== "task") ||
				isTerminalAsyncUpdate
			)
				this.#toolRows.delete(frame.toolCallId);
			return;
		}
		const previous = current.toolActivities?.[frame.toolCallId];
		let activity: ToolActivity;
		if (frame.type === "tool_execution_start") {
			activity = {
				toolCallId: frame.toolCallId,
				toolName: frame.toolName,
				args: frame.args,
				intent: frame.intent ?? callIntent,
				state: "running",
			};
		} else if (frame.type === "tool_execution_update") {
			activity = {
				toolCallId: frame.toolCallId,
				toolName: frame.toolName,
				args: previous?.args ?? frame.args,
				intent: previous?.intent ?? callIntent,
				partialResult: frame.partialResult,
				state:
					asyncState === "completed"
						? "complete"
						: asyncState !== undefined && asyncState !== "running"
							? "error"
							: "running",
			};
		} else {
			activity = {
				toolCallId: frame.toolCallId,
				toolName: frame.toolName,
				args: previous?.args ?? callArgs,
				intent: previous?.intent ?? callIntent,
				partialResult: frame.result,
				state: asyncState === "running" ? "running" : frame.isError === true ? "error" : "complete",
			};
		}
		this.transcript.update(this.descriptor.id, {
			...current,
			textDelta: undefined,
			toolCallDelta: undefined,
			toolCallFinalContentIndex: undefined,
			toolActivities: { ...current.toolActivities, [frame.toolCallId]: activity },
		});
		if (
			(frame.type === "tool_execution_end" && asyncState !== "running" && asyncJobType(frame.result) !== "task") ||
			isTerminalAsyncUpdate
		)
			this.#toolRows.delete(frame.toolCallId);
	}

	#handleUIRequest(request: RpcExtensionUIRequest): void {
		if (request.method === "cancel") {
			if (this.#asks.delete(request.targetId)) this.#updateAsks();
		} else {
			this.#emit({ type: "extension.request", request });
			if (isWaitingForResponse(request)) {
				this.#asks.set(request.id, request);
				this.#updateAsks();
			}
		}
	}

	async #answerAsk(askId: string, answers: Record<string, string | string[]>): Promise<void> {
		const request = this.#asks.get(askId);
		if (!request || request.method !== "ask") throw new Error("Ask request is no longer active");
		const response: RpcExtensionUIResponse = {
			type: "extension_ui_response",
			id: request.id,
			answers: request.questions.map(question => {
				const value = answers[question.id];
				return {
					id: question.id,
					selectedOptions: value === undefined ? [] : Array.isArray(value) ? value : [value],
				};
			}),
		};
		await this.#respondUI(response);
	}

	async #respondUI(response: RpcExtensionUIResponse): Promise<void> {
		await this.#sendUIResponse(response);
		this.#asks.delete(response.id);
		this.#updateAsks();
	}

	#updateAsks(): void {
		this.#asksSnapshot = [...this.#asks.values()];
		this.#emit({ type: "asks", asks: this.#asksSnapshot });
		if (this.#snapshot) this.#replaceSnapshot({ asks: this.#asksSnapshot });
	}

	async #sendUIResponse(frame: RpcExtensionUIResponse): Promise<void> {
		if (!this.#connectionId) throw new Error("Session is not connected");
		await this.bridge.local.send(this.#connectionId, frame);
	}

	async #prompt(message: string, behavior?: "steer" | "followUp", images?: ImageContent[]): Promise<string> {
		const response = await this.#request({
			type: "prompt",
			message,
			...(behavior ? { streamingBehavior: behavior } : {}),
			...(images?.length ? { images } : {}),
		});
		if (response.success === false) throw new RpcSessionCommandError(response.error, response.command, response.code);
		return response.id ?? "";
	}

	async #runGlobalFast(args?: string): Promise<string> {
		const enabled = parseGlobalFastArgument(args);
		const command: RpcCommandBody =
			enabled === undefined ? { type: "set_global_fast_mode" } : { type: "set_global_fast_mode", enabled };
		const result = await this.#data<RpcGlobalFastModeState>(command);
		return result.enabled ? "全局快速模式已启用。" : "全局快速模式已关闭。";
	}

	async #runSlashCommand(name: string, args?: string): Promise<string> {
		const normalized = name.toLowerCase();
		const available = this.#snapshot?.commands.some(
			command =>
				command.name.toLowerCase() === normalized ||
				command.aliases?.some(alias => alias.toLowerCase() === normalized),
		);
		if (!available) throw new Error(`当前会话没有可运行的斜杠命令：/${name}`);
		if (this.#pendingSlashCommands.size > 0) throw new Error("请等待当前斜杠命令完成。");

		const id = this.#nextRequestId();
		const result = Promise.withResolvers<string>();
		const settled = result.promise.then(
			output => ({ output }),
			error => ({ error: error instanceof Error ? error : new Error(String(error)) }),
		);
		const pending: PendingSlashCommand = {
			name,
			output: [],
			resolve: result.resolve,
			reject: result.reject,
			timer: setTimeout(() => {
				this.#finishSlashCommand(id);
				result.reject(new Error(`等待 /${name} 的 RPC 结果超时。`));
			}, 120_000),
		};
		this.#pendingSlashCommands.set(id, pending);
		this.#activeSlashCommandId = id;

		const message = `/${name}${args?.trim() ? ` ${args.trim()}` : ""}`;
		try {
			const response = await this.#request({ type: "prompt", message }, id);
			if (response.success === false)
				throw new RpcSessionCommandError(response.error, response.command, response.code);
			if (response.command === "prompt" && "data" in response && response.data?.agentInvoked === false) {
				this.#finishSlashCommand(id);
				return pending.output.join("\n").trim();
			}
			const outcome = await settled;
			if ("error" in outcome) throw outcome.error;
			return outcome.output;
		} catch (error) {
			this.#finishSlashCommand(id);
			throw error;
		}
	}

	#settleSlashCommand(frame: Extract<RpcDesktopFrame, { type: "prompt_result" }>): boolean {
		if (!frame.id) return false;
		const pending = this.#pendingSlashCommands.get(frame.id);
		if (!pending) return false;
		this.#finishSlashCommand(frame.id);
		if (frame.status === "error") {
			pending.reject(new Error(frame.error?.message ?? `/${pending.name} 执行失败。`));
		} else if (frame.status === "aborted") {
			pending.reject(new Error(`/${pending.name} 已中止。`));
		} else {
			pending.resolve(pending.output.join("\n").trim());
		}
		return true;
	}

	#finishSlashCommand(id: string): void {
		const pending = this.#pendingSlashCommands.get(id);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.#pendingSlashCommands.delete(id);
		if (this.#activeSlashCommandId === id) this.#activeSlashCommandId = undefined;
	}

	#failPendingSlashCommands(error: Error): void {
		for (const [id, pending] of this.#pendingSlashCommands) {
			this.#finishSlashCommand(id);
			pending.reject(error);
		}
	}

	async #clearContext(): Promise<number> {
		const result = await this.#data<{ droppedCount: number }>({ type: "clear_context" });
		const messages = await this.#loadMessageHistory();
		this.transcript.replace(
			this.descriptor.id,
			messages.map((message, index) => ({
				id: messageIdentity(message, `${this.#connectionId}:${index}`),
				source: "local" as const,
				message: visibleMessage(message),
				status: "history" as const,
			})),
		);
		await this.#refreshState();
		return result.droppedCount;
	}

	async #setFastMode(enabled: boolean): Promise<boolean> {
		const result = await this.#data<{ enabled: boolean }>({ type: "set_fast_mode", enabled });
		await this.#refreshState();
		return result.enabled;
	}

	async #setSlowMode(enabled: boolean): Promise<boolean> {
		const result = await this.#data<{ enabled: boolean }>({ type: "set_slow_mode", enabled });
		await this.#refreshState();
		return result.enabled;
	}

	#nextRequestId(): string {
		return `renderer-${++this.#requestSequence}`;
	}

	async #data<T>(command: RpcCommandBody): Promise<T> {
		return responseData<T>(await this.#request(command));
	}

	async #sendCommand(command: RpcCommandBody): Promise<void> {
		const response = await this.#request(command);
		if (response.success === false) {
			throw new RpcSessionCommandError(response.error, response.command, response.code);
		}
	}

	#request(command: RpcCommandBody, requestId?: string): Promise<RpcResponse> {
		if (!this.#connectionId || this.#closed) return Promise.reject(new Error("Session is not connected"));
		if (
			this.#snapshot?.kind === "local" &&
			this.#snapshot.sessionSwitching &&
			!SESSION_RELOAD_READS.has(command.type)
		)
			return Promise.reject(new Error("Session is switching; request was not sent."));
		const id = requestId ?? this.#nextRequestId();
		const { promise, resolve, reject } = Promise.withResolvers<RpcResponse>();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`RPC ${command.type} request timed out`));
		}, 30_000);
		this.#pending.set(id, { resolve, reject, timer });
		const expectedSessionId =
			this.descriptor.connected &&
			!(this.#snapshot?.kind === "local" && this.#snapshot.sessionSwitching) &&
			SESSION_TARGETED_COMMANDS.has(command.type)
				? this.descriptor.sessionId
				: undefined;
		const frame = { ...command, ...(expectedSessionId ? { expectedSessionId } : {}), id } as RpcCommand;
		void this.bridge.local.send(this.#connectionId, frame).catch(error => {
			const pending = this.#pending.get(id);
			if (!pending) return;
			this.#pending.delete(id);
			clearTimeout(pending.timer);
			pending.reject(error instanceof Error ? error : new Error(String(error)));
		});
		return promise;
	}

	#replaceSnapshot(patch: Partial<LocalSessionSnapshot>): void {
		if (!this.#snapshot) return;
		this.#snapshot = { ...this.#snapshot, ...patch };
		this.#emit({ type: "snapshot", snapshot: this.#snapshot });
	}

	#patchState(patch: Partial<RpcSessionState>): void {
		if (!this.#snapshot) return;
		this.#replaceSnapshot({ state: { ...this.#snapshot.state, ...patch } });
	}

	#scheduleStateRefresh(): void {
		if (this.#refreshQueued || !this.#snapshot) return;
		this.#refreshQueued = true;
		queueMicrotask(() => {
			this.#refreshQueued = false;
			void this.#refreshState();
		});
	}

	async #refreshState(): Promise<void> {
		if (!this.#snapshot || this.#closed) return;
		try {
			const [state, desktopStatus, commands, models, thinkingLevels] = await Promise.all([
				this.#data<RpcSessionState>({ type: "get_state" }),
				this.#data<RpcDesktopStatusSnapshot>({ type: "get_desktop_status" }),
				this.#data<{ commands: LocalSessionSnapshot["commands"] }>({ type: "get_available_commands" }).then(
					data => data.commands,
				),
				this.#data<{ models: Model[] }>({ type: "get_available_models" }).then(data => data.models),
				this.#data<{ levels: ThinkingLevel[] }>({ type: "get_available_thinking_levels" }).then(
					data => data.levels,
				),
			]);
			this.descriptor.modelFamily = state.model
				? classifyModel(state.model.provider, state.model.id, { lenient: true }).family
				: undefined;
			this.descriptor.title = state.sessionName || this.project.label;
			this.#replaceSnapshot({ state, desktopStatus, commands, models, thinkingLevels });
		} catch (error) {
			this.#emit({
				type: "connection",
				connected: false,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#updateAgent(frame: RpcSubagentLifecycleFrame | RpcSubagentProgressFrame): void {
		const snapshot = this.#snapshot;
		if (!snapshot) return;
		const id = frame.type === "subagent_progress" ? frame.payload.progress.id : frame.payload.id;
		const previous = snapshot.subagents.find(agent => agent.id === id);
		// The RPC registry removes terminal runs before get_subagents can observe them.
		// Consume its ordered frames instead of polling it and racing the next run.
		if (frame.type === "subagent_lifecycle" && frame.payload.status !== "started") {
			const progress = previous?.progress;
			const activity =
				progress?.currentToolIntent ?? progress?.lastIntent ?? progress?.stage ?? frame.payload.description;
			const recent = (snapshot.recentAgents ?? []).filter(agent => agent.id !== id);
			recent.unshift({ id, status: frame.payload.status, activity, ...agentModel(snapshot.models, progress) });
			this.#replaceSnapshot({
				subagents: snapshot.subagents.filter(agent => agent.id !== id),
				recentAgents: recent.slice(0, 3),
			});
			return;
		}
		const progress = frame.type === "subagent_progress" ? frame.payload.progress : undefined;
		const before = previous?.progress;
		if (
			before &&
			progress &&
			before.status === progress.status &&
			before.toolCount === progress.toolCount &&
			before.requests === progress.requests &&
			before.resolvedModel === progress.resolvedModel &&
			before.resolvedModelIdentity === progress.resolvedModelIdentity &&
			before.resolvedThinkingLevel === progress.resolvedThinkingLevel &&
			before.description === progress.description &&
			agentStep(before) === agentStep(progress) &&
			// Parallel calls can finish while a different tool remains in the headline.
			before.recentTools.length === progress.recentTools.length &&
			before.recentTools.every((tool, index) => {
				const next = progress.recentTools[index]!;
				return (
					tool.endMs === next.endMs &&
					tool.tool === next.tool &&
					tool.isError === next.isError &&
					tool.intent === next.intent &&
					tool.args === next.args
				);
			})
		)
			return;
		const { index, agent, agentSource, sessionFile, parentToolCallId } = frame.payload;
		const current: RpcSubagentSnapshot = {
			id,
			index,
			agent,
			agentSource,
			sessionFile,
			parentToolCallId,
			progress,
			description:
				frame.type === "subagent_lifecycle"
					? frame.payload.description
					: (progress?.description ?? previous?.description),
			task: frame.type === "subagent_progress" ? frame.payload.task : undefined,
			assignment: frame.type === "subagent_progress" ? frame.payload.assignment : undefined,
			status: progress?.status ?? "running",
			lastUpdate: Date.now(),
		};
		const subagents = snapshot.subagents.filter(item => item.id !== id);
		subagents.push(current);
		subagents.sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
		this.#replaceSnapshot({ subagents, recentAgents: snapshot.recentAgents?.filter(item => item.id !== id) });
	}

	#emit(event: SessionEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}
