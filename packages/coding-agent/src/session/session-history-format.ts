/**
 * Concise markdown transcript serializer for advisor and watched-session
 * views; `history://` reads render through `transcript-view.ts`, which shares
 * {@link formatHistoryEventLine} and {@link formatToolCallPrimaryArg}.
 *
 * Unlike `session-dump-format.ts` (verbose `/dump` export), this emits a
 * compressed transcript: full user/assistant/developer text, tool call +
 * result pairs collapsed to single lines, thinking elided, custom messages
 * as one-liners. No system prompt, no tool catalog, no config sections.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserContentBlock } from "@oh-my-pi/pi-ai";
import { countNewlines, escapeXmlText, isRecord } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import type {
	BashExecutionMessage,
	BranchSummaryMessage,
	CompactionSummaryMessage,
	CustomMessage,
	FileMentionMessage,
	HookMessage,
	PythonExecutionMessage,
} from "./messages";
import { LEGACY_PLAN_MODE_CONTEXT_MESSAGE_TYPE } from "./messages";
import { compactionLabel, compactionSummaryLabel, IDLE_COMPACTION_MARKER_MESSAGE_TYPE } from "./compaction/labels";
import { compactionMarkerLabel } from "./compaction/transcript-label";
import { portableCompactionSymbols } from "./compaction/portable-symbols";
import { truncateMiddle } from "../tools/streaming-output";

export interface HistoryFormatOptions {
	/** Human histories show portable action labels and display-only maintenance events; advisor input gets coordination detail. */
	audience?: "human" | "model" | "advisor";
	/** Optional H1 prepended to the transcript. */
	title?: string;
	/** Render assistant thinking blocks (default: elided). */
	includeThinking?: boolean;
	/** Render tool intent comment before tool call lines. */
	includeToolIntent?: boolean;
	/** Render watched-session roles as inline `**agent**:` / `**user**:` labels (collapsing consecutive same-role messages) instead of `## ` headings, so a primary transcript embedded inside an advisor turn stays visually distinct. */
	watchedRoles?: boolean;
	/**
	 * Expand the primary agent's injected constraint context — plan mode's rules
	 * (`plan-mode-context`) and its approved plan (`plan-mode-reference`) —
	 * verbatim instead of as a truncated one-liner,
	 * wrapped in a `<primary-context>` tag so a reviewer reads it as the primary's
	 * instructions, not its own. The advisor sets this: a truncated rule (plan
	 * mode's "NEVER create files … except the plan file") makes it raise false
	 * blockers. See {@link PRIMARY_CONTEXT_CUSTOM_TYPES}. Other custom messages
	 * still collapse to a one-liner.
	 */
	expandPrimaryContext?: boolean;
	/**
	 * Append the unified diff (from a tool result's `details.diff`) below
	 * edit/apply_patch tool lines, instead of just the path. The advisor sets
	 * this so it sees what changed without re-reading the file. Bounded by the
	 * same byte budget as expanded tool IO but its own, higher line cap
	 * ({@link EXPANDED_DIFF_MAX_LINES}): a huge diff is middle-truncated rather
	 * than admitted whole.
	 */
	expandEditDiffs?: boolean;
	/**
	 * Append bounded tool-result text and, for `ask`, the form it showed.
	 * Advisor transcripts enable this so reviewers see user decisions and the
	 * evidence returned by primary tools without admitting unbounded output.
	 */
	expandToolIO?: boolean;
	/**
	 * Render complete transformed tool arguments (with `i` shown separately),
	 * intent, and result text. This deliberately has no per-field preview cap;
	 * callers must apply their overall transcript/runtime budget.
	 */
	expandFullToolDetails?: boolean;
	/**
	 * Transform tool input/output — expanded bodies and one-line previews —
	 * before any byte, line or character truncation. The advisor passes its
	 * secret redaction here: a cut through a secret leaves a fragment that no
	 * later whole-transcript pass can recognize.
	 */
	transformExpandedToolIO?: ToolIOTransform;
	/**
	 * Chunked rendering support: a caller formatting one logical transcript in
	 * several calls (the advisor's chunked delta render) passes a result index
	 * built over the WHOLE delta plus one shared consumed-id set, so a toolCall
	 * finds its toolResult across chunk boundaries and the result is never
	 * re-rendered as an orphan in a later chunk.
	 */
	toolResultIndex?: ReadonlyMap<string, ToolResultMessage>;
	consumedToolCallIds?: Set<string>;
	/**
	 * Per-reviewer set of agent:// call ids whose message body was already
	 * delivered in an earlier Advisor batch.
	 */
	previouslyRenderedIrcToolCallIds?: ReadonlySet<string>;
	/** IRC records whose body duplication was precomputed once for a full chunked batch. */
	precomputedIrcBodyOmissions?: ReadonlySet<AgentMessage>;
	/**
	 * Chunked rendering state: a mutable holder for the watched-role label
	 * (`**user**:` / `**agent**:`) that ended the previous chunk. Lets a caller
	 * formatting one logical transcript across several calls (advisor
	 * multi-message split) keep consecutive same-role collapsing byte-identical
	 * to the single-block render: pass one object across all chunk calls.
	 */
	watchedRoleState?: { lastLabel: string | undefined };
}

