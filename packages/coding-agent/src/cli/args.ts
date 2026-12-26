/**
 * CLI argument parsing and validation
 */
import { $env, APP_NAME } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import type { MotionMode } from "../config/motion-presets";
import type { ServiceTierOpenAISettingValue } from "../config/service-tier";
import type { StructuredSubagentSchemaMode } from "../task/task-details";
import type { ApprovalMode } from "../tools/approval";
import { CLI_THINKING_LEVELS } from "../thinking/cli-levels";
import { parseCliThinkingLevel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import { BUILTIN_TOOL_NAMES, normalizeToolNames } from "../tools/builtin-names";
import {
	BOOLEAN_FLAGS,
	OPTIONAL_FLAGS,
	optionalFlagTakes,
	type ParseDeps,
	PROFILE_BOOTSTRAP_BOUNDARY_ARG,
	STRING_SETTERS,
	type TableFlagFields,
	VALUE_LIKE_STRING_FLAGS,
} from "./flag-tables";
import { CliUsageError } from "./usage-error";

export type Mode = "text" | "json" | "rpc" | "acp" | "rpc-ui";

export interface Args extends TableFlagFields {
	profile?: string;
	alias?: string;
	/** Objective for a fresh interactive goal session. */
	goal?: string;
	maxTime?: number;
	warnCost?: number;
	maxCost?: number;
	thinking?: ConfiguredThinkingLevel;
	serviceTier?: ServiceTierOpenAISettingValue;
	resume?: string | true;
	/** `--restore`: resume the session {@link resume} names, then go on with what its last process left unfinished. */
	restore?: boolean;
	mode?: Mode;
	models?: string[];
	tools?: string[];
	skills?: string[];
	/** `--only-mcp <names>`: ephemeral `mcp.allowedServers` override — load only these MCP servers. */
	onlyMcp?: string[];
	/** `--spinner-interval <ms>`: ephemeral `tui.spinnerInterval` override for every spinner (0 = static). */
	spinnerInterval?: number;
	/** `--max-fps <n>`: ephemeral `tui.maxFps` override — the ceiling on how often the TUI repaints. */
	maxFps?: number;
	/** `--motion <full|reduced|none>`: ephemeral `tui.motion` override — one switch over every animation. */
	motion?: MotionMode;
	approvalMode?: ApprovalMode;
	/** `--output-schema-mode`; with `--output-schema` the session defaults to `strict`. */
	outputSchemaMode?: StructuredSubagentSchemaMode;
	messages: string[];
	fileArgs: string[];
	/** Flag-shaped tokens matching no built-in flag; these fail the launch instead of becoming a prompt. */
	unrecognizedFlags: string[];
	/** Usage errors for built-in enum flags, reported together after parsing. */
	invalidFlagValues: string[];
}

/** Plural suffix for `count` items. */
const plural = (count: number): string => (count === 1 ? "" : "s");

/**
 * Reject a `--goal` launch whose mode or session shape cannot host a fresh interactive goal. Judged
 * on the startup parse, before resume/fork/import resolution leaves side effects behind.
 */
export function validateGoalLaunch(args: Args, interactive: boolean): void {
	if (args.goal === undefined) return;
	if (!interactive) {
		throw new CliUsageError("--goal requires an interactive terminal (not --print or --mode).");
	}
	if (args.continue || args.resume || args.fork || args.fromClaude || args.fromCodex || args.fromAgy) {
		throw new CliUsageError("--goal requires a fresh session (no resume, continue, fork, or import).");
	}
}

/**
 * Reject a `--restore` launch that cannot go on with an interrupted session: it needs the
 * interactive TUI and exactly the session it names. Judged on the startup parse.
 */
export function validateRestoreLaunch(args: Args, interactive: boolean): void {
	if (!args.restore) return;
	if (!interactive) {
		throw new CliUsageError("--restore requires an interactive terminal (not --print or --mode).");
	}
	if (
		args.continue ||
		args.fork ||
		args.fromClaude ||
		args.fromCodex ||
		args.fromAgy ||
		args.noSession ||
		args.goal !== undefined
	) {
		throw new CliUsageError(
			"--restore resumes one existing session (no continue, fork, import, goal, or --no-session).",
		);
	}
}

/** Reject a `--restore` launch carrying a prompt once positionals are settled. */
export function validateRestorePrompt(args: Args): void {
	if (args.restore && (args.messages.length > 0 || args.fileArgs.length > 0)) {
		throw new CliUsageError("--restore takes no prompt: the session goes on with its interrupted turn.");
	}
}

/** Reject startup inputs conflicting with an interactive goal session. */
export function validateGoalStartup(
	args: Args,
	goalEnabled: boolean,
	pipedInput?: string,
	planStartsOnStartup = false,
): void {
	if (args.goal === undefined) return;
	if (args.messages.length > 0 || args.fileArgs.length > 0 || pipedInput !== undefined) {
		throw new CliUsageError("--goal cannot be combined with a positional message, @file, or stdin prompt.");
	}
	if (args.planYolo || args.noTools) {
		throw new CliUsageError("--goal cannot be combined with --plan-yolo or --no-tools.");
	}
	if (planStartsOnStartup) {
		throw new CliUsageError("--goal cannot be combined with plan.defaultOnStartup; disable startup plan mode first.");
	}
	if (!goalEnabled) {
		throw new CliUsageError("--goal requires goal.enabled to be enabled.");
	}
}

const PARSE_DEPS: ParseDeps = {
	parseThinking: parseCliThinkingLevel,
	normalizeToolNames,
	thinkingEfforts: CLI_THINKING_LEVELS,
};

/** String flags rejecting a missing or flag-looking value, with their error. */
const REQUIRED_VALUE_ERRORS: Readonly<Record<string, string>> = {
	"--goal": "--goal requires an objective.",
	"--preset": "--preset requires a preset name.",
	"--output-schema": "--output-schema requires a JSON Schema or a file path.",
	"--output-schema-mode": "--output-schema-mode requires a value (strict or permissive).",
};

export function parseArgs(inputArgs: string[]): Args {
	// `--option=value` splices into the array and callers reparse the same argv: work on a copy.
	const args = [...inputArgs];
	const result: Args = {
		messages: [],
		fileArgs: [],
		unrecognizedFlags: [],
		invalidFlagValues: [],
		sessionDir: $env.PI_CODING_AGENT_SESSION_DIR || undefined,
	};

	// `--` ends option parsing (POSIX end-of-options); everything after it is a literal message.
	let sawSeparator = false;
	for (let i = 0; i < args.length; i++) {
		let arg = args[i];
		if (sawSeparator) {
			result.messages.push(arg);
			continue;
		}
		if (arg === PROFILE_BOOTSTRAP_BOUNDARY_ARG) continue;
		const flagIndex = i;

		// `--flag=value`: splice the value in as the next token; a non-consuming flag leaves it for
		// the post-branch guard to drop, so it never becomes a message.
		let inlineValue = false;
		if (arg.startsWith("--") && arg.includes("=")) {
			const eqIdx = arg.indexOf("=");
			args.splice(i + 1, 0, arg.slice(eqIdx + 1));
			arg = arg.slice(0, eqIdx);
			inlineValue = true;
		}
		const next = i + 1 < args.length ? args[i + 1] : undefined;
		const hasValue = next !== undefined && next !== PROFILE_BOOTSTRAP_BOUNDARY_ARG;
		const valueLike = hasValue && (inlineValue || !next.startsWith("-"));

		if (Object.hasOwn(STRING_SETTERS, arg)) {
			const required = Object.hasOwn(REQUIRED_VALUE_ERRORS, arg);
			// Built-ins normally consume even a flag-looking value; `--plan` only takes a value-like successor.
			if (required || VALUE_LIKE_STRING_FLAGS.has(arg) ? valueLike : hasValue) {
				STRING_SETTERS[arg](result, args[++i], arg, PARSE_DEPS);
			} else if (required) {
				result.invalidFlagValues.push(REQUIRED_VALUE_ERRORS[arg]);
				// The flag-looking token is still its (rejected) value: `--preset --profile work` must
				// not activate a profile.
				if (hasValue) i++;
			}
		} else if (Object.hasOwn(OPTIONAL_FLAGS, arg)) {
			const config = OPTIONAL_FLAGS[arg];
			config.set(result, optionalFlagTakes(config, next) ? args[++i] : undefined);
		} else if (Object.hasOwn(BOOLEAN_FLAGS, arg)) {
			result[BOOLEAN_FLAGS[arg]] = true;
		} else if ((arg === "--profile" || arg === "--alias") && next !== undefined) {
			// Normally stripped by `extractProfileFlags`; kept for direct parseArgs callers.
			result[arg === "--profile" ? "profile" : "alias"] = args[++i];
		} else if (arg.startsWith("@")) {
			const filePath = arg.slice(1);
			const quote = filePath[0];
			const quoted = filePath.length > 1 && (quote === '"' || quote === "'") && filePath.endsWith(quote);
			result.fileArgs.push(quoted ? filePath.slice(1, -1) : filePath);
		} else if (!arg.startsWith("-") || arg === "-") {
			// Plain positional or lone `-` (stdin marker).
			result.messages.push(arg);
		} else if (arg === "--") {
			sawSeparator = true;
		} else {
			// Unrecognized flags are rejected instead of leaking into the prompt.
			result.unrecognizedFlags.push(arg);
		}
		// Drop an unconsumed inline value so it does not become a positional message.
		if (inlineValue && i === flagIndex) args.splice(flagIndex + 1, 1);
	}

	if (result.systemPrompt !== undefined && result.systemPromptTemplate !== undefined) {
		throw new CliUsageError("--system-prompt and --system-prompt-template cannot be combined");
	}
	return result;
}

/**
 * Reject requested tool names absent from the fully discovered (already `--tools`-narrowed) session
 * registry. A missing built-in is reported as unavailable in this session, never as unknown.
 */
export function validateToolNames(requested: readonly string[] | undefined, known: readonly string[]): void {
	if (!requested) return;
	const knownNames = new Set(known);
	const missing = requested.filter(name => !knownNames.has(name));
	if (missing.length === 0) return;
	const builtinNames = new Set<string>(BUILTIN_TOOL_NAMES);
	const unavailable = missing.filter(name => builtinNames.has(name));
	const unknown = missing.filter(name => !builtinNames.has(name));
	const lines: string[] = [];
	if (unknown.length > 0) {
		lines.push(`Unknown tool${plural(unknown.length)} in --tools: ${unknown.join(", ")}.`);
		const otherRegistered = known.filter(name => !builtinNames.has(name));
		lines.push(
			`Built-in tools: ${BUILTIN_TOOL_NAMES.join(", ")}.` +
				(otherRegistered.length > 0 ? ` Other registered tools: ${otherRegistered.join(", ")}.` : ""),
		);
	}
	if (unavailable.length > 0) {
		lines.push(`Built-in tool${plural(unavailable.length)} unavailable in this session: ${unavailable.join(", ")}.`);
	}
	throw new CliUsageError(lines.join("\n"));
}

type Write = (text: string) => void;
const writeStderr: Write = text => {
	process.stderr.write(text);
};

function writeUsageError(write: Write, message: string): void {
	write(`${chalk.red(`Error: ${message}`)}\n`);
	write(`Run \`${APP_NAME} --help\` for available flags.\n`);
}

/** Write an error listing the unrecognized flags; `true` when there were any (caller exits non-zero). */
export function reportUnrecognizedFlags(args: Pick<Args, "unrecognizedFlags">, write: Write = writeStderr): boolean {
	const flags = args.unrecognizedFlags;
	if (flags.length === 0) return false;
	writeUsageError(write, `unknown flag${plural(flags.length)}: ${flags.join(", ")}`);
	return true;
}

/** Write one error per rejected built-in flag value; `true` when there were any. */
export function reportInvalidFlagValues(args: Pick<Args, "invalidFlagValues">, write: Write = writeStderr): boolean {
	for (const message of args.invalidFlagValues) write(`${chalk.red(`Error: ${message}`)}\n`);
	return args.invalidFlagValues.length > 0;
}

/** Emit a clean CLI usage error without an internal stack trace. */
export function reportCliUsageError(error: unknown, write: Write = writeStderr): boolean {
	if (!(error instanceof CliUsageError)) return false;
	writeUsageError(write, error.message);
	return true;
}
