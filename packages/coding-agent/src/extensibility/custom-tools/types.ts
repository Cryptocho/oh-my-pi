/**
 * Custom tool types.
 *
 * Shared by built-in custom tools and adapters such as the MCP bridge.
 */

import type {
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApproval,
	ToolApprovalDecision,
	ToolLoadMode,
	ToolTier,
} from "@oh-my-pi/pi-agent-core";
import type { CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { FetchImpl, Model, Static, TSchema } from "@oh-my-pi/pi-ai";
import type { RenderResultOptions } from "../../tools/details/renderer";
import type { Rule } from "../../capability/rule";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import type { LocalProtocolOptions } from "../../internal-urls/local-protocol";
import type { ExtensionRender, ExtensionTheme } from "../extensions/render-types";
import type { ReadonlySessionManager } from "../../session/session-manager";
import type { TodoItem } from "../../tools/details/todo";
import type { RetryErrorUpdate } from "../shared-events";

/** Re-export for custom tools to use in execute signature */
export type { AgentToolResult, AgentToolUpdateCallback, ToolApproval, ToolApprovalDecision, ToolTier };
/** Display state handed to `renderCall`/`renderResult`. */
export type { RenderResultOptions };

/**
 * Context passed to tool execute and onSession callbacks.
 * Provides access to session state and model information.
 */
export interface CustomToolContext {
	/** Session manager (read-only) */
	sessionManager: ReadonlySessionManager;
	/** Model registry - use for API key resolution and model retrieval */
	modelRegistry: ModelRegistry;
	/** Current model (may be undefined if no model is selected yet) */
	model: Model | undefined;
	/** Whether the agent is idle (not streaming) */
	isIdle(): boolean;
	/** Whether there are queued messages waiting to be processed */
	hasQueuedMessages(): boolean;
	/** Abort the current agent operation (fire-and-forget, does not wait) */
	abort(): void;
	/** Settings instance for the current session. Prefer over the global singleton. */
	settings?: Settings;
	/** Fetch implementation for outbound HTTP; defaults to global fetch when omitted. */
	fetch?: FetchImpl;
	/** Calling session's `local://` root mapping for tools that bridge out of the OMP process. */
	localProtocolOptions?: LocalProtocolOptions;
	/** Whether to auto-approve all destructive tool operations (--auto-approve CLI flag) */
	autoApprove?: boolean;
	/** The calling tool call's UI, when it can reach the user (MCP elicitations ask through it). */
	ui?: AgentToolContext["ui"];
	/** Whether {@link ui} can reach the user for this call. */
	hasUI?: boolean;
	/** The calling tool call, for its steering signal. */
	toolCall?: AgentToolContext["toolCall"];
}

/** Session event passed to onSession callback */
export type CustomToolSessionEvent =
	| {
			/** Reason for the session event */
			reason: "start" | "switch" | "branch" | "tree" | "shutdown";
			/** Previous session file path, or undefined for "start" and "shutdown" */
			previousSessionFile: string | undefined;
	  }
	| {
			reason: "auto_compaction_start";
			trigger: "threshold" | "overflow" | "idle" | "incomplete";
			action: "context-full" | "remote" | "handoff" | "shake" | "spotlight" | "smolscan" | "snapcompact";
	  }
	| {
			reason: "auto_compaction_end";
			action: "context-full" | "remote" | "handoff" | "shake" | "spotlight" | "smolscan" | "snapcompact";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| {
			reason: "auto_retry_start";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
			errorId?: number;
	  }
	| {
			reason: "auto_retry_end";
			success: boolean;
			attempt: number;
			finalError?: string;
			retryErrors?: RetryErrorUpdate[];
	  }
	| {
			reason: "ttsr_triggered";
			rules: Rule[];
	  }
	| {
			reason: "todo_reminder";
			todos: TodoItem[];
			attempt: number;
			maxAttempts: number;
	  };

export type CustomToolResult<TDetails = any> = AgentToolResult<TDetails>;

/**
 * Tool definition bridged into `AgentTool`; used by built-in custom tools and MCP adapters.
 */
export interface CustomTool<TParams extends TSchema = TSchema, TDetails = any> {
	/** Tool name (used in LLM tool calls) */
	name: string;
	/** Human-readable label for UI */
	label: string;
	/** If true, tool is strictly typed and validated against the parameters schema before execution */
	strict?: boolean;
	/** Description for LLM */
	description: string;
	/** Parameter schema (arktype, TypeBox, or legacy formats). */
	parameters: TParams;
	/** If true, tool is excluded unless explicitly listed in --tools or agent's tools field */
	hidden?: boolean;
	/** How this tool is presented when enabled. See {@link ToolLoadMode}. Custom tools default to `"discoverable"`; set `"essential"` to stay top-level. */
	loadMode?: ToolLoadMode;
	/** If true, tool may stage deferred changes that require explicit resolve/discard. */
	deferrable?: boolean;
	/** Whether this tool can read `skill://` instruction content. Survives the custom-tool → definition bridge. */
	readsSkillUris?: boolean;
	/** MCP server name for discovery/search metadata when this tool fronts an MCP server. */
	mcpServerName?: string;
	/** Original MCP tool name for discovery/search metadata. */
	mcpToolName?: string;
	/** MCP read-only annotation, independent of the approval tier. */
	mcpReadOnlyHint?: boolean;
	/** Previous public name when a rename changed minting (e.g. digits kept in
	 *  MCP names). Approval resolution honors `deny`/`prompt` keyed on it. */
	legacyName?: string;

	/** Capability tier declaration used by approval gates. Omitted means "exec". */
	approval?: ToolApproval;

	/** Exact targets an approval mode may remember for this call (`always-ask-cached`), one key per
	 *  target, derived from the call's args. Omit it and approvals are never remembered per target. */
	approvalCacheTargets?: (args: unknown) => readonly string[] | undefined;

	/** Lines appended after the standard approval prompt header. */
	formatApprovalDetails?: (args: unknown) => string | string[] | undefined;
	/**
	 * Execute the tool.
	 * @param toolCallId - Unique ID for this tool call
	 * @param params - Parsed parameters matching the schema
	 * @param onUpdate - Callback for streaming partial results (for UI, not LLM)
	 * @param ctx - Context with session manager, model registry, and current model
	 * @param signal - Optional abort signal for cancellation
	 */
	execute(
		toolCallId: string,
		params: Static<TParams>,
		onUpdate: AgentToolUpdateCallback<TDetails, TParams> | undefined,
		ctx: CustomToolContext,
		signal?: AbortSignal,
	): Promise<AgentToolResult<TDetails, TParams>>;

	/** Called on session lifecycle events - use to reconstruct state or cleanup resources */
	onSession?: (event: CustomToolSessionEvent, ctx: CustomToolContext) => void | Promise<void>;
	/**
	 * Custom rendering for tool call display: pi-tui nodes (drawn in the terminal and in Tern) or a
	 * rows object `{ render(width): string[] }` (drawn in the terminal; Tern shows the generic card).
	 */
	renderCall?: (
		args: Static<TParams>,
		options: RenderResultOptions,
		theme: ExtensionTheme,
	) => ExtensionRender | undefined;

	/** Custom rendering for tool result display; same contract as {@link renderCall}. */
	renderResult?: (
		result: CustomToolResult<TDetails>,
		options: RenderResultOptions,
		theme: ExtensionTheme,
		args?: Static<TParams>,
	) => ExtensionRender | undefined;
}

/** Loaded custom tool with metadata and wrapped AgentTool */
export interface LoadedCustomTool<TParams extends TSchema = TSchema, TDetails = any> {
	/** Original path (as specified) */
	path: string;
	/** Resolved absolute path */
	resolvedPath: string;
	/** The original custom tool instance */
	tool: CustomTool<TParams, TDetails>;
	/** Source metadata (provider and level) */
	source?: { provider: string; providerName: string; level: "user" | "project" };
}