type HistoryAudience = NonNullable<HistoryFormatOptions["audience"]>;

/** Max length of the primary-arg summary inside `→ tool(...)` lines. */
const PRIMARY_ARG_MAX = 120;
/** Per-tool budget for expanded advisor input/output. */
const EXPANDED_TOOL_IO_MAX_BYTES = 8 * 1024;
const EXPANDED_TOOL_IO_MAX_LINES = 80;
/** Diffs get more lines than generic tool IO (same byte cap) so mid-edit hunks reach the advisor. */
const EXPANDED_DIFF_MAX_LINES = 300;
const EXPANDED_ASK_FIELD_MAX_BYTES = 2 * 1024;
const EXPANDED_ASK_FIELD_MAX_LINES = 20;
/** Preview budget for a skill-prompt's user text: long enough to carry the
 *  actual request past a large skill body that precedes it (issue #19164). */
const SKILL_PROMPT_ARGS_MAX = 500;

/** Per-tool preference order for the most informative scalar argument. */
const PRIMARY_ARG_KEYS = [
	"path",
	"file_path",
	"filePath",
	"command",
	"cmd",
	"pattern",
	"url",
	"query",
	"prompt",
	"assignment",
	"note",
	"message",
	"op",
	"name",
	"id",
] as const;

/** Collapse whitespace runs and truncate to `max` chars with an ellipsis. */
function oneLine(text: string, max = PRIMARY_ARG_MAX): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Redaction applied to tool I/O before any cut. With `redactionPrefixEnd`
 * (see `SecretObfuscator.redactionPrefixEnd`) one-line previews redact only a
 * prefix ending at a clean cut point, whose redaction matches the whole
 * text's, so hidden text mints nothing; without it they redact the whole text.
 */
export interface ToolIOTransform {
	(text: string): string;
	redactionPrefixEnd?: (text: string, limit: number) => number;
}

/**
 * {@link oneLine}, redacting with `transform` before the cut: a cut inside a
 * secret leaves a fragment no later pass can recognize. Only the redacted
 * prefix is ever shown, so a replacement shorter than its secret cannot pull
 * unredacted text from past the prefix into view.
 */
function previewLine(text: string, transform?: ToolIOTransform, max = PRIMARY_ARG_MAX): string {
	if (!transform) return oneLine(text, max);
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= max || !transform.redactionPrefixEnd) return oneLine(transform(flat), max);
	const end = transform.redactionPrefixEnd(flat, max - 1);
	const redacted = transform(flat.slice(0, end));
	return end < flat.length || redacted.length > max ? `${redacted.slice(0, max - 1)}…` : redacted;
}

export function formatExecutionSourcePreview(source: string, transform?: ToolIOTransform): string {
	return previewLine(source, transform);
}

/** Join the text blocks of a string-or-blocks content field. Non-text media becomes `[image]`/`[audio]`/`[video]`. */
export function contentToText(content: string | readonly UserContentBlock[]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") parts.push(block.text);
		else if (block.type === "audio") parts.push("[audio]");
		else if (block.type === "video") parts.push("[video]");
		else parts.push("[image]");
	}
	return parts.join("\n");
}

function lineCount(text: string): number {
	if (!text) return 0;
	return countNewlines(text) + 1;
}

function primaryArgValue(value: unknown): string {
	if (typeof value === "string" && value.length > 0) return value;
	if (Array.isArray(value) && value.length > 0 && value.every(v => typeof v === "string")) {
		return value.join(", ");
	}
	return "";
}

/** Pick the most informative scalar argument of a tool call. */
export function formatToolCallPrimaryArg(
	name: string,
	args: Record<string, unknown> | undefined,
	transform?: ToolIOTransform,
): string {
	return previewLine(primaryArgText(name, args), transform);
}

function primaryArgText(name: string, args: Record<string, unknown> | undefined): string {
	if (!args || typeof args !== "object") return "";
	// Advisor note is the most informative summary; preserve severity too.
	if (name === "advise") {
		const note = typeof args.note === "string" ? args.note : "";
		const severity = typeof args.severity === "string" ? args.severity : "";
		if (note && severity) return `${severity}: ${note}`;
		if (note) return note;
		if (severity) return severity;
	}
	if (name === "grep") {
		const pattern = primaryArgValue(args.pattern);
		const paths = primaryArgValue(args.path) || primaryArgValue(args.paths);
		if (pattern && paths) return `${pattern} @ ${paths}`;
		if (pattern) return pattern;
		if (paths) return paths;
	}
	if (name === "glob") {
		const paths = primaryArgValue(args.path) || primaryArgValue(args.paths);
		if (paths) return paths;
	}
	if (name === "ast_grep") {
		const pattern = primaryArgValue(args.pat);
		if (pattern) return pattern;
	}
	for (const key of PRIMARY_ARG_KEYS) {
		const value = args[key];
		const summary = primaryArgValue(value);
		if (summary) return summary;
	}
	// Fallback: first non-intent string arg, then a compact JSON of the args.
	const rest: Record<string, unknown> = {};
	let restCount = 0;
	for (const key in args) {
		if (key === INTENT_FIELD) continue;
		const value = args[key];
		if (typeof value === "string" && value.length > 0) return value;
		rest[key] = value;
		restCount++;
	}
	if (restCount === 0) return "{}";
	try {
		return JSON.stringify(rest);
	} catch {
		return "";
	}
}

