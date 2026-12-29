/**
 * Memory backend abstraction.
 *
 * `resolveMemoryBackend(settings)` selects exactly one backend. Session-scoped
 * work started by `start()` is released by `stop()` when provided; `clear()`
 * only clears stored memory data.
 */

import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";

export type MemoryBackendId = "off" | "local";

export interface MemoryBackendStatus {
	backend: MemoryBackendId;
	active: boolean;
	writable: boolean;
	searchable: boolean;
	message?: string;
	error?: string;
}

export interface MemoryBackendSearchOptions {
	limit?: number;
	/** Best-effort abort signal. Backends may only observe it before/after an underlying recall call. */
	signal?: AbortSignal;
}

export interface MemoryBackendSearchItem {
	id?: string;
	content: string;
	source?: string;
	timestamp?: string;
	score?: number;
}

export interface MemoryBackendSearchResult {
	backend: MemoryBackendId;
	query: string;
	count: number;
	items: MemoryBackendSearchItem[];
	message?: string;
}

export interface MemoryBackendSaveInput {
	content: string;
	context?: string;
	scope?: "global" | "project";
}

export interface MemoryBackendSaveResult {
	backend: MemoryBackendId;
	stored: number;
	ids?: string[];
	queued?: boolean;
	message?: string;
}

export interface MemoryBackendOperationContext {
	agentDir: string;
	cwd: string;
	session?: AgentSession;
	/** Captured by a runtime operation before any asynchronous backend lookup; null is the default global document. */
	promptPresetMemory?: string | null;
}

export interface MemoryRuntimeContext {
	status(): Promise<MemoryBackendStatus>;
	search(query: string, options?: MemoryBackendSearchOptions): Promise<MemoryBackendSearchResult>;
	save(input: string | MemoryBackendSaveInput): Promise<MemoryBackendSaveResult>;
}

export interface MemoryBackendStartOptions {
	session: AgentSession;
	settings: Settings;
	modelRegistry: ModelRegistry;
	agentDir: string;
	taskDepth: number;
}

export interface MemoryBackend {
	readonly id: MemoryBackendId;

	/**
	 * Wire any background work or session subscriptions for this backend.
	 *
	 * Called once per agent session at startup. Implementations MUST be
	 * non-throwing: failures should be logged and swallowed so a misconfigured
	 * memory backend cannot break the agent loop.
	 */
	start(options: MemoryBackendStartOptions): void | Promise<void>;

	/** Stop session-scoped work before this backend is replaced or the session is disposed. */
	stop?(session: AgentSession): void | Promise<void>;

	/**
	 * Markdown injected as the system-prompt append section.
	 * Returned on every prompt rebuild via `proposeHeadRefresh()`.
	 * `cwd` is the session's project directory and selects project-scoped memory.
	 * `taskDepth` is the session's task recursion depth (0 or absent for a top-level
	 * session). The first rebuild runs before `start`, so a backend whose instructions
	 * differ for a subagent reads it here, not from its own session state.
	 * `sessionManager` is passed by the first rebuild, which runs before `session` exists, so a
	 * backend that records per-session state can resume it from the session file.
	 */
	buildDeveloperInstructions(
		agentDir: string,
		cwd: string,
		settings: Settings,
		session?: AgentSession,
		taskDepth?: number,
		sessionManager?: SessionManager,
		memoryName?: string,
	): Promise<string | undefined>;

	/** Clear local project memory by default, or the global documents when requested. */
	clear(agentDir: string, cwd: string, session?: AgentSession, scope?: "project" | "global"): Promise<void>;

	/** Structured state for UI, slash commands, and extensions. */
	status?(context: MemoryBackendOperationContext): Promise<MemoryBackendStatus>;

	/** Explicit user-facing semantic/lexical search. */
	search?(
		context: MemoryBackendOperationContext,
		query: string,
		options?: MemoryBackendSearchOptions,
	): Promise<MemoryBackendSearchResult>;

	/** Explicit user-facing save operation. */
	save?(context: MemoryBackendOperationContext, input: MemoryBackendSaveInput): Promise<MemoryBackendSaveResult>;
}
