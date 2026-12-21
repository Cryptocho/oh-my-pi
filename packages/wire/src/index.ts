/** Shared JSON shapes and constants used across omp packages. */

import type { RichTextPart } from "./rich-text";
import type { TspTapeCommand } from "./tsp";

// ═══════════════════════════════════════════════════════════════════════════
// Content blocks
// ═══════════════════════════════════════════════════════════════════════════

export interface TextContent {
	type: "text";
	text: string;
}

export interface ImageContent {
	type: "image";
	/** Base64-encoded image data. */
	data: string;
	/** e.g. "image/png". */
	mimeType: string;
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
}

export interface RedactedThinkingContent {
	type: "redactedThinking";
	data: string;
}

export interface ToolCallContent {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	intent?: string;
}

export type AssistantContent = TextContent | ThinkingContent | RedactedThinkingContent | ToolCallContent;

export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

export interface WireUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { total: number };
}

// ═══════════════════════════════════════════════════════════════════════════
// Messages
// ═══════════════════════════════════════════════════════════════════════════

export interface UserMessage {
	role: "user";
	content: string | (TextContent | ImageContent)[];
	/** Structured prompt parts for display and replay. */
	richText?: readonly RichTextPart[];
	/** True if the message was injected by the system (e.g. auto-continue). */
	synthetic?: boolean;
	/** Unix timestamp in milliseconds. */
	timestamp: number;
}

export interface DeveloperMessage {
	role: "developer";
	content: string | (TextContent | ImageContent)[];
	timestamp: number;
}

export interface AssistantMessage {
	role: "assistant";
	content: AssistantContent[];
	model: string;
	usage: WireUsage;
	stopReason: StopReason;
	errorMessage?: string;
	timestamp: number;
}

export interface ToolResultMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextContent | ImageContent)[];
	details?: unknown;
	isError: boolean;
	timestamp: number;
}

export type WireMessage = UserMessage | DeveloperMessage | AssistantMessage | ToolResultMessage;

// ═══════════════════════════════════════════════════════════════════════════
// Session entries (rendered subset; cast `as SessionEntry` at the JSON
// boundary and skip unknown `type`s in a tolerant `default:`)
// ═══════════════════════════════════════════════════════════════════════════

export interface SessionHeader {
	type: "session";
	id: string;
	title?: string;
	timestamp: string;
	cwd: string;
}

export interface EntryBase {
	id: string;
	parentId: string | null;
	timestamp: string;
}

export interface MessageEntry extends EntryBase {
	type: "message";
	message: WireMessage;
}

export interface CustomMessageEntry extends EntryBase {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	details?: unknown;
	display: boolean;
}

/** Bookkeeping in raw subagent transcripts. */
export interface CustomEntry extends EntryBase {
	type: "custom";
	customType: string;
	data?: unknown;
}

export interface CompactionEntry extends EntryBase {
	type: "compaction";
	summary: string;
	shortSummary?: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	tokensAfter?: number;
	method?: string;
	warning?: string;
}

export interface BranchSummaryEntry extends EntryBase {
	type: "branch_summary";
	fromId: string;
	summary: string;
}

export interface ModelChangeEntry extends EntryBase {
	type: "model_change";
	/** Model in "provider/modelId" format. */
	model: string;
	role?: string;
}

export interface ThinkingLevelChangeEntry extends EntryBase {
	type: "thinking_level_change";
	thinkingLevel?: string | null;
}

export type SessionEntry =
	| MessageEntry
	| CustomMessageEntry
	| CustomEntry
	| CompactionEntry
	| BranchSummaryEntry
	| ModelChangeEntry
	| ThinkingLevelChangeEntry;

/** Shared progress snapshot for running agents and subagents. */
export interface AgentProgress {
	index: number;
	id: string;
	agent: string;
	status: "pending" | "running" | "completed" | "failed" | "aborted";
	task: string;
	description?: string;
	lastIntent?: string;
	currentTool?: string;
	currentToolArgs?: string;
	/** Argument key selected for the display preview, when known. */
	currentToolArgsKey?: string;
	/** Intent the model attached to the current call; undefined when that call carried none. */
	currentToolIntent?: string;
	currentToolStartMs?: number;
	/** Slowest finished and oldest running bash invocations, for the Work Tape's highlight. */
	currentToolCommands?: TspTapeCommand[];
	recentTools: {
		tool: string;
		args: string;
		argsKey?: string;
		intent?: string;
		isError?: boolean;
		/** Lines an edit call added and removed, by its diff; absent for other calls and failed ones. */
		added?: number;
		removed?: number;
		/** Long-running bash invocation selected from the finished call's trace. */
		commands?: TspTapeCommand[];
		endMs: number;
	}[];
	recentOutput: string[];
	toolCount: number;
	/** Count of assistant requests (assistant message_end events) across the run. Drives the soft request budget guard. */
	requests: number;
	/** Cumulative input + output + cacheWrite tokens across all turns. Excludes cacheRead (re-reads cached context every turn, making cumulative sum misleading). */
	tokens: number;
	/**
	 * Current per-turn occupied context: the latest assistant message's
	 * provider-reported `usage.contextTokens` when present, else its billable
	 * `totalTokens` minus orchestration tokens (the same accounting session
	 * compaction uses). This is the number to compare against `contextWindow` —
	 * what compaction decides on, what the user typically reads as "how full
	 * is the context". Distinct from `tokens`, which is a lifetime
	 * billing-volume counter.
	 */
	contextTokens?: number;
	/** Model's context window in tokens, when known. Lets the UI render `<curr>/<window>` gauges. */
	contextWindow?: number;
	/** Cumulative billing cost in USD, accumulated incrementally from message_end events. */
	cost: number;
	durationMs: number;
	/** Resolved model display string in the form `<provider>/<id>`, optionally suffixed with `:<thinkingLevel>` when the level was set explicitly. Undefined when the model could not be resolved. */
	resolvedModel?: string;
}

// ═══════════════════════════════════════════════════════════════════════════
// Panel UI requests
// ═══════════════════════════════════════════════════════════════════════════

export type UiSelectItem = string | { label: string; description?: string };

export type UiResponseValue = string | undefined;

export type UiRequestDraft =
	| {
			kind: "select";
			title: string;
			options: UiSelectItem[];
			initialIndex?: number;
			selectionMarker?: "radio" | "checkbox";
			checkedIndices?: number[];
			markableCount?: number;
			helpText?: string;
			/** The select asks for a permission (a tool approval, a settings change), not an answer. */
			approval?: boolean;
	  }
	| {
			kind: "editor";
			title: string;
			prefill?: string;
	  };

export type UiRequest = UiRequestDraft & { reqId: number };

/** Parameter key used for intent tracing (e.g. prompt explanation/reasoning) */
export const INTENT_FIELD = "i";

/** Activity label before the first colon-space in a tool intent; preserves bare labels and embedded URL or file:line references. */
export function toolIntentLabel(intent: string): string {
	const separator = intent.search(/:(?=\s|$)/);
	return separator > 0 ? intent.slice(0, separator).trim() || intent : intent;
}

/** Default base for shared-session viewer links and uploads. */
export const DEFAULT_SHARE_URL = "https://my.omp.sh/s";

export * from "./rich-text";
export * from "./shell-trace";
export * from "./shell-viz";
export * from "./spotlight";
export * from "./stream";
export * from "./tsp";