export function formatToolCallIntentPreview(
	args: Record<string, unknown> | undefined,
	transform?: ToolIOTransform,
): string | undefined {
	const intent = args?.[INTENT_FIELD];
	return typeof intent === "string" && intent.trim() ? previewLine(intent, transform, 80) : undefined;
}

export function formatToolResultErrorPreview(content: string | readonly UserContentBlock[]): string {
	return oneLine(contentToText(content).split("\n", 1)[0] ?? "");
}

/**
 * Wrap a diff body in a backtick fence sized to outlast the longest backtick
 * run inside it, so a diff that touches markdown (triple backticks) can't break
 * out of the fence. Info string `diff` for syntax highlighting.
 */
function fencedText(text: string, language: string): string {
	const longest = text.match(/`+/g)?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}${language}\n${text}\n${fence}`;
}

function boundedToolContext(text: string): string {
	return truncateMiddle(text, {
		maxBytes: EXPANDED_TOOL_IO_MAX_BYTES,
		maxLines: EXPANDED_TOOL_IO_MAX_LINES,
	}).content;
}

function boundedAskJson(value: unknown, transform?: (text: string) => string): string {
	return boundedToolContext(
		JSON.stringify(
			value,
			(_key, nested) => {
				if (typeof nested !== "string") return nested;
				return truncateMiddle(transform?.(nested) ?? nested, {
					maxBytes: EXPANDED_ASK_FIELD_MAX_BYTES,
					maxLines: EXPANDED_ASK_FIELD_MAX_LINES,
				}).content;
			},
			2,
		),
	);
}

/** Bound and fence a tool I/O excerpt. `truncated` is true when this advisor cap shortened it (#12777). */
function boundedFencedToolContext(
	text: string,
	language: string,
	maxLines = EXPANDED_TOOL_IO_MAX_LINES,
): { content: string; truncated: boolean } {
	const longestFence = text.match(/`+/g)?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
	// A pathological run can make Markdown fences larger than the whole budget.
	// Use indented code in that case: constant wrapper cost and no delimiter collision.
	if (longestFence * 2 > EXPANDED_TOOL_IO_MAX_BYTES / 2) {
		const marker = "[…content elided…]";
		const truncated = truncateMiddle(text, {
			maxBytes: EXPANDED_TOOL_IO_MAX_BYTES - Buffer.byteLength(marker) - 2,
			maxLines,
		});
		const bounded = truncated.truncated ? `${marker}\n${truncated.content}` : truncated.content;
		return { content: bounded.replace(/^/gm, "    "), truncated: truncated.truncated === true };
	}
	const fenceBytes = Math.max(3, longestFence + 1) * 2 + language.length + 2;
	const bounded = truncateMiddle(text, {
		maxBytes: Math.max(1, EXPANDED_TOOL_IO_MAX_BYTES - fenceBytes),
		maxLines,
	});
	return { content: fencedText(bounded.content, language), truncated: bounded.truncated === true };
}

function expandedAskDetails(
	result: ToolResultMessage | undefined,
	transform?: (text: string) => string,
): string | undefined {
	const details = result?.details;
	if (!isRecord(details)) return undefined;
	const answers = details.answers;
	const questions = Array.isArray(answers)
		? answers.flatMap(item => (isRecord(item) && typeof item.question === "string" ? [item.question] : []))
		: [];
	return questions.length > 0 ? boundedAskJson({ questions }, transform) : undefined;
}

/** One line per tool call: `→ read(src/foo.ts:50-80) ⇒ ok · 31 lines`. */

function expandedToolResultText(text: string | undefined): string | undefined {
	return text?.trim() ? text : undefined;
}

function boundedAdvisorBody(label: string, text: string, transform?: ToolIOTransform): string {
	const bounded = boundedFencedToolContext(transform?.(text) ?? text, "text");
	return `${label}${bounded.truncated ? " (truncated here)" : ""}:\n${bounded.content}`;
}

function advisorBody(
	label: string,
	text: string,
	transform: ToolIOTransform | undefined,
	expandFullDetails: boolean,
): string {
	if (expandFullDetails) return `${label}:\n${fencedText(transform?.(text) ?? text, "text")}`;
	return boundedAdvisorBody(label, text, transform);
}

function advisorTaskAssignment(args: Record<string, unknown>, transform?: ToolIOTransform): string | undefined {
	try {
		const json = JSON.stringify(
			args,
			(_key, value) => (typeof value === "string" ? (transform?.(value) ?? value) : value),
			2,
		);
		return json === undefined ? undefined : json;
	} catch {
		return undefined;
	}
}

function toolCallLine(
	name: string,
	args: Record<string, unknown> | undefined,
	result: ToolResultMessage | undefined,
	callId?: string,
	omitAgentMessageBody = false,
	includeToolIntent?: boolean,
	expandEditDiffs?: boolean,
	expandToolIO?: boolean,
	expandFullToolDetails?: boolean,
	transformExpandedToolIO?: ToolIOTransform,
	audience: HistoryAudience = "model",
): string {
	let primaryArg = "";
	if (!expandFullToolDetails) {
		primaryArg =
			audience === "advisor" && name === "task"
				? "assignment"
				: formatToolCallPrimaryArg(name, args, transformExpandedToolIO);
	}
	const head = expandFullToolDetails ? `→ ${name}` : `→ ${name}(${primaryArg})`;
	const rawResultText = result ? contentToText(result.content) : undefined;
	const visibleResultText =
		rawResultText === undefined ? undefined : (transformExpandedToolIO?.(rawResultText) ?? rawResultText);
	let base: string;
	if (!result) {
		base = `${head} ⇒ pending`;
	} else {
		const lines = lineCount(rawResultText ?? "");
		const count = `${lines} ${lines === 1 ? "line" : "lines"}`;
		if (result.isError) {
			const firstLine = expandFullToolDetails ? "" : formatToolResultErrorPreview(visibleResultText ?? "");
			base = firstLine ? `${head} ⇒ error · ${count} — ${firstLine}` : `${head} ⇒ error · ${count}`;
		} else {
			base = `${head} ⇒ ok · ${count}`;
		}
	}

	if (expandEditDiffs && !expandFullToolDetails) {
		const diff = (result?.details as { diff?: unknown } | undefined)?.diff;
		if (typeof diff === "string" && diff.trim()) {
			base = `${base}\n${boundedFencedToolContext(transformExpandedToolIO?.(diff) ?? diff, "diff", EXPANDED_DIFF_MAX_LINES).content}`;
		}
	}

	if (expandFullToolDetails) {
		const sections: string[] = [];
		if (args !== undefined) {
			try {
				const argumentsWithoutIntent =
					args && typeof args === "object"
						? Object.fromEntries(
								Object.entries(args).filter(
									([key]) =>
										key !== INTENT_FIELD && !(omitAgentMessageBody && name === "write" && key === "content"),
								),
							)
						: args;
				const serialized = JSON.stringify(
					argumentsWithoutIntent,
					(_key, value) => (typeof value === "string" ? (transformExpandedToolIO?.(value) ?? value) : value),
					2,
				);
				if (serialized !== undefined) sections.push(`Tool arguments:\n${fencedText(serialized, "json")}`);
			} catch {
				sections.push("Tool arguments: [unavailable]");
			}
		}
		if (omitAgentMessageBody && name === "write") {
			sections.push(`Agent message body for tool call ${callId ?? "?"} was already shown in an earlier IRC update.`);
		}
		const intent = args?.[INTENT_FIELD];
		if (typeof intent === "string" && intent.trim()) {
			sections.push(advisorBody("Tool intent", intent, transformExpandedToolIO, true));
		}
		if (result && visibleResultText !== undefined) {
			const toolTruncated =
				isRecord(result.details) && isRecord(result.details.meta) && result.details.meta.truncation !== undefined;
			sections.push(
				advisorBody(
					toolTruncated ? "Tool result (the tool itself truncated its output)" : "Tool result",
					visibleResultText,
					undefined,
					true,
				),
			);
		}
		if (expandEditDiffs) {
			const diff = (result?.details as { diff?: unknown } | undefined)?.diff;
			if (typeof diff === "string" && diff.trim() && !rawResultText?.includes(diff)) {
				sections.push(
					`Tool diff (structured detail):\n${fencedText(transformExpandedToolIO?.(diff) ?? diff, "diff")}`,
				);
			}
		}
		if (sections.length > 0) base = `${base}\n${sections.join("\n")}`;
	} else if (expandToolIO) {
		const sections: string[] = [];
		if (audience === "advisor" && name === "task" && args) {
			const assignment = advisorTaskAssignment(args, transformExpandedToolIO);
			if (assignment !== undefined) {
				const bounded = boundedFencedToolContext(assignment, "json");
				sections.push(`Agent task assignment${bounded.truncated ? " (truncated here)" : ""}:\n${bounded.content}`);
			}
		}
		if (
			audience === "advisor" &&
			name === "write" &&
			typeof args?.path === "string" &&
			args.path.startsWith("agent://")
		) {
			const content = args.content;
			if (typeof content === "string") {
				sections.push(
					boundedAdvisorBody(
						`Agent message to ${previewLine(args.path, transformExpandedToolIO)}`,
						content,
						transformExpandedToolIO,
					),
				);
			}
		}
		if (name === "ask") {
			const html = args?.html;
			if (typeof html === "string") {
				sections.push(
					`Ask input:\n${boundedFencedToolContext(transformExpandedToolIO?.(html) ?? html, "html").content}`,
				);
			} else {
				// An orphaned result (its call not in view) still names the questions it answered.
				const askQuestions = expandedAskDetails(result, transformExpandedToolIO);
				if (askQuestions) sections.push(`Ask input:\n${boundedFencedToolContext(askQuestions, "json").content}`);
			}
		}
		if (result) {
			const resultText = expandedToolResultText(visibleResultText);
			if (resultText) {
				const bounded = boundedFencedToolContext(resultText, "text");
				// The cut lines were part of the result the agent received, so the label says only
				// that this view cut them. The tool's own limits (summary, meta.limits) are not checked
				// here, so no completeness is claimed; a tool-side truncation (meta.truncation) is named
				// independently of this view's cap, so a small tool-truncated result is not mislabelled.
				const toolTruncated =
					isRecord(result.details) &&
					isRecord(result.details.meta) &&
					result.details.meta.truncation !== undefined;
				const label = toolTruncated
					? bounded.truncated
						? "Tool result (shortened here; the tool itself truncated its output):"
						: "Tool result (the tool itself truncated its output):"
					: bounded.truncated
						? "Tool result (shortened here; the omitted lines were part of the result the agent received):"
						: "Tool result:";
				sections.push(`${label}\n${bounded.content}`);
			}
		}
		if (sections.length > 0) base = `${base}\n${sections.join("\n")}`;
	}

	const formattedIntent =
		includeToolIntent && !expandFullToolDetails
			? formatToolCallIntentPreview(args, transformExpandedToolIO)
			: undefined;
	if (formattedIntent) return `// ${formattedIntent}\n${base}`;
	return base;
}

function messageDetails(message: AgentMessage): Record<string, unknown> | undefined {
	if (message.role !== "custom" && message.role !== "hookMessage") return undefined;
	const details = (message as CustomMessage | HookMessage).details;
	return isRecord(details) ? details : undefined;
}

function agentWriteRecipient(args: Record<string, unknown> | undefined): string | undefined {
	if (typeof args?.path !== "string") return undefined;
	return /^agent:\/\/([^/?#]+)(?:[/?#]|$)/.exec(args.path)?.[1];
}

/**
 * Collect stable agent:// call IDs from an Advisor update. The IRC producer
 * attaches the same ID to its outgoing record, so either side can be delivered
 * first without comparing message contents.
 */
export function collectRenderedAdvisorIrcToolCallIds(messages: readonly AgentMessage[]): ReadonlySet<string> {
	const ids = new Set<string>();
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (
					block.type === "toolCall" &&
					block.name === "write" &&
					agentWriteRecipient(block.arguments) &&
					typeof block.arguments.content === "string"
				) {
					ids.add(block.id);
				}
			}
		} else if (message.role === "custom" || message.role === "hookMessage") {
			const details = messageDetails(message);
			if (message.customType === "irc:outgoing" && typeof details?.toolCallId === "string") {
				ids.add(details.toolCallId);
			}
		}
	}
	return ids;
}

/** Precompute exact-ID IRC body duplicates once for a logical Advisor batch. */
export function findAdvisorIrcBodyOmissions(
	messages: readonly AgentMessage[],
	previouslyRenderedIrcToolCallIds: ReadonlySet<string> = new Set<string>(),
): ReadonlySet<AgentMessage> {
	const omitted = new Set<AgentMessage>();
	const parentIrcIds = new Set<string>();
	const currentWriteCallIds = new Set<string>();

	for (const message of messages) {
		if (message.role === "user" && isRecord(message) && isRecord(message.parentIrc)) {
			const parent = message.parentIrc;
			if (typeof parent.id === "string") parentIrcIds.add(parent.id);
		}
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (
					block.type === "toolCall" &&
					block.name === "write" &&
					agentWriteRecipient(block.arguments) &&
					typeof block.arguments.content === "string"
				) {
					currentWriteCallIds.add(block.id);
				}
			}
		}
	}

	for (const message of messages) {
		const details = messageDetails(message);
		if (!details) continue;
		if (message.role !== "custom" && message.role !== "hookMessage") continue;
		if (message.customType === "irc:incoming") {
			if (typeof details.id === "string" && parentIrcIds.has(details.id)) omitted.add(message);
		} else if (message.customType === "irc:outgoing") {
			const toolCallId = details.toolCallId;
			if (
				typeof toolCallId === "string" &&
				(currentWriteCallIds.has(toolCallId) || previouslyRenderedIrcToolCallIds.has(toolCallId))
			) {
				omitted.add(message);
			}
		}
	}
	return omitted;
}

