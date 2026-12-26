/**
 * Custom command types.
 *
 * Internal executable slash-command types used by bundled commands and MCP
 * prompts. User-authored Markdown prompts use PromptTemplate instead.
 */
import type { type as ArkType } from "@oh-my-pi/omptype";
import type * as TypeBox from "@oh-my-pi/omptype/typebox";
import type * as zod from "@oh-my-pi/omptype/zod";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ExtensionUIContext } from "../extensions/types";
import type { ExecOptions, ExecResult } from "../../exec/exec";
import type { AutocompleteItem } from "../../autocomplete/autocomplete";
import type { ModelRegistry } from "../../config/model-registry";
import type { ReadonlySessionManager } from "../../session/session-manager";
import type { SessionControlContext } from "../session-handler-types";
import type * as PiCodingAgent from "../../index";

export type { ExecOptions, ExecResult };

/** Runtime context available to user-invoked bundled commands. */
export interface CustomCommandContext extends SessionControlContext {
	ui: ExtensionUIContext;
	hasUI: boolean;
	cwd: string;
	sessionManager: ReadonlySessionManager;
	modelRegistry: ModelRegistry;
	model: Model | undefined;
	isIdle(): boolean;
	abort(): void;
	hasQueuedMessages(): boolean;
	/** Aborts when the session is aborted while the command runs; pass it to work the command waits on. */
	signal?: AbortSignal;
}

/**
 * API passed to bundled command constructors.
 */
export interface CustomCommandAPI {
	/** Current working directory */
	cwd: string;
	/** Execute a shell command */
	exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
	/** TypeBox shim used by the bundled commands. */
	typebox: typeof TypeBox;
	/** omptype schema builder used by the bundled commands. */
	arktype: typeof ArkType & { type: typeof ArkType };
	/** Zod-compatible omptype builder used by the bundled commands. */
	zod: typeof zod;
	/** Internal coding-agent exports used by bundled commands. */
	pi: typeof PiCodingAgent;
}

/**
 * Executable command definition.
 *
 * Commands can either:
 * - Return a string to be sent to the LLM as a prompt
 * - Return void/undefined to do nothing (fire-and-forget)
 *
 */
export interface CustomCommand {
	/** Command name (can include namespace like "git:commit") */
	name: string;
	/** Description shown in command autocomplete */
	description: string;
	/**
	 * Optional argument completions shown in the slash-command autocomplete UI.
	 * @param cwd - Live session working directory (follows /move and /wt)
	 */
	getArgumentCompletions?(
		argumentPrefix: string,
		cwd: string,
	): Promise<AutocompleteItem[] | null> | AutocompleteItem[] | null;
	/**
	 * Execute the command.
	 * @param args - Parsed command arguments
	 * @param ctx - Command context with UI and session control
	 * @param rawArgs - Exact unparsed argument remainder after the command name, including whitespace, quotes, and newlines
	 * @returns String to send as prompt, or void for fire-and-forget
	 */
	execute(
		args: string[],
		ctx: CustomCommandContext,
		rawArgs?: string,
	): Promise<string | undefined> | string | undefined;
}

/** Source of an in-process command definition. */
export type CustomCommandSource = "bundled";

/** Loaded custom command with metadata */
export interface LoadedCustomCommand {
	/** Stable internal identifier for the command source */
	path: string;
	/** Stable internal identifier for the command source */
	resolvedPath: string;
	/** The command definition */
	command: CustomCommand;
	/** Where the command was registered */
	source: CustomCommandSource;
}
