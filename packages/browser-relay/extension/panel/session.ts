import type { AssistantMessage, ImageContent, SessionEntry, SessionHeader, UiRequest, UiResponseValue } from "@oh-my-pi/pi-wire";
import type {
	ConfiguredThinkingLevel,
	ModelPickerResult,
} from "../../../coding-agent/src/modes/rpc/wire/rpc-wire.generated";
import type { PanelEvent, PanelRequestMap, PanelRequestOp, PanelResult } from "../messages";

export type SessionPhase = "connecting" | "live" | "ended";

export interface ActiveTool {
	toolCallId: string;
	toolName: string;
	args: unknown;
	intent?: string;
	partialResult?: unknown;
	startedAt: number;
}

export interface Notice {
	id: number;
	level: "info" | "warning" | "error";
	message: string;
	at: number;
	compaction?: "running" | "ended";
}

export interface PanelSessionState {
	isStreaming: boolean;
	queuedMessageCount: number;
	sessionName?: string;
	cwd: string;
	model?: { id: string; name: string; provider: string; contextWindow: number | null };
	thinkingLevel?: string;
	contextUsage?: { tokens: number | null; contextWindow: number | null; percent: number | null };
	isAborting?: boolean;
	continueShortcuts?: string[];
}

export interface PanelSnapshot {
	phase: SessionPhase;
	endedReason: string | null;
	header: SessionHeader | null;
	entries: readonly SessionEntry[];
	state: PanelSessionState | null;
	stream: AssistantMessage | null;
	streamDone: boolean;
	activeTools: ReadonlyMap<string, ActiveTool>;
	working: boolean;
	uiRequest: UiRequest | null;
	notices: readonly Notice[];
	/** The session's thinking selector, when the panel can change it. */
	thinking?: PanelThinking;
}

/** The panel connection to the service worker. */
export interface PanelWorker {
	request<Op extends PanelRequestOp>(op: Op, fields: PanelRequestMap[Op][0]): Promise<PanelResult<Op>>;
	onEvent(listener: (event: PanelEvent) => void): () => void;
}

export interface PanelThinking {
	level: ConfiguredThinkingLevel;
	levels: readonly ConfiguredThinkingLevel[];
}

export interface PanelModel {
	provider: string;
	id: string;
	name: string;
}

export interface QueuedDraft {
	text: string;
	images: readonly ImageContent[];
}

export interface PanelSession {
	/** Stable for the session's life. */
	readonly id: string;
	/** Display name: session name, else cwd basename. */
	readonly title: string;
	subscribe(listener: () => void): () => void;
	getSnapshot(): PanelSnapshot;
	prompt(text: string, images: readonly ImageContent[], options?: { followUp?: boolean }): void;
	resume(): void;
	deliverQueue(): void;
	abort(): Promise<readonly QueuedDraft[]>;
	answer(reqId: number, value: UiResponseValue): void;
	listModels(): Promise<readonly PanelModel[]>;
	pickModels(query: string): Promise<ModelPickerResult>;
	setModel(model: PanelModel, options?: { thinkingLevel?: ConfiguredThinkingLevel; role?: string }): Promise<void>;
	setThinkingLevel(level: ConfiguredThinkingLevel): Promise<void>;
	compact(): Promise<void>;
	/** Stop observing this session without ending it. */
	detach(): void;
	/** End the session. */
	close(): void;
}