/** One line for a user-initiated `!`/`$` execution. Always attributed to the
 *  user: these roles never carry agent-run commands (the model's bash goes
 *  through `toolCall`), so the `user-` prefix makes provenance explicit for the
 *  advisor and history readers regardless of render mode. */
function executionLine(
	kind: "bash" | "python",
	source: string,
	msg: BashExecutionMessage | PythonExecutionMessage,
	transform?: ToolIOTransform,
): string {
	const status = msg.cancelled
		? "cancelled"
		: msg.exitCode !== undefined && msg.exitCode !== 0
			? `error · exit ${msg.exitCode}`
			: "ok";
	const lines = lineCount(msg.output);
	const sourcePreview = formatExecutionSourcePreview(source, transform);
	return `→ user-${kind}! ${sourcePreview} ⇒ ${status} · ${lines} ${lines === 1 ? "line" : "lines"}`;
}

/**
 * Hidden custom messages that inject the primary agent's operative *constraints*
 * — plan mode's rules and the approved plan it implements. A reviewer (the
 * advisor) must read these verbatim; truncating them hides load-bearing
 * exceptions (e.g. plan mode permits exactly one plan file). Every other custom
 * type stays a one-liner.
 *
 * Deliberately excludes `goal-mode-context`: its body carries live budget
 * counters (tokens/seconds used) that change every turn, so it can neither be
 * deduped against a prior copy nor expanded each turn without flooding the
 * reviewer — and its constraints don't drive the file-write misreads this
 * targets.
 */
export const PRIMARY_CONTEXT_CUSTOM_TYPES: ReadonlySet<string> = new Set([
	LEGACY_PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	"plan-mode-reference",
	"context-update",
]);

/**
 * Hidden non-primary custom messages whose content is needed to understand visible transcript entries:
 * vision descriptions and the source file behind an `[image]` a user pasted or dropped.
 */
const CONTEXTUAL_NON_PRIMARY_HIDDEN_CUSTOM_TYPES: Record<string, true> = {
	"image-attachment-description": true,
	"image-attachment": true,
};

/**
 * Notices persisted before they carried `{ index, path }` details hold only the text rendered
 * from `prompts/system/image-attachment.md`; these recover both fields from it.
 */
const LEGACY_IMAGE_ATTACHMENT_INDEX = /`(?:\[Image #(\d+)\]|\$\$IMG(\d+)\$\$)`/;
const LEGACY_IMAGE_ATTACHMENT_PATH = /^Source path: `(.+)`$/m;

/** Compact custom/hook line, with an opt-in full body for advisor evidence. */
function customOneLiner(
	msg: CustomMessage | HookMessage,
	transform?: ToolIOTransform,
	audience: HistoryAudience = "model",
	expandFullDetails = false,
	omitDuplicateBody = false,
): string {
	const details = (msg.details ?? {}) as Record<string, unknown>;
	const str = (key: string): string => (typeof details[key] === "string" ? (details[key] as string) : "");
	const shown = (key: string): string => transform?.(str(key)) ?? str(key);
	const identity = (): string => (str("id") ? ` id=${shown("id")}` : "");
	switch (msg.customType) {
		case "context-update":
			return advisorBody(
				`[context update] ${str("source") || str("key") || "standing instructions"}`,
				contentToText(msg.content),
				transform,
				expandFullDetails,
			);
		case "irc:incoming": {
			if (audience === "advisor") {
				const replyTo = str("replyTo");
				const label = `[agent IRC${identity()}${replyTo ? ` replyTo=${shown("replyTo")}` : ""}] ${shown("from") || "?"} → primary`;
				if (omitDuplicateBody) return `${label} (body is shown in the matching parent IRC message)`;
				return advisorBody(label, str("message"), transform, expandFullDetails);
			}
			return `[irc] ${str("from") || "?"} → me: ${previewLine(str("message"), transform)}`;
		}
		case "irc:relay": {
			if (audience === "advisor") {
				return advisorBody(
					`[agent IRC relay${identity()}] ${shown("from") || "?"} → ${shown("to") || "?"}`,
					str("body"),
					transform,
					expandFullDetails,
				);
			}
			return `[irc] ${str("from") || "?"} → ${str("to") || "?"}: ${previewLine(str("body"), transform)}`;
		}
		case "irc:outgoing": {
			if (audience === "advisor") {
				const recipient = shown("to") || "?";
				const body = str("message") || str("body");
				const toolCallId = str("toolCallId");
				const label = `[agent IRC outgoing${identity()}${toolCallId ? ` toolCallId=${shown("toolCallId")}` : ""}] primary → ${recipient}`;
				if (omitDuplicateBody) {
					return `${label} (body already shown for this agent:// call)`;
				}
				return advisorBody(label, body, transform, expandFullDetails);
			}
			return `[irc:outgoing] ${previewLine(contentToText(msg.content), transform)}`;
		}
		case "irc:workpool":
			return `[pool] ${str("pool")} → ${str("to") || "?"}: ${previewLine(str("body"), transform)}`;
		case "async-result": {
			const jobs = Array.isArray(details.jobs) && details.jobs.length > 0 ? details.jobs : [details];
			const jobLabels = jobs
				.map(job => {
					const j = (job ?? {}) as Record<string, unknown>;
					return typeof j.label === "string" && j.label ? j.label : typeof j.jobId === "string" ? j.jobId : "job";
				})
				.join(", ");
			const detailedJobLabels = jobs
				.map(job => {
					const j = (job ?? {}) as Record<string, unknown>;
					const label = typeof j.label === "string" && j.label ? j.label : "job";
					const jobId = typeof j.jobId === "string" && j.jobId ? j.jobId : undefined;
					return jobId ? `${label} (${jobId})` : label;
				})
				.join(", ");
			if (audience === "advisor") {
				const label = expandFullDetails
					? (transform?.(detailedJobLabels) ?? detailedJobLabels)
					: previewLine(detailedJobLabels, transform);
				return advisorBody(
					`[agent async-result delivery] ${label}`,
					contentToText(msg.content),
					transform,
					expandFullDetails,
				);
			}
			return `[async-result] ${previewLine(jobLabels, transform)}`;
		}
		case "image-attachment": {
			// The notice body is model-facing boilerplate; its path would be cut by `oneLine`.
			// Emit the full path so a reader of the transcript can `read` the file.
			const text = contentToText(msg.content);
			const path = str("path") || LEGACY_IMAGE_ATTACHMENT_PATH.exec(text)?.[1];
			if (!path) return `[${msg.customType}] ${oneLine(text)}`;
			const indexMatch = LEGACY_IMAGE_ATTACHMENT_INDEX.exec(text);
			const index = typeof details.index === "number" ? details.index : (indexMatch?.[1] ?? indexMatch?.[2] ?? "?");
			return `[image-attachment] Image #${index}: ${path}`;
		}
		case "skill-prompt": {
			// The rendered content puts the full skill body before `User: <args>`, so the
			// generic 120-char cap hides the user's request (issue #19164). Surface the
			// structured user text from details with its own budget instead.
			const userText =
				str("prompt").trim() ||
				(typeof details.args === "string" && details.args.trim() ? `User: ${details.args.trim()}` : "");
			const label = typeof details.name === "string" && details.name ? `skill:${details.name}` : "skill-prompt";
			if (!userText) return `[${label}] ${previewLine(contentToText(msg.content), transform)}`;
			return `[${label}] ${previewLine(userText, transform, SKILL_PROMPT_ARGS_MAX)}`;
		}
		default:
			return `[${msg.customType}] ${previewLine(contentToText(msg.content), transform)}`;
	}
}

/**
 * One line for a message outside the user–assistant exchange: a user `!`/`$`
 * execution, a custom or hook message, a branch or compaction summary, a file
 * mention. In full advisor mode, coordination bodies use fenced blocks and
 * retain source ids. `undefined` for exchange messages and hidden entries.
 * Shared by this serializer and the budgeted transcript view
 * (`transcript-view.ts`).
 */
export function formatHistoryEventLine(
	msg: AgentMessage,
	transform?: ToolIOTransform,
	audience: HistoryAudience = "human",
	expandFullDetails = false,
	omitDuplicateBody = false,
): string | undefined {
	switch (msg.role) {
		case "bashExecution": {
			const bashMsg = msg as BashExecutionMessage;
			return bashMsg.excludeFromContext ? undefined : executionLine("bash", bashMsg.command, bashMsg, transform);
		}
		case "pythonExecution": {
			const pythonMsg = msg as PythonExecutionMessage;
			return pythonMsg.excludeFromContext
				? undefined
				: executionLine("python", pythonMsg.code, pythonMsg, transform);
		}
		case "custom":
		case "hookMessage": {
			const custom = msg as CustomMessage | HookMessage;
			if (custom.customType === "context-update") return undefined;
			const advisorCoordinationMessage =
				audience === "advisor" &&
				(custom.customType === "irc:incoming" ||
					custom.customType === "irc:relay" ||
					custom.customType === "irc:outgoing" ||
					custom.customType === "async-result");
			if (audience === "human" && custom.display && custom.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE) {
				return compactionMarkerLabel(custom.details, portableCompactionSymbols);
			}
			if (custom.role === "custom" && custom.excludeFromContext) return undefined;
			if (
				custom.display === false &&
				!PRIMARY_CONTEXT_CUSTOM_TYPES.has(custom.customType) &&
				CONTEXTUAL_NON_PRIMARY_HIDDEN_CUSTOM_TYPES[custom.customType] !== true &&
				!advisorCoordinationMessage
			) {
				return undefined;
			}
			if (audience === "human" && custom.customType === "handoff") {
				return `[${compactionLabel("handoff", "done", portableCompactionSymbols)}] ${previewLine(contentToText(custom.content), transform)}`;
			}
			return customOneLiner(custom, transform, audience, expandFullDetails, omitDuplicateBody);
		}
		case "branchSummary": {
			const branchMsg = msg as BranchSummaryMessage;
			return `[branch] from ${branchMsg.fromId}: ${previewLine(branchMsg.summary, transform)}`;
		}
		case "compactionSummary": {
			const summary = msg as CompactionSummaryMessage;
			const label = audience === "human" ? compactionSummaryLabel(summary, portableCompactionSymbols) : "compaction";
			return `[${label}] ${previewLine(summary.summary, transform)}`;
		}
		case "fileMention": {
			const fileMsg = msg as FileMentionMessage;
			return `[file-mention] ${previewLine(fileMsg.files.map(f => f.path).join(", "), transform)}`;
		}
		default:
			return undefined;
	}
}

/**
 * Format a session's message array as a concise markdown transcript.
 *
 * `messages` is the session's in-memory message array (or the read-only
 * equivalent loaded from a session file) — the same shapes
 * `session-dump-format.ts` consumes.
 */
export function formatSessionHistoryMarkdown(messages: unknown[], opts?: HistoryFormatOptions): string {
	const typed = messages as AgentMessage[];
	const audience = opts?.audience ?? "model";
	const expandFullToolDetails = opts?.expandFullToolDetails === true;
	const lines: string[] = [];
	if (opts?.title) {
		lines.push(`# ${opts.title}`, "");
	}

	// Index tool results by call id so each toolCall collapses to one line.
	// Chunked callers supply a whole-delta index + shared consumed set so
	// call/result pairs resolve across chunk boundaries.
	let resultsByCallId = opts?.toolResultIndex;
	if (!resultsByCallId) {
		const local = new Map<string, ToolResultMessage>();
		for (const msg of typed) {
			if (msg.role === "toolResult") {
				local.set(msg.toolCallId, msg);
			}
		}
		resultsByCallId = local;
	}
	let omittedIrcBodies: ReadonlySet<AgentMessage> = new Set<AgentMessage>();
	if (audience === "advisor" && expandFullToolDetails) {
		omittedIrcBodies =
			opts?.precomputedIrcBodyOmissions ??
			findAdvisorIrcBodyOmissions(typed, opts?.previouslyRenderedIrcToolCallIds);
	}
	const consumed = opts?.consumedToolCallIds ?? new Set<string>();
	// In watched mode, consecutive same-role messages collapse under one label
	// (the watched agent emits one assistant message per tool call, so otherwise
	// every call repeats `**agent**:`). Cleared whenever a
	// non-role-labeled line is emitted so the next turn re-labels.
	// Chunked callers seed the previous chunk's trailing label so collapsing
	// stays byte-identical to the single-block render.
	let lastWatchedLabel: string | undefined = opts?.watchedRoleState?.lastLabel;
	// Emit a watched-mode role label, collapsing consecutive same-role turns
	// under one label (matching the user/assistant paths). Used for the
	// user-attributed `!`/`$` execution lines so the advisor never reads them
	// as agent actions.
	const pushWatchedRole = (label: string, body: string): void => {
		if (lastWatchedLabel === label) {
			lines.push(body, "");
		} else {
			lines.push(label, body, "");
			lastWatchedLabel = label;
		}
	};

	for (const msg of typed) {
		switch (msg.role) {
			case "user":
			case "developer": {
				const text = contentToText(msg.content);
				if (!text.trim()) break;
				if (opts?.watchedRoles) {
					const label = `**${msg.role}**:`;
					if (lastWatchedLabel === label) {
						lines.push(text, "");
					} else {
						lines.push(label, text, "");
						lastWatchedLabel = label;
					}
				} else {
					lines.push(`## ${msg.role}`, "", text, "");
				}
				break;
			}
			case "assistant": {
				const assistantMsg = msg as AssistantMessage;
				const body: string[] = [];
				for (const block of assistantMsg.content) {
					if (block.type === "text") {
						if (block.text.trim()) body.push(block.text);
					} else if (block.type === "toolCall") {
						const result = resultsByCallId.get(block.id);
						if (result) consumed.add(block.id);
						body.push(
							toolCallLine(
								block.name,
								block.arguments,
								result,
								block.id,
								audience === "advisor" && opts?.previouslyRenderedIrcToolCallIds?.has(block.id) === true,
								opts?.includeToolIntent,
								opts?.expandEditDiffs,
								opts?.expandToolIO,
								expandFullToolDetails,
								opts?.transformExpandedToolIO,
								audience,
							),
						);
					} else if (opts?.includeThinking && block.type === "thinking" && block.thinking.trim()) {
						body.push(`_thinking:_ ${block.thinking}`);
					}
					// redactedThinking elided entirely (no readable text)
				}
				if (body.length === 0) break;
				if (opts?.watchedRoles) {
					const label = "**agent**:";
					if (lastWatchedLabel === label) {
						lines.push(...body, "");
					} else {
						lines.push(label, ...body, "");
						lastWatchedLabel = label;
					}
				} else {
					lines.push("## assistant", "", ...body, "");
				}
				break;
			}
			case "toolResult": {
				// Normally consumed by its toolCall; orphans (e.g. truncated history) get their own line.
				if (consumed.has(msg.toolCallId)) break;
				lines.push(
					toolCallLine(
						msg.toolName,
						undefined,
						msg,
						msg.toolCallId,
						false,
						opts?.includeToolIntent,
						opts?.expandEditDiffs,
						opts?.expandToolIO,
						expandFullToolDetails,
						opts?.transformExpandedToolIO,
						audience,
					),
					"",
				);
				lastWatchedLabel = undefined;
				break;
			}
			case "bashExecution":
			case "pythonExecution": {
				const line = formatHistoryEventLine(msg, opts?.transformExpandedToolIO, audience, expandFullToolDetails);
				if (line === undefined) break;
				if (opts?.watchedRoles) {
					pushWatchedRole("**user**:", line);
				} else {
					lines.push(line, "");
					lastWatchedLabel = undefined;
				}
				break;
			}
			case "custom":
			case "hookMessage": {
				const custom = msg as CustomMessage | HookMessage;
				const line = formatHistoryEventLine(
					custom,
					opts?.transformExpandedToolIO,
					audience,
					expandFullToolDetails,
					omittedIrcBodies.has(custom),
				);
				if (line === undefined) break;
				if (opts?.expandPrimaryContext && PRIMARY_CONTEXT_CUSTOM_TYPES.has(custom.customType)) {
					const text = contentToText(custom.content).trim();
					if (text) {
						lines.push(
							`<primary-context kind="${custom.customType}">`,
							escapeXmlText(text),
							"</primary-context>",
							"",
						);
					}
				} else {
					lines.push(line, "");
				}
				lastWatchedLabel = undefined;
				break;
			}
			case "branchSummary":
			case "compactionSummary":
			case "fileMention": {
				const line = formatHistoryEventLine(msg, opts?.transformExpandedToolIO, audience, expandFullToolDetails);
				if (line !== undefined) lines.push(line, "");
				lastWatchedLabel = undefined;
				break;
			}
		}
	}

	if (opts?.watchedRoleState) {
		opts.watchedRoleState.lastLabel = lastWatchedLabel;
	}

	return `${lines.join("\n").trim()}\n`;
}
