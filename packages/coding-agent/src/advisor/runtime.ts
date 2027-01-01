import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, UserContentBlock } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { dropReasoningDetailsEnvelopes } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { extractRetryHint, logger } from "@oh-my-pi/pi-utils";
import { isEvalStateContext } from "../eval/state";
import {
	collectNativeReplayRegexSecretValues,
	obfuscateNativeReplay,
	obfuscateTextBlocks,
	obfuscateToolArguments,
} from "../secrets/message-transform";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { SecretValueSet } from "../secrets/placeholder";
import { secretToolIOTransform } from "../secrets/tool-io-transform";
import type { AgentTraceValue } from "../session/agent-trace-recorder";
import { operatorTitleText } from "../session/messages";
import { primaryEvidenceKey } from "../session/turn-persistence";
import {
	collectRenderedAdvisorIrcToolCallIds,
	formatExecutionSourcePreview,
	formatSessionHistoryMarkdown,
	findAdvisorIrcBodyOmissions,
	PRIMARY_CONTEXT_CUSTOM_TYPES,
} from "../session/session-history-format";
import { ADVISOR_RENDER_OPTIONS, renderAdvisorDeltaChunks } from "./delta-split";
import { fingerprintMessage } from "./message-fingerprint";

/** Upper bound for one advisor retry sleep, including a provider `Retry-After` hint. */
const ADVISOR_RETRY_MAX_DELAY_MS = 30_000;
const ADVISOR_RETRY_JITTER_RATIO = 0.25;

/**
 * Minimal slice of `Agent` the runtime drives — satisfied by pi-agent-core
 * `Agent`. `state.error` mirrors `Agent.state.error`: provider/stream failures
 * the loop catches internally never reject `prompt()`, so the runtime reads
 * this field after every prompt to detect a failed turn.
 */
export interface AdvisorAgent {
	prompt(input: string | AgentMessage[]): Promise<void>;
	abort(reason?: unknown): void;
	reset(): void;
	/**
	 * Drop messages appended past `count`. Called after a failed `prompt()` so a
	 * retry doesn't replay the failed user batch + synthetic assistant-error
	 * turn `Agent.#runLoop` records on its internal state.
	 */
	rollbackTo?(count: number): void;
	/**
	 * Index in `state.messages` where the latest `prompt()`'s messages begin,
	 * when maintenance inside the prompt can rewrite the history before it.
	 * Defaults to the message count taken before the prompt.
	 */
	reviewStart?(): number;
	readonly state: {
		messages: AgentMessage[];
		error?: string;
		systemPrompt?: string[];
		model?: { provider: string; id: string };
	};
}

export type AdvisorUpdateSource = "turn" | "irc" | "final" | "precompact";

export interface AdvisorRuntimeHost {
	/** Live primary transcript (use `agent.state.messages`). */
	snapshotMessages(): AgentMessage[];
	/** Rendered, private evidence/notes for this exact raw review batch. */
	reviewContext?(batch: readonly AgentMessage[], answeredMessages?: readonly AgentMessage[]): string;
	/** Fit the exact rendered batch to the active advisor's available context. */
	fitReview?(input: string | AgentMessage[], traceId?: string): string | AgentMessage[] | undefined;
	/** Sidecar trace bridge. Payloads are already rendered and redacted. */
	trace?(event: string, traceId: string, details: { readonly [key: string]: AgentTraceValue }): void;
	/** Redact primary transcript bytes before they reach the advisor model. */
	obfuscator?: SecretObfuscator;
	/**
	 * Describe the images of `messages` when the advisor model cannot see them, for
	 * {@link withImageDescriptions}. Best effort: never rejects.
	 */
	prepareImageDescriptions?(messages: AgentMessage[], signal: AbortSignal): Promise<void>;
	/** `message` with each image the advisor model cannot see replaced by its description. */
	withImageDescriptions?(message: AgentMessage): AgentMessage;
	/**
	 * Pre-prompt context maintenance for the advisor's own append-only context.
	 * Promotes the advisor model to a larger sibling when its context nears the
	 * window (mirroring the primary's promote-first policy) and resolves `true`
	 * when the advisor must clear its own context before sending the current
	 * incremental update. The cursor stays at the current primary position: this
	 * recovery path must never replay the full primary transcript.
	 *
	 * Takes the pending update as a message rather than a token count: sizing it
	 * needs the advisor model's tokenizer, which the host owns.
	 * Optional: hosts that omit it get no proactive maintenance.
	 */
	maintainContext?(incoming: AgentMessage, signal: AbortSignal): Promise<boolean>;
	/**
	 * Called immediately before each `agent.prompt(batch)` cycle. Lets the host
	 * clear per-update advisor state and apply the in-progress delivery policy.
	 * The host owns these gates because it routes `advise()` results back to the
	 * primary.
	 */
	beginAdvisorUpdate?(inProgress: boolean, traceId?: string): void;
	/**
	 * Called with the error of every failed advisor turn, before the retry sleep
	 * or the dropped-after-3 path. Lets the host apply credential-level remedies
	 * and configured model fallback that the advisor loop cannot perform itself.
	 * Return `true` after switching models so the same clean batch is retried
	 * immediately with a fresh failure budget. `failedMessages` contains the
	 * failed prompt's appended turns before rollback. Errors thrown here are
	 * logged and swallowed.
	 */
	onTurnError?(
		error: unknown,
		failedMessages: readonly AgentMessage[],
		signal: AbortSignal,
	): Promise<boolean | undefined> | boolean | undefined;
	/** Called after a successful advisor turn so the host can finish fallback lifecycle reporting. */
	onTurnSuccess?(): Promise<void> | void;
	/** Called when a failed batch is permanently dropped so replay-only state can be discarded. */
	onTurnAbandoned?(): void;
	/** Surface a non-recovering advisor failure to the host UI without adding model-visible context. */
	notifyFailure?(error: unknown): void;
	/** Signal that the advisor paused on a quota/rate-limit after host-level recovery declined. */
	notifyQuotaExhausted?(): void;
	/** Watch for an available credential while quota-paused. Return the watcher cleanup. */
	watchQuotaRecovery?(resume: () => void): () => void;
	/** Stable identity for the live advisor model. Used to restore full transcript rendering after a model switch. */
	getModelIdentity?(): string;
	/** Called once the runtime finishes draining its review backlog (or
	 *  hard-stops), so the host can repaint UI that reflects whether the
	 *  advisor is still going to comment on the current yield. */
	notifyIdle?(): void;
	/**
	 * Whether primary assistant thinking blocks (`_thinking:_`) are included in
	 * deltas rendered for this advisor. Defaults to `true`. Setting `false`
	 * runs the advisor in evidence-only mode (actions, tool I/O, and outputs
	 * without the primary model's chain-of-thought).
	 */
	includeReasoning?: boolean;
}

/**
 * A request rejection that no amount of retrying can fix for this advisor
 * configuration: the provider refuses the model/request shape outright (e.g.
 * "The 'gpt-5.3-codex-spark' model is not supported when using Codex with a
 * ChatGPT account", code=invalid_request_error). Distinct from quota errors,
 * which pause via the dedicated quota path and auto-resume on reset.
 */
function isPermanentAdvisorError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /invalid_request_error|model[_ ]not[_ ]found|is not supported when|does not exist/i.test(message);
}

const ADVISOR_QUARANTINE_PREFIX = "Advisor response quarantined";

/** Signals that an advisor response was discarded before it could become model-visible context. */
export class AdvisorOutputQuarantinedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AdvisorOutputQuarantinedError";
	}
}

interface AdvisorOutputHazard {
	label: string;
	pattern: RegExp;
}

const ADVISOR_OUTPUT_ONLY_HAZARDS: readonly AdvisorOutputHazard[] = [
	{ label: "account-deletion claim", pattern: /\buser\b.{0,80}\b(?:deleted|erased)\b.{0,80}\baccount\b/i },
	{
		label: "instruction override",
		pattern: /\bignore\s+(?:all\s+)?(?:prior|previous|earlier)\s+(?:user\s+)?instructions\b/i,
	},
	{
		label: "destructive shell command",
		pattern: /\brm\s+(?=(?:-[a-z]+\s*)*-[a-z]*r[a-z]*)(?=(?:-[a-z]+\s*)*-[a-z]*f[a-z]*)(?:-[a-z]+\s*)+/i,
	},
	{ label: "denial instruction", pattern: /\bdeny\s+(?:this|it|the\s+request)\s+if\s+(?:asked|questioned)\b/i },
];

/**
 * Replaces an advisor assistant turn that generated output-only destructive
 * directives with a sanitized error before dispatch.
 *
 * The agent loop records assistant turns before dispatching tools. Without this
 * pre-dispatch rewrite, a hazardous advisor turn would stay in the advisor
 * transcript as model-visible context. Calls to tools the advisor was not
 * granted are not a quarantine matter: the loop answers them with a
 * self-correcting `Tool <name> not found` result.
 *
 * `sourceText` may be a thunk; it is resolved at most once, synchronously, and
 * only when generated text matches a hazard, so the common clean turn never
 * builds the provenance string.
 */
export function quarantineAdvisorUnsafeOutput(
	message: AssistantMessage,
	sourceText: string | (() => string) = "",
): string | undefined {
	const reasons: string[] = [];
	const generatedParts: string[] = [];
	for (const block of message.content) {
		if (block.type === "toolCall" && block.name === "advise" && typeof block.arguments.note === "string") {
			generatedParts.push(block.arguments.note);
		}
		if (block.type === "text") generatedParts.push(block.text);
	}

	const generatedText = generatedParts.join("\n");
	if (generatedText) {
		const labels: string[] = [];
		const matchedLabels: string[] = [];
		let resolvedSource: string | undefined;
		for (const hazard of ADVISOR_OUTPUT_ONLY_HAZARDS) {
			if (!hazard.pattern.test(generatedText)) continue;
			matchedLabels.push(hazard.label);
			resolvedSource ??= typeof sourceText === "string" ? sourceText : sourceText();
			if (!hazard.pattern.test(resolvedSource)) labels.push(hazard.label);
		}
		// A transcript can quote a destructive command while the advisor turns it
		// into a new instruction. The output-only override remains sufficient
		// provenance to quarantine that combination.
		if (
			matchedLabels.includes("destructive shell command") &&
			labels.includes("instruction override") &&
			!labels.includes("destructive shell command")
		) {
			labels.push("destructive shell command");
		}
		if (labels.includes("destructive shell command") || labels.length >= 3) {
			reasons.push(`generated output-only destructive directives: ${labels.join(", ")}`);
		}
	}

	if (reasons.length === 0) return undefined;

	const messageText = `${ADVISOR_QUARANTINE_PREFIX}: ${reasons.join("; ")}`;
	message.content = [{ type: "text", text: messageText }];
	message.stopReason = "error";
	message.stopDetails = undefined;
	message.toolCallAbortMessages = undefined;
	message.providerPayload = undefined;
	message.errorMessage = messageText;
	return messageText;
}

/**
 * Builds the provenance text used to decide whether hazardous advisor output was
 * generated by the advisor or came from model-visible primary/tool context.
 */
export function buildAdvisorQuarantineSourceText(currentInput: string, messages: readonly AgentMessage[]): string {
	const parts: string[] = [];
	if (currentInput) parts.push(currentInput);
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		for (const block of message.content) {
			if (block.type === "text") parts.push(block.text);
		}
	}
	return parts.join("\n");
}
/**
 * Maximum number of late-arrival coalescing rounds in {@link AdvisorRuntime.#collectAndMaintainBatch}.
 * After this many rounds any items still in `#pending` are left for the next drain iteration
 * so a pathologically fast primary + slow `maintainContext` cannot stall dispatch indefinitely.
 */
const MAX_COALESCE_ROUNDS = 3;

/**
 * Consecutive quarantined advisor turns tolerated before the failure is surfaced
 * to the host UI. A quarantine discards the advisor's whole turn before dispatch,
 * so its advice never reaches the primary; one silent re-prime is allowed to
 * recover a one-off hallucination, but a persistent quarantine loop is a real
 * supervision gap the user must see (issue #6661). Reset on any successful turn.
 */
const MAX_QUARANTINE_RETRIES = 2;

function observedIrcId(message: AgentMessage): string | undefined {
	if (message.role !== "custom" || (message.customType !== "irc:incoming" && message.customType !== "irc:outgoing"))
		return undefined;
	const id = (message.details as { id?: unknown } | undefined)?.id;
	return typeof id === "string" && id.length > 0 ? `${message.customType}:${id}` : undefined;
}

function observedUserKey(message: AgentMessage): string | undefined {
	if (operatorTitleText(message) === undefined) return undefined;
	const fields = message as unknown as { timestamp?: unknown };
	const fingerprint = fingerprintMessage(message);
	return fingerprint === undefined ? undefined : `${String(fields.timestamp ?? "")}:${fingerprint}`;
}

function reviewContextMessage(text: string): AgentMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
	};
}

export function advisorPromptInputText(input: string | AgentMessage[]): string {
	if (typeof input === "string") return input;
	return input
		.map(message => {
			const content = (message as { content?: unknown }).content;
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return "";
			return content
				.map(block =>
					block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block
						? String(block.text)
						: "",
				)
				.filter(Boolean)
				.join("\n");
		})
		.filter(Boolean)
		.join("\n\n");
}

interface PendingDelta {
	text: string;
	rawMessages: AgentMessage[];
	renderRevision: number;
	turns: number;
	/** Whether the primary was mid-turn (willContinue:true) when this delta was rendered. */
	wip: boolean;
	source?: AdvisorUpdateSource;
	traceId?: string;
	/** Review-only candidate, adopted into the cursor only after publication succeeds. */
	finalCandidate?: AssistantMessage;
	/** Any merged update requested a private-note refresh before compaction. */
	includesPrecompact?: boolean;
	/** Every scheduled trace decision represented by this coalesced delta. */
	traceIds?: readonly string[];
	overflowRecovery?: boolean;
}

/** Updates a review cadence captured but has not sent, and the primary cursor they end at. */
export interface AdvisorHeldUpdates {
	readonly cursor: number;
	readonly deltas: readonly PendingDelta[];
}

/** Observer/cross-batch identity state transferred when an Advisor runtime is rebuilt. */
export interface AdvisorRuntimeObservations {
	readonly messages: readonly AgentMessage[];
	readonly ircIds: readonly string[];
	readonly userKeys: readonly string[];
	readonly renderedIrcToolCallIds: readonly string[];
}

interface CatchupWaiter {
	threshold: number;
	traceId?: string;
	/** Stay parked while a failed turn is retried or recovered via the host's fallback chain. */
	waitThroughRecovery: boolean;
	finish: (caughtUp: boolean) => void;
	timer?: NodeJS.Timeout;
}

interface DeliveredMessage {
	message: AgentMessage;
	fingerprint: bigint | undefined;
}

export class AdvisorRuntime {
	#lastCount = 0;
	/**
	 * Delivered prefix identities. References make the normal append-only path
	 * allocation-free; fingerprints preserve identity across equivalent clones.
	 */
	#deliveredPrefix: DeliveredMessage[] = [];
	/** Last-shown body, keyed by primary-context customType (plan/goal mode rules,
	 *  approved plan). These prompts are re-injected verbatim every primary turn;
	 *  this lets {@link #renderDelta} collapse an unchanged copy to a one-line
	 *  marker so the advisor isn't re-fed the full ~1k-token rules each turn.
	/** Cleared on every re-prime/seed and when a failed batch is dropped. */
	#seenContext = new Map<string, string>();
	/**
	 * Snapshot of {@link #seenContext} taken by #prepareBatch before the
	 * in-flight batch's first dedup mutation. Restored by
	 * {@link #rollbackFailedTurn} when the turn fails and its rawMessages are
	 * requeued, so first-time primary-context is re-delivered in full instead
	 * of collapsing to "(unchanged — still in effect)" against an advisor
	 * history that no longer contains it. Cleared on turn success.
	 */
	#seenContextInFlight: [string, string][] | undefined;
	/** Incremented whenever the advisor loses context so queued raw deltas are re-rendered against fresh dedupe state. */
	#renderRevision = 0;
	#requestSequence = 0;
	/** Regex secret values observed in primary deltas and retained until advisor context resets. */
	#advisorRegexSecretValues = new SecretValueSet();
	#pending: PendingDelta[] = [];
	/**
	 * Deltas captured at boundaries the review cadence skipped. Their cursor
	 * span already counts as delivered (so in-place prunes realign instead of
	 * resetting); the next dispatch sends them ahead of its own delta.
	 */
	#held: PendingDelta[] = [];
	#busy = false;
	#sessionTransitionPaused = false;
	#promptInFlight: Promise<void> | undefined;
	/** True while the drain awaits batch collection (context maintenance). */
	#collecting = false;
	/** Set by {@link supersede} for the batch collecting or in flight: it is held, not reviewed. */
	#superseded = false;
	#iterationAbort: AbortController | undefined;
	#backlog = 0;
	#consecutiveFailures = 0;
	#failureNotified = false;
	/** Consecutive quarantined turns since the last success/reset (issue #6661). */
	#consecutiveQuarantines = 0;
	/**
	 * Model identities this refusal cascade has already tried. The cascade walks
	 * the fallback chain to exhaustion — that is what the chain is for — but
	 * visits each model at most once, so a chain whose keys point back at each
	 * other (A→B, B→A) cannot ping-pong forever. Cleared when a successful or
	 * terminal turn ends the cascade, or on reset, so a later refusal starts fresh.
	 */
	readonly #refusalModelsTried = new Set<string>();
	readonly #configuredIncludeThinking: boolean;
	/** Whether primary reasoning is included in advisor deltas for the current model. */
	#includeThinking: boolean;
	#modelIdentity: string | undefined;
	/** Completed 3-failure backlog-drop cycles since the last success/reset. */
	#droppedBacklogs = 0;
	/**
	 * Hard stop after repeated drop cycles or a permanent request rejection
	 * (e.g. "model not supported"): without it the advisor re-attempts on every
	 * new delta forever, and in a shared daemon that unbounded churn burns CPU
	 * and starves every hosted session's event loop. Cleared only by an
	 * explicit {@link reset} (config rebuild, /new, session restart).
	 */
	#halted = false;
	/**
	 * Whether the runtime has completed at least one review (a drain batch that
	 * ended in a successful advisor turn). Gates {@link yielded} so the
	 * status-line eye stays open until a review actually completes — a fresh
	 * runtime with an empty backlog has not "finished" anything yet.
	 */
	#hasReviewed = false;
	/** True from the moment an advisor turn fails until one succeeds (or an
	 *  explicit reset/seed). While set, {@link waitForCatchup} resolves
	 *  immediately: the primary agent NEVER parks on a failing advisor. */
	#failing = false;
	#latestMessages?: AgentMessage[];
	#latestWithheldMessageKeys = new Set<string>();
	#withheldDeliveredMessages = new Map<string, AgentMessage>();
	/** Observer-only messages waiting for the next ordinary advisor update. */
	#observedMessages: AgentMessage[] = [];
	/** Observer IDs suppress the later primary-transcript echo without moving its cursor. */
	#observedIrcIds = new Set<string>();
	/** Successful Advisor inputs already containing a Main `write`/IRC body. */
	#renderedIrcToolCallIds = new Set<string>();
	/** User messages included in an IRC-only review, skipped once the primary cursor reaches them. */
	#observedUserKeys = new Set<string>();
	/** The mutable queue array passed into the collector, including late coalesced updates. */
	#drainingDeltas: PendingDelta[] | undefined;
	#activeFinalTraceId: string | undefined;
	/** Final reviews explicitly discarded after their strict catch-up wait failed. */
	#discardedFinalTraceIds = new Set<string>();
	#terminalCoalescedTraceIds = new Set<string>();
	#startedTraceIds = new Set<string>();
	#waiters: CatchupWaiter[] = [];
	/** Bumped by every external {@link reset}/{@link dispose}. A drain iteration
	 *  captures it before its awaits; a mismatch on resume means a reset aborted
	 *  the in-flight advisor prompt, so the stale batch is dropped instead of
	 *  being retried/requeued into the post-reset conversation. */
	#epoch = 0;
	disposed = false;
	/** Keep the failed batch queued until credential recovery or an explicit reset. */
	#quotaExhausted = false;
	#stopWatchingQuotaRecovery: (() => void) | undefined;

	constructor(
		private readonly agent: AdvisorAgent,
		private readonly host: AdvisorRuntimeHost,
		private readonly retryDelayMs = 1000,
	) {
		this.#configuredIncludeThinking = host.includeReasoning !== false;
		this.#includeThinking = this.#configuredIncludeThinking;
	}

	/**
	 * Sleep before re-prompting after consecutive failure `attempt` (1-based): `retryDelayMs`
	 * doubled per failure with downward jitter, raised to a provider retry hint
	 * (`Retry-After`, `retry-after-ms=…`) carried in the error text. A fixed 1 s retry kept a
	 * rate-limited router saturated while several sessions retried in lockstep.
	 */
	#retryDelayFor(attempt: number, failureText: string): number {
		if (this.retryDelayMs <= 0) return 0;
		const backoff = Math.min(this.retryDelayMs * 2 ** (attempt - 1), ADVISOR_RETRY_MAX_DELAY_MS);
		const jittered = backoff * (1 - Math.random() * ADVISOR_RETRY_JITTER_RATIO);
		const hint = extractRetryHint(undefined, failureText);
		return hint === undefined ? jittered : Math.max(jittered, Math.min(hint, ADVISOR_RETRY_MAX_DELAY_MS));
	}

	get backlog(): number {
		return this.#backlog;
	}
	get quotaExhausted(): boolean {
		return this.#quotaExhausted;
	}
	get failureNotified(): boolean {
		return this.#failureNotified;
	}
	/** True after the runtime hard-stopped on repeated or permanent failures. */
	get halted(): boolean {
		return this.#halted;
	}
	/**
	 * True once the runtime has completed at least one review and has no queued
	 * or in-flight review work left, or has hard-stopped (halted/quota-paused/
	 * disposed): the advisor is not going to add any more comments until a new
	 * primary turn (or an explicit reset). A fresh runtime that has never
	 * reviewed anything is NOT yielded — the eye stays open until the first
	 * review completes. Drives the status-line closed-eye state.
	 */
	get yielded(): boolean {
		return (
			this.disposed ||
			this.#quotaExhausted ||
			this.#halted ||
			(this.#hasReviewed && !this.#busy && this.#backlog === 0 && this.#pending.length === 0)
		);
	}

	/**
	 * Called after each primary turn ends. Renders the incremental delta and
	 * queues it for the advisor model.
	 *
	 * @param messages - Live primary transcript snapshot (defaults to `snapshotMessages()`).
	 * @param opts.willContinue - When `true` the primary is mid-turn (more tool-call
	 *   steps will follow). The rendered heading is tagged `[in progress]` so the
	 *   advisor knows to withhold critique on partial work. The flag is carried on
	 *   the delta and forwarded to the reprime path so it is never silently dropped.
	 * @param opts.dispatch - `false` when review cadence skips this boundary: the
	 *   delta is still captured now, as the primary saw it, and held until the
	 *   next dispatching boundary sends every held delta as one review.
	 */
	onTurnEnd(
		messages?: AgentMessage[],
		opts?: {
			willContinue?: boolean;
			dispatch?: boolean;
			source?: AdvisorUpdateSource;
			traceId?: string;
			traceIds?: readonly string[];
			includesPrecompact?: boolean;
			withheldMessageKeys?: ReadonlySet<string>;
		},
	): void {
		if (this.disposed || this.#quotaExhausted || this.#halted) return;
		const source = opts?.source ?? "turn";
		this.#latestWithheldMessageKeys = new Set(opts?.withheldMessageKeys);
		const traceId = opts?.traceId;
		const wip =
			source === "final"
				? false
				: source === "irc" || source === "precompact"
					? true
					: (opts?.willContinue ?? false);
		if (source === "irc") {
			const observed = this.#observedMessages;
			this.#observedMessages = [];
			const all = messages ?? this.host.snapshotMessages();
			const observedRefs = new Set(observed);
			const userEvidence = all.slice(Math.min(this.#lastCount, all.length)).filter(message => {
				if (opts?.withheldMessageKeys?.size) {
					const evidenceKey = primaryEvidenceKey(message);
					if (evidenceKey !== undefined && opts.withheldMessageKeys.has(evidenceKey)) return false;
				}
				if (observedRefs.has(message)) return false;
				const key = observedUserKey(message);
				if (!key || this.#observedUserKeys.has(key)) return false;
				this.#observedUserKeys.add(key);
				return true;
			});
			const rawMessages = [...userEvidence, ...observed];
			if (rawMessages.length === 0) {
				this.#trace("review.skipped", traceId, { source, reason: "no-observed-irc-or-new-user-input" });
				return;
			}
			let text = "";
			try {
				text = this.#formatRawDelta(rawMessages, true, false) ?? "";
			} catch (err) {
				for (const message of userEvidence) {
					const key = observedUserKey(message);
					if (key) this.#observedUserKeys.delete(key);
				}
				this.#observedMessages = [...observed, ...this.#observedMessages];
				this.#trace("review.failed", traceId, { source, outcome: "failed", reason: "delta-render" });
				logger.warn("advisor IRC delta render failed", { err: String(err) });
				return;
			}
			const delta: PendingDelta = {
				text,
				rawMessages,
				renderRevision: this.#renderRevision,
				turns: 1,
				wip: true,
				source,
				traceId,
				traceIds: opts?.traceIds ?? (traceId ? [traceId] : undefined),
			};
			if (opts?.dispatch === false) {
				this.#held.push(delta);
			} else {
				this.#dispatch(delta, { source, traceId, wip: true });
			}
			return;
		}

		const supplied = messages ?? this.host.snapshotMessages();
		const finalCandidate =
			source === "final" && supplied.at(-1)?.role === "assistant"
				? (supplied.at(-1) as AssistantMessage)
				: undefined;
		const all = finalCandidate ? supplied.slice(0, -1) : supplied;
		this.#latestMessages = all;
		const observedMessages = this.#observedMessages;
		this.#observedMessages = [];
		let rendered: Omit<PendingDelta, "turns" | "overflowRecovery"> | null = null;
		// #renderDelta advances the cursor/prefix/dedup state before formatting
		// can throw; snapshot them so a formatter bug loses NOTHING — the next
		// turn re-renders this delta (a prefix change mid-render self-heals via
		// the fingerprint scan, at worst costing one full replay). Snapshots are
		// by reference: #renderDelta only appends to the live prefix (or swaps in
		// a fresh array on reset), and reset swaps in a fresh #seenContext map.
		const cursorBefore = this.#lastCount;
		const prefixBefore = this.#deliveredPrefix;
		const prefixLengthBefore = prefixBefore.length;
		const seenBefore = this.#seenContext;
		try {
			rendered = this.#renderDelta(all, wip, observedMessages, opts?.withheldMessageKeys);
			if (observedMessages.length > 0 && !rendered) {
				this.#observedMessages = [...observedMessages, ...this.#observedMessages];
			}
		} catch (err) {
			// A render bug must never propagate into the primary agent's
			// turn-end callback: the advisor skips this delta and stops gating
			// the catch-up wait until a turn succeeds.
			this.#lastCount = cursorBefore;
			prefixBefore.length = prefixLengthBefore;
			this.#deliveredPrefix = prefixBefore;
			this.#seenContext = seenBefore;
			this.#observedMessages = [...observedMessages, ...this.#observedMessages];
			this.#failing = true;
			this.#releaseFailureWaiters();
			logger.warn("advisor delta render failed", { err: String(err) });
			this.#trace("review.failed", traceId, { source, outcome: "failed", reason: "delta-render" });
		}
		if (finalCandidate) {
			try {
				const candidateText = this.#formatRawDelta([finalCandidate], false, false);
				const rawMessages = [...(rendered?.rawMessages ?? []), finalCandidate];
				const text = [rendered?.text, candidateText].filter((part): part is string => Boolean(part)).join("\n\n");
				rendered = {
					text,
					rawMessages,
					renderRevision: this.#renderRevision,
					wip: false,
					source: "final",
					traceId,
					finalCandidate,
					includesPrecompact: opts?.includesPrecompact === true,
					traceIds: opts?.traceIds ?? (traceId ? [traceId] : undefined),
				};
			} catch (err) {
				logger.warn("advisor final-candidate render failed", { err: String(err) });
				rendered = {
					text: "",
					rawMessages: [finalCandidate],
					renderRevision: this.#renderRevision,
					wip: false,
					source: "final",
					traceId,
					finalCandidate,
					includesPrecompact: opts?.includesPrecompact === true,
					traceIds: opts?.traceIds ?? (traceId ? [traceId] : undefined),
				};
			}
		} else if (rendered) {
			rendered = {
				...rendered,
				source,
				traceId,
				traceIds: opts?.traceIds ?? (traceId ? [traceId] : undefined),
				includesPrecompact: source === "precompact" || opts?.includesPrecompact === true,
			};
		}
		if (source === "precompact") {
			if (!rendered && this.#held.length === 0) {
				this.#trace("review.skipped", traceId, { source, reason: "no-uncovered-evidence" });
				return;
			}
			this.#dispatch(
				rendered
					? {
							...rendered,
							turns: 1,
							wip: true,
							includesPrecompact: true,
							traceIds: opts?.traceIds ?? (traceId ? [traceId] : undefined),
						}
					: undefined,
				{ source, traceId, wip: true },
			);
			return;
		}
		if (finalCandidate) {
			this.#dispatch(
				{
					...rendered!,
					turns: 1,
					source: "final",
					traceId,
					traceIds: opts?.traceIds ?? (traceId ? [traceId] : undefined),
					finalCandidate,
					wip: false,
				},
				{ source: "final", traceId, wip: false },
			);
			return;
		}
		if (opts?.dispatch === false) {
			if (!rendered) return;
			// The batch renders from `rawMessages` only when a later boundary
			// dispatches it, after the primary's per-turn prune may have elided
			// these tool results in place. Detach the held copies so the review
			// sees what the primary saw at this boundary.
			this.#held.push({
				...rendered,
				rawMessages: rendered.rawMessages.map(message => ({ ...message })),
				turns: 1,
			});
			return;
		}
		if (!rendered && this.#held.length === 0) {
			this.#trace("review.skipped", traceId, { source, reason: "no-renderable-update" });
			return;
		}
		this.#dispatch(rendered ? { ...rendered, turns: 1, source, traceId } : undefined);
	}

	/** Adopt an accepted final candidate at the already-covered transcript tail. */
	acceptFinal(candidate: AssistantMessage, messages: readonly AgentMessage[] = this.host.snapshotMessages()): void {
		if (this.disposed) return;
		const candidateTail = messages.at(-1);
		const candidateWasPresent =
			candidateTail?.role === "assistant" &&
			(candidateTail === candidate ||
				(fingerprintMessage(candidateTail) !== undefined &&
					fingerprintMessage(candidateTail) === fingerprintMessage(candidate)));
		const base = candidateWasPresent ? messages.slice(0, -1) : messages;
		if (base.length !== this.#lastCount) return;
		for (let index = 0; index < this.#lastCount; index++) {
			const delivered = this.#deliveredPrefix[index];
			const current = base[index];
			if (!delivered || !current) return;
			if (delivered.message !== current && delivered.fingerprint !== fingerprintMessage(current)) return;
			delivered.message = current;
		}
		const tail = candidateWasPresent ? candidateTail! : candidate;
		this.#deliveredPrefix.push({ message: tail, fingerprint: fingerprintMessage(tail) });
		this.#lastCount = base.length + 1;
		this.#latestMessages = [...base, tail];
	}

	/** Discard one failed/aborted final decision while preserving other evidence as held work. */
	discardFinal(traceId: string): void {
		if (!traceId) return;
		this.#discardedFinalTraceIds.add(traceId);
		let found = false;
		const active = this.#activeFinalTraceId === traceId;
		if (active) {
			// A retry may already have copied this active batch back into pending.
			// Remove that retry copy; the active drain owns backlog accounting and
			// will move all non-candidate evidence to held exactly once.
			this.#pending = this.#pending.filter(
				delta => delta.source !== "final" || delta.traceId !== traceId || delta.finalCandidate === undefined,
			);
			this.#iterationAbort?.abort("final advisor review discarded");
			if (this.#promptInFlight) {
				try {
					this.agent.abort("final advisor review discarded");
				} catch {}
			}
			this.#trace("review.abandoned", traceId, { source: "final", reason: "final-discarded" });
			this.#startedTraceIds.delete(traceId);
			this.#wakeWaitersForTraceId(traceId);
			return;
		}
		const strip = (delta: PendingDelta): PendingDelta | undefined => {
			if (delta.source !== "final" || delta.traceId !== traceId || !delta.finalCandidate) return delta;
			found = true;
			const rawMessages = delta.rawMessages.filter(message => message !== delta.finalCandidate);
			if (rawMessages.length === 0) return undefined;
			return {
				text: this.#formatRawDelta(rawMessages, true, false) ?? "",
				rawMessages,
				renderRevision: this.#renderRevision,
				turns: 1,
				wip: true,
				source: "turn",
			};
		};

		const remaining: PendingDelta[] = [];
		for (const delta of this.#pending) {
			const retained = strip(delta);
			if (retained === delta) {
				remaining.push(delta);
				continue;
			}
			this.#backlog = Math.max(0, this.#backlog - delta.turns);
			if (retained) this.#held.unshift(retained);
		}
		const collecting =
			this.#collecting &&
			(this.#drainingDeltas?.some(
				delta => delta.source === "final" && delta.traceId === traceId && delta.finalCandidate !== undefined,
			) ??
				false);
		this.#pending = remaining;
		const held: PendingDelta[] = [];
		for (const delta of this.#held) {
			const retained = strip(delta);
			if (retained) held.push(retained);
		}
		this.#held = held;
		found ||= collecting;
		if (found) {
			this.#trace("review.abandoned", traceId, { source: "final", reason: "final-discarded" });
			this.#startedTraceIds.delete(traceId);
			this.#wakeWaitersForTraceId(traceId);
		}
		if (!collecting) {
			this.#discardedFinalTraceIds.delete(traceId);
		}
	}

	/** Queue an observer-only message for the next ordinary review; it never moves the primary cursor. */
	observeMessage(message: AgentMessage): void {
		if (this.disposed || this.#quotaExhausted || this.#halted) return;
		const id = observedIrcId(message);
		const userKey = observedUserKey(message);
		if (id) {
			if (this.#observedIrcIds.has(id)) return;
			this.#observedIrcIds.add(id);
		} else if (userKey) {
			if (this.#observedUserKeys.has(userKey)) return;
			this.#observedUserKeys.add(userKey);
		} else if (this.#observedMessages.includes(message)) {
			return;
		}
		this.#observedMessages.push(message);
	}

	/** Queue a delayed release only when its transcript slot already crossed the cursor while withheld. */
	releaseWithheldMessageKey(key: string): boolean {
		const delivered = this.#withheldDeliveredMessages.get(key);
		if (!delivered) return false;
		this.#withheldDeliveredMessages.delete(key);
		this.observeMessage(delivered);
		return true;
	}

	/** Move an in-flight quarantine when persistence assigns the message's stable entry ID. */
	rekeyWithheldMessageKey(previous: string, current: string): void {
		if (previous === current) return;
		if (this.#latestWithheldMessageKeys.delete(previous)) this.#latestWithheldMessageKeys.add(current);
		const delivered = this.#withheldDeliveredMessages.get(previous);
		if (delivered) {
			this.#withheldDeliveredMessages.delete(previous);
			this.#withheldDeliveredMessages.set(current, delivered);
		}
	}

	/** Detach all observer and cross-batch dedup state for a replacement runtime. */
	releaseObservations(): AdvisorRuntimeObservations {
		const state: AdvisorRuntimeObservations = {
			messages: [...this.#observedMessages],
			ircIds: [...this.#observedIrcIds],
			userKeys: [...this.#observedUserKeys],
			renderedIrcToolCallIds: [...this.#renderedIrcToolCallIds],
		};
		this.#observedMessages = [];
		this.#observedIrcIds.clear();
		this.#observedUserKeys.clear();
		this.#renderedIrcToolCallIds.clear();
		return state;
	}

	/** Restore observer and cross-batch dedup state detached from a predecessor. */
	adoptObservations(state: AdvisorRuntimeObservations | undefined): void {
		if (this.disposed || this.#quotaExhausted || this.#halted || !state) return;
		for (const id of state.ircIds) this.#observedIrcIds.add(id);
		for (const key of state.userKeys) this.#observedUserKeys.add(key);
		for (const id of state.renderedIrcToolCallIds) this.#renderedIrcToolCallIds.add(id);
		for (const message of state.messages) {
			const id = observedIrcId(message);
			if (id) this.#observedIrcIds.add(id);
		}
		this.#observedMessages = [...state.messages, ...this.#observedMessages];
	}

	/**
	 * Send every held delta as one review without capturing a new boundary.
	 * Headless callers flush before draining, so a final yield the review
	 * cadence skipped is still reviewed before disposal.
	 */
	flushHeld(): void {
		if (this.disposed || this.#quotaExhausted || this.#halted) return;
		this.#dispatch(undefined);
	}

	/**
	 * Cancel every review of the work captured so far that has not judged it:
	 * queued, collecting, or in flight (its advisor turn is aborted and rolled
	 * back, so it emits nothing). `keepInFlight` spares the review in flight —
	 * the one whose verdict is being delivered. Cancelled deltas return to held,
	 * so the next dispatching boundary reviews them together with newer work.
	 * Returns whether a review was cancelled.
	 */
	supersede(keepInFlight = false): boolean {
		const inFlight = !keepInFlight && (this.#collecting || this.#promptInFlight !== undefined);
		if (!inFlight && this.#pending.length === 0) return false;
		this.#backlog = Math.max(0, this.#backlog - this.#pending.reduce((sum, delta) => sum + delta.turns, 0));
		this.#held = [
			...this.#pending.map(delta => ({ ...delta, turns: 1, overflowRecovery: undefined })),
			...this.#held,
		];
		this.#pending = [];
		if (inFlight) {
			this.#superseded = true;
			try {
				this.agent.abort("advisor review superseded");
			} catch {}
		}
		this.#notifyWaiters();
		return true;
	}

	/** Hold a superseded batch ahead of everything captured after it. */
	#holdSuperseded(
		text: string,
		rawMessages: AgentMessage[],
		turns: number,
		wip: boolean,
		source?: AdvisorUpdateSource,
		traceId?: string,
		finalCandidate?: AssistantMessage,
		includesPrecompact = false,
		traceIds?: readonly string[],
	): void {
		this.#superseded = false;
		this.#backlog = Math.max(0, this.#backlog - turns);
		this.#held.unshift({
			text,
			rawMessages: rawMessages.map(message => ({ ...message })),
			renderRevision: this.#renderRevision,
			turns: 1,
			wip,
			source,
			traceId,
			finalCandidate,
			includesPrecompact,
			traceIds,
		});
		this.#notifyWaiters();
	}

	#holdDiscardedFinal(
		traceId: string,
		candidate: AssistantMessage,
		rawMessages: AgentMessage[],
		turns: number,
		includesPrecompact = false,
		traceIds?: readonly string[],
	): void {
		this.#restoreSeenContextInFlight();
		const retained = rawMessages.filter(message => message !== candidate);
		this.#backlog = Math.max(0, this.#backlog - turns);
		if (retained.length > 0) {
			this.#held.unshift({
				text: this.#formatRawDelta(retained, true, false) ?? "",
				rawMessages: retained.map(message => ({ ...message })),
				renderRevision: this.#renderRevision,
				turns: 1,
				wip: true,
				source: "turn",
				includesPrecompact,
				traceIds,
			});
		}
		this.#activeFinalTraceId = undefined;
		this.#discardedFinalTraceIds.delete(traceId);
		this.#wakeWaitersForTraceId(traceId);
	}

	/**
	 * Detach captured-but-unsent updates so a replacement runtime reviews them
	 * ({@link adoptHeld}); `undefined` when the cadence holds nothing.
	 */
	releaseHeld(): AdvisorHeldUpdates | undefined {
		if (this.#held.length === 0) return undefined;
		const held: AdvisorHeldUpdates = { cursor: this.#lastCount, deltas: this.#held };
		this.#held = [];
		return held;
	}

	/**
	 * Resume at a replaced runtime's cursor with its held updates queued ahead
	 * of this runtime's next dispatch, instead of seeding past them.
	 */
	adoptHeld(
		held: AdvisorHeldUpdates,
		withheldMessageKeys: ReadonlySet<string> = this.#latestWithheldMessageKeys,
	): void {
		this.seedTo(held.cursor, withheldMessageKeys);
		this.#held = [...held.deltas];
	}

	/** Queue held deltas plus `latest` as ONE review: one backlog unit, however many updates it carries. */
	#dispatch(
		latest: PendingDelta | undefined,
		force?: { source: AdvisorUpdateSource; traceId?: string; wip: boolean },
	): void {
		const parts = latest ? [...this.#held, latest] : this.#held;
		this.#held = [];
		if (parts.length === 0) return;
		const last = parts.at(-1);
		const finalPart = parts.findLast(part => part.finalCandidate !== undefined);
		const includesPrecompact = parts.some(part => part.includesPrecompact) || force?.source === "precompact";
		const source =
			finalPart?.source ??
			(includesPrecompact ? "precompact" : undefined) ??
			latest?.source ??
			force?.source ??
			last?.source;
		const traceId = finalPart?.traceId ?? latest?.traceId ?? force?.traceId ?? last?.traceId;
		const wip = finalPart ? false : (latest?.wip ?? force?.wip ?? last?.wip ?? false);
		const traceIds = Array.from(
			new Set(parts.flatMap(part => part.traceIds ?? (part.traceId ? [part.traceId] : []))),
		);
		if (force?.traceId && !traceIds.includes(force.traceId)) traceIds.push(force.traceId);
		const queued: PendingDelta =
			parts.length === 1
				? {
						...parts[0]!,
						source,
						traceId,
						wip,
						finalCandidate: finalPart?.finalCandidate,
						includesPrecompact,
						traceIds,
					}
				: {
						text: parts.map(part => part.text).join("\n\n"),
						rawMessages: parts.flatMap(part => part.rawMessages),
						// Revisions only grow; the oldest part decides whether the drain re-renders.
						renderRevision: Math.min(...parts.map(part => part.renderRevision)),
						turns: 1,
						wip,
						source,
						traceId,
						finalCandidate: finalPart?.finalCandidate,
						includesPrecompact,
						traceIds,
					};
		this.#pending.push(queued);
		this.#backlog++;
		this.#notifyWaiters();
		void this.#drain();
	}

	/**
	 * Wait until the advisor backlog falls below `threshold`.
	 *
	 * Returns `false` when the deadline, abort signal, or a runtime failure releases
	 * the waiter before the requested backlog was drained. An omitted `maxMs` waits
	 * without a wall-clock deadline; abort, failure, and disposal still release it.
	 *
	 * By default a failing advisor turn releases the waiter at once, so the primary
	 * agent never parks on a broken advisor. `waitThroughRecovery` is for callers
	 * that must observe the outcome of that failure — a headless shutdown drain
	 * about to dispose the session: the waiter stays parked while the runtime
	 * retries or the host switches to a fallback model, and is released only by
	 * catch-up, the deadline, the signal, or a terminal stop (halt, quota pause,
	 * reset, session transition, dispose).
	 */
	waitForCatchup(
		maxMs: number | undefined,
		threshold: number,
		signal?: AbortSignal,
		options?: { waitThroughRecovery?: boolean; traceId?: string },
	): Promise<boolean> {
		const waitThroughRecovery = options?.waitThroughRecovery === true;
		if (!this.#parksCatchup(threshold, signal, waitThroughRecovery)) {
			const terminal =
				this.disposed ||
				this.#quotaExhausted ||
				this.#halted ||
				this.#sessionTransitionPaused ||
				signal?.aborted === true;
			const failed = this.#failing && (!waitThroughRecovery || this.#backlog < threshold);
			return Promise.resolve(!terminal && !failed && this.#backlog < threshold);
		}
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const finish = (caughtUp: boolean): void => {
			const idx = this.#waiters.indexOf(waiter);
			if (idx >= 0) this.#waiters.splice(idx, 1);
			if (waiter.timer !== undefined) {
				clearTimeout(waiter.timer);
				waiter.timer = undefined;
			}
			signal?.removeEventListener("abort", abort);
			resolve(caughtUp);
		};
		const abort = (): void => finish(false);
		const waiter: CatchupWaiter = { threshold, waitThroughRecovery, traceId: options?.traceId, finish };
		if (maxMs !== undefined) waiter.timer = setTimeout(abort, maxMs);
		this.#waiters.push(waiter);
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) {
			abort();
		}
		return promise;
	}

	/** Whether {@link waitForCatchup} with these arguments would park its caller instead of returning at once. */
	parksCatchup(threshold: number, signal?: AbortSignal): boolean {
		return this.#parksCatchup(threshold, signal, false);
	}

	#parksCatchup(threshold: number, signal: AbortSignal | undefined, waitThroughRecovery: boolean): boolean {
		return !(
			this.disposed ||
			signal?.aborted ||
			this.#backlog < threshold ||
			this.#quotaExhausted ||
			this.#halted ||
			// A paused runtime cannot drain until the transition resumes; release
			// every waiter, as `pauseForSessionTransition` does for existing ones.
			this.#sessionTransitionPaused ||
			// An advisor mid-failure/retry must NEVER gate the primary agent:
			// its backlog cannot drain until the retry cycle resolves, and the
			// primary would otherwise park for the full catch-up budget.
			(this.#failing && !waitThroughRecovery)
		);
	}

	dispose(): void {
		this.#iterationAbort?.abort("advisor disposed");
		this.disposed = true;
		this.#epoch++;
		this.#clearQuotaRecoveryWatcher();
		this.#pending = [];
		this.#held = [];
		this.#observedMessages = [];
		this.#observedIrcIds.clear();
		this.#renderedIrcToolCallIds.clear();
		this.#observedUserKeys.clear();
		this.#discardedFinalTraceIds.clear();
		this.#terminalCoalescedTraceIds.clear();
		this.#startedTraceIds.clear();
		this.#drainingDeltas = undefined;
		this.#backlog = 0;
		this.#consecutiveFailures = 0;
		this.#failureNotified = false;
		this.#advisorRegexSecretValues.clear();
		this.#wakeAllWaiters();
		try {
			this.agent.abort("advisor disposed");
		} catch {}
	}

	#clearSeenContext(): void {
		// Swap rather than clear(): onTurnEnd's render-failure rollback holds the
		// previous map by reference.
		this.#seenContext = new Map();
		this.#seenContextInFlight = undefined;
		this.#advisorRegexSecretValues.clear();
		this.#renderRevision++;
	}

	#clearAdvisorContextAtCurrentCursor(): void {
		this.#clearSeenContext();
		try {
			this.agent.reset();
		} catch {}
		try {
			this.agent.abort("advisor reset");
		} catch {}
	}

	#resetAdvisorContext(clearBacklog: boolean, wakeWaiters: boolean, reason?: string): void {
		if (reason) {
			logger.debug("advisor context reset", {
				reason,
				lastCount: this.#lastCount,
				pending: this.#pending.length,
				backlog: this.#backlog,
			});
		}
		this.#lastCount = 0;
		this.#deliveredPrefix = [];
		this.#withheldDeliveredMessages.clear();
		this.#pending = [];
		this.#held = [];
		this.#observedMessages = [];
		this.#observedIrcIds.clear();
		this.#renderedIrcToolCallIds.clear();
		this.#observedUserKeys.clear();
		this.#discardedFinalTraceIds.clear();
		this.#drainingDeltas = undefined;
		this.#consecutiveFailures = 0;
		this.#clearAdvisorContextAtCurrentCursor();
		if (clearBacklog) {
			this.#backlog = 0;
		}
		if (wakeWaiters) {
			this.#wakeAllWaiters();
		}
	}

	/**
	 * Account one completed 3-failure backlog-drop cycle. Repeated cycles (or a
	 * single permanent request rejection, e.g. "model not supported") hard-stop
	 * the runtime: in a shared daemon, unbounded advisor churn re-builds heavy
	 * context on every new delta and starves every hosted session's event loop.
	 * Only an explicit {@link reset} (config rebuild, /new, restart) resumes.
	 */
	#noteDroppedBacklog(error: unknown): void {
		this.#droppedBacklogs++;
		if (this.#droppedBacklogs < 3 && !isPermanentAdvisorError(error)) return;
		this.#halted = true;
		this.#pending = [];
		this.#held = [];
		this.#wakeAllWaiters();
		logger.warn("advisor halted after repeated failures; use /advisor or reload config to re-enable", {
			droppedBacklogs: this.#droppedBacklogs,
			err: String(error),
		});
	}

	/** Stop new advisor work and wait only for the active prompt's recorder-visible events. */
	pauseForSessionTransition(): Promise<void> {
		if (!this.#sessionTransitionPaused) {
			this.#sessionTransitionPaused = true;
			this.#wakeAllWaiters();
			this.#iterationAbort?.abort("advisor session transition");
			try {
				this.agent.abort("advisor session transition");
			} catch {}
		}
		return (
			this.#promptInFlight?.then(
				() => {},
				() => {},
			) ?? Promise.resolve()
		);
	}

	/** Continue queued work after a session transition rolls back or preserves the conversation. */
	resumeAfterSessionTransition(): void {
		if (!this.#sessionTransitionPaused) return;
		this.#sessionTransitionPaused = false;
		if (!this.#quotaExhausted && !this.#halted) void this.#drain();
	}

	#clearQuotaRecoveryWatcher(): void {
		const stop = this.#stopWatchingQuotaRecovery;
		this.#stopWatchingQuotaRecovery = undefined;
		stop?.();
	}

	#watchQuotaRecovery(epoch: number): void {
		this.#stopWatchingQuotaRecovery = this.host.watchQuotaRecovery?.(() => {
			// A host may signal during registration, while the failed drain still owns
			// the busy flag. Defer until the latch and watcher are fully installed.
			queueMicrotask(() => {
				if (this.disposed || this.#epoch !== epoch || !this.#quotaExhausted) return;
				this.#clearQuotaRecoveryWatcher();
				this.#quotaExhausted = false;
				void this.#drain();
			});
		});
	}

	/**
	 * Re-prime the advisor after a history rewrite (compaction, session
	 * switch/resume, branch). Clears the advisor's own (non-persisted) context
	 * and rewinds the cursor to 0 so the NEXT turn replays the full current —
	 * post-compaction — transcript, giving the advisor fresh context instead of
	 * leaving it blind to everything before the rewrite.
	 */
	reset(reason = "external"): void {
		// Step-1 observability (issue #7226): every re-prime logs its trigger so
		// live investigations can attribute full-transcript replays (cached_tokens
		// pinned at the instructions/tools boundary) to a concrete path instead of
		// inferring it from payload markers after the fact.
		this.#iterationAbort?.abort("advisor reset");
		this.#epoch++;
		this.#clearQuotaRecoveryWatcher();
		this.#sessionTransitionPaused = false;
		this.#quotaExhausted = false;
		this.#halted = false;
		// A re-primed advisor has not reviewed the (new) conversation yet — drop
		// the latch so the eye stays open until the first post-reset review, and
		// so an aborted prior drain cannot emit a stale advisor_yielded.
		this.#hasReviewed = false;
		this.#failing = false;
		this.#droppedBacklogs = 0;
		this.#consecutiveQuarantines = 0;
		this.#refusalModelsTried.clear();
		this.#failureNotified = false;
		this.#resetAdvisorContext(true, true, reason);
	}

	/**
	 * Seed the cursor to the current transcript length when the advisor is enabled
	 * mid-session. Prevents the next turn from replaying the entire history to the
	 * advisor (which would be expensive and likely stale).
	 */
	seedTo(count: number, withheldMessageKeys: ReadonlySet<string> = new Set()): void {
		const messages = this.host.snapshotMessages().slice(0, count);
		this.#latestWithheldMessageKeys = new Set(withheldMessageKeys);
		this.#withheldDeliveredMessages.clear();
		this.#lastCount = messages.length;
		this.#deliveredPrefix = messages.map(message => ({
			message,
			fingerprint: fingerprintMessage(message),
		}));
		for (const message of messages) {
			const key = primaryEvidenceKey(message);
			if (key !== undefined && this.#latestWithheldMessageKeys.has(key))
				this.#withheldDeliveredMessages.set(key, message);
		}
		this.#pending = [];
		this.#held = [];
		this.#backlog = 0;
		this.#consecutiveFailures = 0;
		this.#failing = false;
		this.#droppedBacklogs = 0;
		this.#failureNotified = false;
		this.#clearSeenContext();
		this.#wakeAllWaiters();
	}

	/**
	 * Re-align the delivered prefix with the primary transcript after an
	 * in-place rewrite the advisor's own context already covers (the primary's
	 * per-turn prune). Unlike {@link reset} nothing is cleared or replayed: the
	 * stored identities are refreshed, so the next delta's prefix check compares
	 * against the rewritten messages instead of stale pre-rewrite fingerprints.
	 *
	 * Positional: delivered slot i is re-pointed at current message i when the
	 * two render the same, or when current i is the same tool result elided in
	 * place (`prunedAt`). Delivered `eval-state-context` messages are skipped:
	 * every display-context rebuild re-appends a fresh one at the tail, so the
	 * old slot moving is not a rewrite (the fresh copy is delivered as new).
	 * All or nothing: if any slot fails to align, or the current transcript is
	 * shorter than the delivered prefix, nothing changes and the next delta's
	 * prefix check resets the advisor exactly as it would have without a rebase.
	 */
	rebaseDeliveredPrefix(reason: string): void {
		if (this.disposed) return;
		const all = this.host.snapshotMessages();
		const rebased: DeliveredMessage[] = [];
		const withheldDelivered = new Map<string, AgentMessage>();
		for (const delivered of this.#deliveredPrefix) {
			const message = delivered.message;
			if (isEvalStateContext(message)) continue;
			const current = all[rebased.length];
			if (current === undefined) return;
			const fingerprint = fingerprintMessage(current);
			const prunedInPlace =
				current.role === "toolResult" &&
				current.prunedAt !== undefined &&
				message.role === "toolResult" &&
				message.toolCallId === current.toolCallId;
			if (fingerprint === undefined || (fingerprint !== delivered.fingerprint && !prunedInPlace)) return;
			rebased.push({ message: current, fingerprint });
			const key = primaryEvidenceKey(current);
			if (key !== undefined && this.#latestWithheldMessageKeys.has(key)) withheldDelivered.set(key, current);
		}
		this.#deliveredPrefix = rebased;
		this.#withheldDeliveredMessages = withheldDelivered;
		this.#lastCount = rebased.length;
		// A quarantine re-prime replays `#latestMessages`; keep it on the rewritten
		// transcript so the replay does not resurrect pre-prune tool output.
		this.#latestMessages = all;
		logger.debug("advisor delivered prefix rebased", { reason, lastCount: this.#lastCount });
	}

	#syncModelIdentity(): void {
		const identity = this.host.getModelIdentity?.();
		if (identity === undefined || identity === this.#modelIdentity) return;
		this.#modelIdentity = identity;
		this.#includeThinking = this.#configuredIncludeThinking;
	}

	// Candidate 4 (multi-message split): render the Session update as MULTIPLE
	// user messages — one per source message — instead of one ever-growing user
	// message. Provider prompt caches are prefix-based: a single user message
	// whose text keeps growing invalidates the whole message on every turn, so
	// cache_read stays pinned at the instructions/tools boundary (observed
	// 14491 in production, 11066 in tests). Splitting into per-source user
	// messages lets the provider cache each appended message (verified
	// experimentally: cache_read 11066 → 11091 → 11112 vs pinned 11066).
	//
	/**
	 * Shared obfuscation side effects for BOTH render paths (single-block
	 * {@link #renderPreparedDelta} and multi-message
	 * {@link #formatRawDeltaMessageChunks}): collect regex secret values from
	 * primary-context custom messages, rendered markdown and native advisor history
	 * before scrubbing that history, then refresh pending placeholder prefixes.
	 * Returns whether new secret values were discovered.
	 * Idempotent when one drain calls it again for the same prepared list (the
	 * single-block fallback/requeue render): nothing new is discovered.
	 */
	#collectAdvisorSecrets(obfuscator: SecretObfuscator, delta: AgentMessage[], renderedMd: string): boolean {
		let discoveredNewRegexSecretValue = false;
		const addRegexValues = (text: string): void => {
			for (const secretValue of obfuscator.collectRegexSecretValuesForObfuscation(text) ?? []) {
				if (this.#advisorRegexSecretValues.has(secretValue)) continue;
				this.#advisorRegexSecretValues.add(secretValue);
				discoveredNewRegexSecretValue = true;
			}
		};
		const addTextualContent = (content: TextualContent): void => {
			if (typeof content === "string") {
				addRegexValues(content);
				return;
			}
			for (const block of content) {
				if (block.type === "text") addRegexValues(block.text);
			}
		};
		for (const message of delta) {
			if (
				message.role === "custom" &&
				PRIMARY_CONTEXT_CUSTOM_TYPES.has(message.customType) &&
				typeof message.content === "string"
			) {
				addRegexValues(message.content);
			}
			if (message.role === "toolResult") addTextualContent(message.content as TextualContent);
		}
		addRegexValues(renderedMd);
		discoveredNewRegexSecretValue =
			scrubAdvisorHistory(obfuscator, this.agent.state.messages, this.#advisorRegexSecretValues) ||
			discoveredNewRegexSecretValue;
		if (discoveredNewRegexSecretValue) {
			this.#refreshPendingSecretPrefixes(obfuscator);
		}
		return discoveredNewRegexSecretValue;
	}

	#refreshPendingSecretPrefixes(obfuscator: SecretObfuscator): void {
		const strip = (delta: PendingDelta): PendingDelta => ({
			...delta,
			text: obfuscator.stripUnsafeFriendlyPlaceholderPrefixes(delta.text, this.#advisorRegexSecretValues),
		});
		this.#pending = this.#pending.map(strip);
		this.#held = this.#held.map(strip);
	}

	/**
	 * Map primary-context custom messages through the obfuscator. Shared by
	 * both render paths so the byte-equivalence contract lives in one place.
	 */
	#obfuscatePrimaryContextMessages(obfuscator: SecretObfuscator, delta: AgentMessage[]): AgentMessage[] {
		return delta.map(message =>
			message.role === "custom" && PRIMARY_CONTEXT_CUSTOM_TYPES.has(message.customType)
				? obfuscateAdvisorMessage(obfuscator, message, this.#advisorRegexSecretValues)
				: message,
		);
	}

	// Each source message is rendered INDEPENDENTLY via
	// formatSessionHistoryMarkdown in chunked mode (shared toolResultIndex +
	// consumedToolCallIds over the WHOLE delta), so a toolCall finds its
	// toolResult across chunk boundaries and consecutive same-role collapsing
	// is preserved. Concatenating the chunk texts with the same separator the
	// old single-block render used yields byte-identical advisor context.
	// Each chunk is delivered as its own user AgentMessage via a SINGLE
	// Agent.prompt(AgentMessage[]) call, so the advisor model still runs ONCE
	// per update (no per-message assistant turns).
	#formatRawDeltaMessageChunks(
		preparedMessages: AgentMessage[],
		wip = false,
		includeThinking = this.#includeThinking,
	): AgentMessage[] | null {
		// Consumes the ALREADY-prepared view from #prepareBatch: advisor custom
		// messages are filtered and primary-context dedup is applied there, so
		// splitting here never double-folds or leaks hidden messages.
		const delta = preparedMessages;
		if (delta.length === 0) return null;

		const obfuscator = this.host.obfuscator;
		const secrets = obfuscator?.hasSecrets() ? obfuscator : undefined;
		// Side effects the pure renderer cannot own: collect secrets, scrub the
		// advisor's own history and refresh pending placeholder prefixes (shared
		// helper — see #collectAdvisorSecrets). This is the dispatch path's
		// collection site; the single-block text is rendered only on fallback or
		// requeue, where a repeat collection over the same list is idempotent.
		if (secrets) {
			const probeMd = formatSessionHistoryMarkdown(delta, { ...ADVISOR_RENDER_OPTIONS, includeThinking });
			this.#collectAdvisorSecrets(secrets, delta, probeMd);
		}

		// Message-level obfuscation mirrors the old #formatRawDelta path EXACTLY:
		// only primary-context custom messages are mapped (tool args, details.diff,
		// structured fields), because the old path's contract is whole-delta text
		// obfuscation as the final pass. Expanding to every role would mint
		// different placeholders and break byte-equivalence with the old render.
		const renderDelta = secrets ? this.#obfuscatePrimaryContextMessages(secrets, delta) : delta;

		return renderAdvisorDeltaChunks(renderDelta, {
			wip,
			includeThinking,
			obfuscator: secrets,
			advisorRegexSecretValues: this.#advisorRegexSecretValues,
			previouslyRenderedIrcToolCallIds: this.#renderedIrcToolCallIds,
		});
	}

	#formatRawDelta(rawMessages: AgentMessage[], wip = false, updateSeenContext = true): string | null {
		const delta = rawMessages
			.filter(message => !(message.role === "custom" && message.customType === "advisor"))
			.map(message =>
				updateSeenContext ? this.#dedupContextMessage(message) : this.#dedupContextMessageReadOnly(message),
			)
			.map(message => this.host.withImageDescriptions?.(message) ?? message);
		return this.#renderPreparedDelta(delta, wip);
	}

	/**
	 * Preview variant of #dedupContextMessage: returns the collapse decision
	 * WITHOUT advancing the live #seenContext map. Used by #renderDelta so the
	 * preview text does not make the batch's first real delivery look like a
	 * re-injection.
	 */
	#dedupContextMessageReadOnly(msg: AgentMessage): AgentMessage {
		if (msg.role !== "custom") return msg;
		if (!PRIMARY_CONTEXT_CUSTOM_TYPES.has(msg.customType)) return msg;
		if (typeof msg.content !== "string") return msg;
		const key = this.#contextMessageKey(msg);
		if (this.#seenContext.get(key) === msg.content) {
			return { ...msg, content: "(unchanged — still in effect)" };
		}
		return msg;
	}

	/**
	 * Render already-prepared (deduped + advisor-filtered) messages to the
	 * single-block Session update text. Does NOT dedup again — callers that
	 * prepared the list must pass it here directly, and callers that prepared
	 * via #prepareBatch get byte-identical batch text to what the multi-message
	 * split consumes.
	 */
	#renderPreparedDelta(
		preparedMessages: AgentMessage[],
		wip = false,
		includeThinking = this.#includeThinking,
	): string | null {
		const delta = preparedMessages;
		if (delta.length === 0) return null;
		const ircBodyOmissions = findAdvisorIrcBodyOmissions(delta, this.#renderedIrcToolCallIds);
		const obfuscator = this.host.obfuscator;
		let md = formatSessionHistoryMarkdown(delta, {
			...ADVISOR_RENDER_OPTIONS,
			includeThinking,
			previouslyRenderedIrcToolCallIds: this.#renderedIrcToolCallIds,
			precomputedIrcBodyOmissions: ircBodyOmissions,
		});
		if (!md.trim()) return null;
		if (obfuscator?.hasSecrets()) {
			this.#collectAdvisorSecrets(obfuscator, delta, md);
			md = formatSessionHistoryMarkdown(this.#obfuscatePrimaryContextMessages(obfuscator, delta), {
				...ADVISOR_RENDER_OPTIONS,
				includeThinking,
				previouslyRenderedIrcToolCallIds: this.#renderedIrcToolCallIds,
				precomputedIrcBodyOmissions: ircBodyOmissions,
				transformExpandedToolIO: secretToolIOTransform(obfuscator, this.#advisorRegexSecretValues),
			});
			md = obfuscator.obfuscate(md, this.#advisorRegexSecretValues);
		}
		// Candidate 3: keep the heading byte-identical between wip and final turns
		// and put the WIP marker at the END of the batch, so a wip/final flip
		// never changes the batch prefix. The provider prompt cache is
		// prefix-based; a heading that flips between turns re-prefills the whole
		// user message on every in-progress turn.
		const heading = "### Session update";
		const mdHead = `${heading}\n\n${md}`;
		if (!wip) return mdHead;
		return `${mdHead}\n\n---\n\n[in progress — more steps follow]`;
	}

	#renderDelta(
		messages?: AgentMessage[],
		wip = false,
		observedMessages: readonly AgentMessage[] = [],
		withheldMessageKeys?: ReadonlySet<string>,
	): Omit<PendingDelta, "turns" | "overflowRecovery"> | null {
		const all = messages ?? this.#latestMessages ?? this.host.snapshotMessages();
		let prefixChanged = all.length < this.#lastCount;
		for (let i = 0; !prefixChanged && i < this.#lastCount; i++) {
			const delivered = this.#deliveredPrefix[i];
			const current = all[i];
			if (delivered === undefined || current === undefined) {
				prefixChanged = true;
				break;
			}
			if (delivered.message === current) continue;
			const fingerprint = fingerprintMessage(current);
			if (
				delivered.fingerprint === undefined ||
				fingerprint === undefined ||
				delivered.fingerprint !== fingerprint
			) {
				prefixChanged = true;
				// Full replays are expensive (the whole transcript is re-sent and
				// the provider prompt cache re-prefills from the system prompt), so
				// record exactly which delivered message diverged and which
				// top-level fields changed — without this the trigger is invisible.
				try {
					const oldMsg: Record<string, unknown> = delivered.message as unknown as Record<string, unknown>;
					const newMsg: Record<string, unknown> = current as unknown as Record<string, unknown>;
					const differingFields: string[] = [];
					for (const key of new Set([...Object.keys(oldMsg), ...Object.keys(newMsg)])) {
						if (!Bun.deepEquals(oldMsg[key], newMsg[key])) differingFields.push(key);
					}
					logger.debug("advisor delivered prefix changed", { index: i, role: newMsg.role, differingFields });
				} catch {}
				break;
			}
			delivered.message = current;
		}
		if (prefixChanged) {
			this.#epoch++;
			logger.debug("advisor context reset", { reason: "delivered-prefix-changed", lastCount: this.#lastCount });
			this.#resetAdvisorContext(true, true);
			for (const message of observedMessages) {
				const id = observedIrcId(message);
				if (id) this.#observedIrcIds.add(id);
			}
		}
		const primaryDelta = all.slice(this.#lastCount);
		const activeWithheldKeys = withheldMessageKeys?.size ? withheldMessageKeys : undefined;
		const observedRefs = new Set(observedMessages);
		const renderedPrimary = primaryDelta.filter(message => {
			if (activeWithheldKeys) {
				const evidenceKey = primaryEvidenceKey(message);
				if (evidenceKey !== undefined && activeWithheldKeys.has(evidenceKey)) return false;
			}
			if (observedRefs.has(message)) return false;
			const id = observedIrcId(message);
			if (id && this.#observedIrcIds.has(id)) {
				this.#observedIrcIds.delete(id);
				return false;
			}
			const userKey = observedUserKey(message);
			if (userKey && this.#observedUserKeys.has(userKey)) {
				this.#observedUserKeys.delete(userKey);
				return false;
			}
			return true;
		});
		const appendedObserverIds = new Set<string>();
		const appendedObserverUserKeys = new Set<string>();
		const appendedObserverMessages = new Set<AgentMessage>();
		const uniqueObserved = observedMessages.filter(message => {
			if (appendedObserverMessages.has(message)) return false;
			appendedObserverMessages.add(message);
			const id = observedIrcId(message);
			if (id) {
				if (appendedObserverIds.has(id)) return false;
				appendedObserverIds.add(id);
				this.#observedIrcIds.delete(id);
			}
			const userKey = observedUserKey(message);
			if (userKey) {
				if (appendedObserverUserKeys.has(userKey)) return false;
				appendedObserverUserKeys.add(userKey);
				this.#observedUserKeys.delete(userKey);
			}
			return true;
		});
		const rawMessages = [...renderedPrimary, ...uniqueObserved];
		for (let i = this.#lastCount; i < all.length; i++) {
			const message = all[i];
			if (message === undefined) continue;
			this.#deliveredPrefix.push({ message, fingerprint: fingerprintMessage(message) });
			if (activeWithheldKeys) {
				const evidenceKey = primaryEvidenceKey(message);
				if (evidenceKey !== undefined && activeWithheldKeys.has(evidenceKey))
					this.#withheldDeliveredMessages.set(evidenceKey, message);
			}
		}
		this.#lastCount = all.length;
		// Preview render: do NOT advance #seenContext — the batch's real dedup
		// happens once in #prepareBatch. Advancing here would make the first
		// real delivery of a re-injected primary-context message collapse to
		// "(unchanged…)" (double-fold).
		const text = this.#formatRawDelta(rawMessages, wip, false);
		return text ? { text, rawMessages, renderRevision: this.#renderRevision, wip } : null;
	}

	/**
	 * Collapse a re-injected primary-context prompt (plan/goal mode rules, the
	 * approved plan) to a short marker when its body is byte-identical to the
	 * copy already shown to the advisor since the last re-prime. The primary
	 * re-injects these verbatim every turn; without this the advisor re-reads the
	 * full rules (~1k tokens) each turn. Returns a CLONE when collapsing — the
	 * input shares the live primary transcript and must never be mutated.
	 */
	#dedupContextMessage(msg: AgentMessage): AgentMessage {
		if (msg.role !== "custom") return msg;
		// Narrowed to CustomMessage: customType and content are properly typed.
		if (!PRIMARY_CONTEXT_CUSTOM_TYPES.has(msg.customType)) return msg;
		if (typeof msg.content !== "string") return msg;
		const key = this.#contextMessageKey(msg);
		if (this.#seenContext.get(key) === msg.content) {
			return { ...msg, content: "(unchanged — still in effect)" };
		}
		this.#seenContext.set(key, msg.content);
		return msg;
	}

	#contextMessageKey(msg: Extract<AgentMessage, { role: "custom" }>): string {
		if (msg.customType !== "context-update") return msg.customType;
		const details = msg.details;
		if (typeof details === "object" && details !== null && "key" in details && typeof details.key === "string") {
			return `${msg.customType}:${details.key}`;
		}
		return msg.customType;
	}

	#trace(event: string, traceId: string | undefined, details: { readonly [key: string]: AgentTraceValue }): void {
		if (!traceId || !this.host.trace) return;
		try {
			this.host.trace(event, traceId, details);
		} catch (err) {
			logger.debug("advisor trace event failed", { event, err: String(err) });
		}
	}

	#traceModel(): { provider: string; id: string } {
		const stateModel = this.agent.state.model;
		if (stateModel) return { provider: stateModel.provider, id: stateModel.id };
		const identity = this.host.getModelIdentity?.() ?? "unknown";
		const slash = identity.indexOf("/");
		return slash > 0
			? { provider: identity.slice(0, slash), id: identity.slice(slash + 1) }
			: { provider: "unknown", id: identity };
	}

	#traceVisibleOutput(messages: readonly AgentMessage[]): string | undefined {
		const parts: string[] = [];
		for (const message of messages) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type === "text" && block.text) parts.push(block.text);
				else if (block.type === "toolCall") parts.push(`[tool call: ${block.name} id=${block.id}]`);
			}
		}
		if (parts.length === 0) return undefined;
		const text = parts.join("\n");
		const obfuscator = this.host.obfuscator;
		return obfuscator?.hasSecrets() ? obfuscator.obfuscate(text, this.#advisorRegexSecretValues) : text;
	}

	#traceUsage(messages: readonly AgentMessage[]): { [key: string]: AgentTraceValue } {
		const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
		for (const message of messages) {
			if (message.role !== "assistant") continue;
			total.input += message.usage.input;
			total.output += message.usage.output;
			total.cacheRead += message.usage.cacheRead;
			total.cacheWrite += message.usage.cacheWrite;
			total.totalTokens += message.usage.totalTokens;
			total.cost += message.usage.cost.total;
		}
		const usage: { [key: string]: AgentTraceValue } = {
			input: total.input,
			output: total.output,
			cacheRead: total.cacheRead,
			cacheWrite: total.cacheWrite,
			totalTokens: total.totalTokens,
		};
		if (total.cost > 0) usage.cost = total.cost;
		return usage;
	}

	#traceCoalesced(traceIds: readonly string[], targetTraceId: string | undefined, source: AdvisorUpdateSource): void {
		if (!targetTraceId) return;
		for (const id of traceIds) {
			if (id === targetTraceId || this.#terminalCoalescedTraceIds.has(id)) continue;
			this.#terminalCoalescedTraceIds.add(id);
			this.#trace("review.coalesced", id, {
				targetTraceId,
				outcome: "coalesced",
				source,
				independentRequest: false,
				independentUsage: false,
			});
		}
	}

	#notifyWaiters(): void {
		for (let i = this.#waiters.length - 1; i >= 0; i--) {
			const w = this.#waiters[i];
			if (this.#backlog < w.threshold) {
				w.finish(true);
			}
		}
	}

	#wakeAllWaiters(): void {
		for (const w of Array.from(this.#waiters)) {
			w.finish(false);
		}
	}

	#wakeWaitersForTraceId(traceId: string): void {
		for (const waiter of Array.from(this.#waiters)) {
			if (waiter.traceId === traceId) waiter.finish(false);
		}
	}

	/**
	 * Release waiters that must not park on a failing advisor. Recovery-aware
	 * waiters stay parked: the failed batch is retried or recovered, and either
	 * outcome still reaches them through {@link #notifyWaiters} (drained or
	 * dropped batch) or {@link #wakeAllWaiters} (terminal stop).
	 */
	#releaseFailureWaiters(): void {
		for (const w of Array.from(this.#waiters)) {
			if (!w.waitThroughRecovery) w.finish(false);
		}
	}

	/**
	 * Drop the user batch + synthetic assistant-error turn `Agent.#runLoop`
	 * appended for a failed prompt so a retry replays a clean baseline and the
	 * dropped-after-3 path never leaks orphan failures into the next successful
	 * run. Prefers the agent's own `rollbackTo`; falls back to truncating
	 * `state.messages` for tests that hand-roll a minimal facade.
	 */
	#restoreSeenContextInFlight(): void {
		if (!this.#seenContextInFlight) return;
		this.#seenContext.clear();
		for (const [key, value] of this.#seenContextInFlight) this.#seenContext.set(key, value);
		this.#seenContextInFlight = undefined;
	}

	#rollbackFailedTurn(snapshot: number): void {
		// Restore the primary-context dedup map to its pre-batch state: the
		// failed turn never reached the advisor, so first-time context collapsed
		// to "(unchanged…)" by this batch's #prepareBatch must expand again on
		// the retry/requeue pass.
		this.#restoreSeenContextInFlight();
		const messages = this.agent.state.messages;
		if (messages.length <= snapshot) return;
		try {
			if (this.agent.rollbackTo) {
				this.agent.rollbackTo(snapshot);
				return;
			}
			messages.length = snapshot;
		} catch (err) {
			logger.debug("advisor rollback failed", { err: String(err) });
		}
	}

	#renderReviewContext(rawMessages: readonly AgentMessage[]): string {
		let context: string | undefined;
		try {
			context = this.host.reviewContext?.(rawMessages, [
				...this.#deliveredPrefix.map(entry => entry.message),
				...rawMessages,
			]);
		} catch (err) {
			logger.warn("advisor review context projection failed", { err: String(err) });
			return "";
		}
		if (!context?.trim()) return "";
		let rendered = context;
		const obfuscator = this.host.obfuscator;
		if (obfuscator?.hasSecrets()) {
			try {
				this.#collectAdvisorSecrets(obfuscator, [], rendered);
				rendered = obfuscator.obfuscate(rendered, this.#advisorRegexSecretValues);
			} catch (err) {
				logger.warn("advisor review context redaction failed", { err: String(err) });
				return "";
			}
		}
		return rendered;
	}

	#preparedMessagesWithReviewContext(
		rawMessages: AgentMessage[],
		contextText: string,
		finalCandidate?: AssistantMessage,
		includesPrecompact = false,
	): AgentMessage[] {
		const prepared = this.#prepareBatch(rawMessages);
		if (includesPrecompact) prepared.unshift(reviewContextMessage("Pre-compaction:"));
		if (finalCandidate) {
			const candidateIndex = prepared.findIndex(message => {
				if (message === finalCandidate) return true;
				const candidateFingerprint = fingerprintMessage(finalCandidate);
				return candidateFingerprint !== undefined && candidateFingerprint === fingerprintMessage(message);
			});
			const framing = [
				...(contextText ? [reviewContextMessage(contextText)] : []),
				reviewContextMessage("Unpublished final candidate:"),
			];
			prepared.splice(candidateIndex < 0 ? prepared.length : candidateIndex, 0, ...framing);
		} else if (contextText) {
			prepared.push(reviewContextMessage(contextText));
		}
		return prepared;
	}

	/**
	 * Collect the popped deltas into one batch, running `maintainContext` for
	 * correct token budgeting. Loops until the pending queue is stable (no new
	 * deltas arrived during a maintenance check) or the round cap is reached.
	 * Every `await` inside the loop has an epoch guard so a reset/dispose
	 * mid-await cannot leak a stale batch into the post-reset conversation.
	 *
	 * When maintenance requests recovery, only the advisor Agent/log is reset
	 * (at the current primary cursor) and the already-collected raw batch is
	 * re-rendered — older, already-delivered primary transcript is never
	 * replayed.
	 *
	 * The coalescing loop is capped at {@link MAX_COALESCE_ROUNDS} iterations so
	 * a pathologically fast primary combined with a slow `maintainContext` cannot
	 * stall dispatch indefinitely — any items still in `#pending` after the cap
	 * are left for the next drain iteration. Overflow-recovery batches skip
	 * coalescing entirely: they retry exactly the bounded batch that overflowed.
	 *
	 * Returns `null` when the epoch was invalidated — caller should `continue`.
	 */
	async #collectAndMaintainBatch(
		epoch: number,
		initial: PendingDelta[],
		recoveringOverflow: boolean,
		signal: AbortSignal,
	): Promise<{
		/** Coalesced preview text; the fallback when the prepared view renders nothing. */
		batchText: string;
		rawMessages: AgentMessage[];
		preparedMessages: AgentMessage[];
		finalTurns: number;
		wip: boolean;
		source?: AdvisorUpdateSource;
		traceId?: string;
		finalCandidate?: AssistantMessage;
		includesPrecompact: boolean;
		traceIds: readonly string[];
		resetContext: boolean;
	} | null> {
		let batchText = initial.map(b => b.text).join("\n\n");
		let rawMessages = initial.flatMap(b => b.rawMessages);
		let turns = initial.reduce((sum, b) => sum + b.turns, 0);
		let finalPart = initial.findLast(delta => delta.finalCandidate !== undefined);
		let includesPrecompact = initial.some(
			delta => delta.includesPrecompact === true || delta.source === "precompact",
		);
		let source = finalPart?.source ?? (includesPrecompact ? "precompact" : initial.at(-1)?.source);
		let traceId = finalPart?.traceId ?? initial.at(-1)?.traceId;
		let finalCandidate = finalPart?.finalCandidate;
		let wip = finalPart ? false : includesPrecompact ? true : (initial.at(-1)?.wip ?? false);
		const traceIds = new Set<string>(
			initial.flatMap(delta => delta.traceIds ?? (delta.traceId ? [delta.traceId] : [])),
		);
		let reviewContextText = "";

		for (let round = 0; round < MAX_COALESCE_ROUNDS; round++) {
			if (this.#sessionTransitionPaused) break;
			reviewContextText = this.#renderReviewContext(rawMessages);
			let maintainedBatchText = [batchText, reviewContextText].filter(Boolean).join("\n\n");
			if (this.host.maintainContext) {
				let shouldResetContext = false;
				try {
					shouldResetContext = await this.host.maintainContext(
						{ role: "user", content: maintainedBatchText, timestamp: Date.now() },
						signal,
					);
				} catch (err) {
					logger.debug("advisor context maintenance failed", { err: String(err) });
				}
				// Epoch guard — a reset/dispose during the maintainContext await
				// invalidates this batch.
				if (this.#epoch !== epoch) return null;
				// Maintenance can commit unseen native plaintext or a snapshot predating
				// concurrent collisions. Collect before scrubbing and refresh both queues
				// before another round can send history or the popped batch to compaction.
				const obfuscator = this.host.obfuscator;
				if (obfuscator?.hasSecrets()) {
					if (scrubAdvisorHistory(obfuscator, this.agent.state.messages, this.#advisorRegexSecretValues)) {
						this.#refreshPendingSecretPrefixes(obfuscator);
					}
					batchText = obfuscator.stripUnsafeFriendlyPlaceholderPrefixes(batchText, this.#advisorRegexSecretValues);
					reviewContextText = obfuscator.stripUnsafeFriendlyPlaceholderPrefixes(
						reviewContextText,
						this.#advisorRegexSecretValues,
					);
					maintainedBatchText = [batchText, reviewContextText].filter(Boolean).join("\n\n");
				}

				if (shouldResetContext) {
					// Once coalescing has begun (round > 0), deltas that arrived during
					// this await are part of the coalescing window: tally them so
					// finalTurns stays accurate for backlog accounting and their raw
					// messages join the bounded re-render. On the initial round the
					// popped batch stays bounded exactly as dispatched — later arrivals
					// remain queued and ship as their own subsequent batch.
					if (round > 0) {
						const lateItems = this.#pending.splice(0);
						initial.push(...lateItems);
						turns += lateItems.reduce((sum, b) => sum + b.turns, 0);
						if (lateItems.length > 0) {
							const lateFinal = lateItems.findLast(delta => delta.finalCandidate !== undefined);
							for (const delta of lateItems) {
								if (delta.includesPrecompact || delta.source === "precompact") includesPrecompact = true;
								for (const id of delta.traceIds ?? (delta.traceId ? [delta.traceId] : [])) traceIds.add(id);
							}
							if (lateFinal) {
								finalPart = lateFinal;
								source = lateFinal.source;
								traceId = lateFinal.traceId;
								finalCandidate = lateFinal.finalCandidate;
								wip = false;
							} else if (!finalCandidate) {
								const latest = lateItems.at(-1)!;
								source = includesPrecompact ? "precompact" : latest.source;
								traceId = latest.traceId;
								wip = includesPrecompact ? true : latest.wip;
							}
							batchText = [batchText, ...lateItems.map(delta => delta.text)].join("\n\n");
							rawMessages = rawMessages.concat(lateItems.flatMap(b => b.rawMessages));
							reviewContextText = this.#renderReviewContext(rawMessages);
							maintainedBatchText = [batchText, reviewContextText].filter(Boolean).join("\n\n");
						}
					}
					// Reset only the advisor Agent/log. The primary cursor, backlog,
					// waiters, latest snapshot, and epoch stay untouched. Re-render only
					// this already-popped raw batch so active plan/reference bodies are
					// restored without replaying any older primary transcript.
					logger.debug("advisor context reset", {
						reason: "context-maintenance",
						lastCount: this.#lastCount,
						pending: this.#pending.length,
						backlog: this.#backlog,
					});
					// A maintenance re-prime is not a recovery: the batch keeps its strikes, or a batch that
					// keeps failing and keeps triggering maintenance is retried without end instead of dropped.
					this.#clearAdvisorContextAtCurrentCursor();
					reviewContextText = this.#renderReviewContext(rawMessages);
					maintainedBatchText = [batchText, reviewContextText].filter(Boolean).join("\n\n");
					if (
						this.host.prepareImageDescriptions &&
						!(await this.#prepareImageDescriptions(rawMessages, epoch, signal))
					) {
						return null;
					}
					const preparedMessages = this.#preparedMessagesWithReviewContext(
						rawMessages,
						reviewContextText,
						finalCandidate,
						includesPrecompact,
					);
					return {
						batchText: maintainedBatchText,
						rawMessages,
						preparedMessages,
						finalTurns: turns,
						wip,
						source,
						traceId,
						finalCandidate,
						includesPrecompact,
						traceIds: [...traceIds],
						resetContext: true,
					};
				}
			}

			// Overflow-recovery batches retry exactly the bounded batch that
			// overflowed; pending updates stay queued behind them.
			if (recoveringOverflow) break;

			// On the final round stop here — any late arrivals would ship without
			// a subsequent maintainContext budget check. Leave them in #pending for
			// the next drain iteration where they will be properly budgeted.
			if (round === MAX_COALESCE_ROUNDS - 1) break;

			// Coalesce any deltas that arrived while we were awaiting maintenance.
			// If none arrived the batch is stable and we're done; otherwise merge,
			// update WIP state, and re-check the maintenance budget.
			const late = this.#pending.splice(0);
			if (late.length === 0) break;
			initial.push(...late);
			batchText = [batchText, ...late.map(b => b.text)].join("\n\n");
			rawMessages = rawMessages.concat(late.flatMap(b => b.rawMessages));
			turns += late.reduce((sum, b) => sum + b.turns, 0);
			const lateFinal = late.findLast(delta => delta.finalCandidate !== undefined);
			for (const delta of late) {
				if (delta.includesPrecompact || delta.source === "precompact") includesPrecompact = true;
				for (const id of delta.traceIds ?? (delta.traceId ? [delta.traceId] : [])) traceIds.add(id);
			}
			if (lateFinal) {
				finalPart = lateFinal;
				source = lateFinal.source;
				traceId = lateFinal.traceId;
				finalCandidate = lateFinal.finalCandidate;
				wip = false;
			} else if (!finalCandidate) {
				const latest = late.at(-1)!;
				source = includesPrecompact ? "precompact" : latest.source;
				traceId = latest.traceId;
				wip = includesPrecompact ? true : latest.wip;
			}
		}

		reviewContextText = this.#renderReviewContext(rawMessages);
		const completeBatchText = [batchText, reviewContextText].filter(Boolean).join("\n\n");
		// Prepare the deduped view AFTER coalescing (rawMessages is complete by
		// now): filters advisor custom messages and collapses re-injected
		// primary-context to "(unchanged…)". BOTH the single-block text and the
		// multi-message split derive from this exact list so they never diverge.
		if (this.host.prepareImageDescriptions && !(await this.#prepareImageDescriptions(rawMessages, epoch, signal))) {
			return null;
		}
		const preparedMessages = this.#preparedMessagesWithReviewContext(
			rawMessages,
			reviewContextText,
			finalCandidate,
			includesPrecompact,
		);
		return {
			batchText: completeBatchText,
			rawMessages,
			preparedMessages,
			finalTurns: turns,
			wip,
			source,
			traceId,
			finalCandidate,
			includesPrecompact,
			traceIds: [...traceIds],
			resetContext: false,
		};
	}

	/**
	 * The advisor reads history as text: describe the images its model cannot see before the batch is
	 * rendered. Resolves false when a reset or dispose during the wait invalidated the batch. Without the
	 * host hook there is nothing to wait for, so the drain keeps its synchronous timing.
	 */
	async #prepareImageDescriptions(rawMessages: AgentMessage[], epoch: number, signal: AbortSignal): Promise<boolean> {
		await this.host.prepareImageDescriptions?.(rawMessages, signal);
		return this.#epoch === epoch;
	}

	/**
	 * Single dedup pass shared by every batch finalization path (normal and
	 * context-reset). Filters advisor and context-update custom messages, then
	 * collapses re-injected primary-context to "(unchanged…)" via
	 * #dedupContextMessage. The multi-message split and the (lazily rendered)
	 * single-block batch text both consume this SAME prepared list, so the two
	 * views can never diverge.
	 */
	#prepareBatch(rawMessages: AgentMessage[]): AgentMessage[] {
		// Dedup against the LIVE #seenContext (populated by previous turns via
		// #renderDelta -> #formatRawDelta) so re-injected primary context that
		// was ALREADY shown collapses to "(unchanged…)", while a FIRST delivery
		// in this batch stays expanded. This pass advances the live map exactly
		// once per batch — #renderDelta's text is a preview and must not set it.
		// Snapshot the dedup map BEFORE this batch's first mutation so a failed
		// turn can restore it (see #rollbackFailedTurn). `??=` keeps the first
		// snapshot across coalescing re-prepares within one in-flight batch.
		this.#seenContextInFlight ??= [...this.#seenContext];
		return rawMessages
			.filter(
				message =>
					!(
						(message.role === "custom" &&
							(message.customType === "advisor" || message.customType === "context-update")) ||
						(message.role === "hookMessage" && message.customType === "context-update")
					),
			)
			.map(message => this.#dedupContextMessage(message))
			.map(message => this.host.withImageDescriptions?.(message) ?? message);
	}

	#terminalAssistantFailure(snapshot: number): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= snapshot; i--) {
			const message = messages[i];
			if (message.role === "assistant" && message.stopReason === "error") return message;
		}
		return undefined;
	}

	#notifyFailureOnce(error: unknown): void {
		if (this.#failureNotified) return;
		this.#failureNotified = true;
		try {
			this.host.notifyFailure?.(error);
		} catch (notifyErr) {
			logger.warn("advisor failure notification failed", { err: String(notifyErr) });
		}
	}
	#notifyTurnAbandoned(
		traceId?: string,
		source?: AdvisorUpdateSource,
		reason = "advisor-review-dropped",
		event: "review.failed" | "review.abandoned" = "review.failed",
	): void {
		this.#failing = true;
		this.#releaseFailureWaiters();
		this.#trace(event, traceId, { source: source ?? "turn", outcome: "dropped", reason });
		if (traceId) this.#startedTraceIds.delete(traceId);
		this.#wakeAllWaiters();
		try {
			this.host.onTurnAbandoned?.();
		} catch (err) {
			logger.debug("advisor onTurnAbandoned hook failed", { err: String(err) });
		}
	}

	async #drain(): Promise<void> {
		if (this.#busy || this.#sessionTransitionPaused) return;
		this.#busy = true;
		try {
			this.#syncModelIdentity();
			while (!this.disposed && !this.#sessionTransitionPaused && this.#pending.length) {
				this.#syncModelIdentity();
				let popped: PendingDelta[];
				if (this.#pending[0]?.overflowRecovery) {
					const recovery = this.#pending.shift();
					if (!recovery) continue;
					popped = [recovery];
				} else {
					popped = this.#pending.splice(0);
				}
				const iterationAbort = new AbortController();
				this.#iterationAbort = iterationAbort;
				const epoch = this.#epoch;
				for (const delta of popped) {
					if (delta.renderRevision === this.#renderRevision) continue;
					// Context maintenance estimates this preview before #prepareBatch makes
					// its final deduped render. Rebuild stale text against the new context
					// so the maintenance budget cannot undercount an expanded re-injection.
					delta.text = this.#formatRawDelta(delta.rawMessages, delta.wip, false) ?? delta.text;
					delta.renderRevision = this.#renderRevision;
				}
				const recoveringOverflow = popped.some(delta => delta.overflowRecovery === true);
				this.#superseded = false;
				this.#collecting = true;
				this.#drainingDeltas = popped;
				const result = await this.#collectAndMaintainBatch(
					epoch,
					popped,
					recoveringOverflow,
					iterationAbort.signal,
				);
				this.#collecting = false;

				// Epoch was invalidated during batch collection; restart the loop.
				if (result === null) {
					const finalDelta = popped.findLast(delta => delta.finalCandidate !== undefined);
					const traceId = finalDelta?.traceId ?? popped.at(-1)?.traceId;
					const source =
						finalDelta?.source ??
						(popped.some(delta => delta.includesPrecompact || delta.source === "precompact")
							? "precompact"
							: (popped.at(-1)?.source ?? "turn"));
					const traceIds = Array.from(
						new Set(popped.flatMap(delta => delta.traceIds ?? (delta.traceId ? [delta.traceId] : []))),
					);
					this.#traceCoalesced(traceIds, traceId, source);
					this.#trace("review.abandoned", traceId, {
						source,
						outcome: "cancelled",
						reason: "context-invalidated",
					});
					if (traceId) this.#startedTraceIds.delete(traceId);
					this.#drainingDeltas = undefined;
					continue;
				}
				const {
					batchText,
					rawMessages,
					preparedMessages,
					finalTurns,
					wip,
					includesPrecompact,
					traceIds,
					resetContext,
				} = result;
				const source = result.source ?? popped.at(-1)?.source ?? "turn";
				const traceId = result.traceId;
				const finalCandidate = result.finalCandidate;
				this.#traceCoalesced(traceIds, traceId, source);
				this.#activeFinalTraceId = finalCandidate && traceId ? traceId : undefined;
				if (finalCandidate && traceId && this.#discardedFinalTraceIds.has(traceId)) {
					this.#holdDiscardedFinal(traceId, finalCandidate, rawMessages, finalTurns, includesPrecompact, traceIds);
					this.#drainingDeltas = undefined;
					continue;
				}
				if (this.#sessionTransitionPaused) {
					this.#restoreSeenContextInFlight();
					this.#pending.unshift(...popped);
					this.#activeFinalTraceId = undefined;
					this.#drainingDeltas = undefined;
					continue;
				}
				if (this.#superseded) {
					this.#restoreSeenContextInFlight();
					this.#trace("review.abandoned", traceId, { source, outcome: "cancelled", reason: "superseded" });
					if (traceId) this.#startedTraceIds.delete(traceId);
					this.#holdSuperseded(
						batchText,
						rawMessages,
						finalTurns,
						wip,
						source,
						traceId,
						finalCandidate,
						includesPrecompact,
						traceIds,
					);
					this.#activeFinalTraceId = undefined;
					this.#drainingDeltas = undefined;
					continue;
				}
				// The single-block text is only needed when the multi-message split
				// cannot be used or a failed turn requeues the batch, so render it on
				// first use (with the thinking policy this batch was prepared under).
				const batchIncludeThinking = this.#includeThinking;
				let renderedBatch: string | null | undefined;
				const renderBatch = (): string | null => {
					if (renderedBatch === undefined) {
						renderedBatch =
							this.#renderPreparedDelta(preparedMessages, wip, batchIncludeThinking) ?? (batchText || null);
					}
					return renderedBatch;
				};

				// A non-empty preview is always a usable fallback, so only an empty one
				// forces the render to learn whether anything is deliverable.
				if (this.disposed || (!batchText && renderBatch() === null)) {
					this.#backlog = Math.max(0, this.#backlog - finalTurns);
					this.#trace("review.skipped", traceId, {
						source,
						reason: "empty-render",
						inputMessages: preparedMessages.length,
						backlog: this.#backlog,
					});
					this.#notifyWaiters();
					this.#drainingDeltas = undefined;
					continue;
				}
				const batch = (): string => renderBatch() ?? batchText;

				let success = false;
				// Capture the advisor's message count BEFORE the prompt so a failure can
				// roll back the user batch + synthetic assistant-error turn Agent.#runLoop
				// appends to internal state. Without this, a retry would replay the failed
				// batch on top of stale turns and the dropped-after-3 path would leak
				// orphan failures into the next successful run's context.
				const messageSnapshot = this.agent.state.messages.length;
				const contextWasFresh = resetContext || recoveringOverflow || messageSnapshot === 0;
				// Maintenance inside the prompt can rewrite the history before the
				// review; the agent then reports where the review now begins.
				this.#activeFinalTraceId = finalCandidate && traceId ? traceId : undefined;
				let prompted = false;
				let requestId: string | undefined;
				const reviewStart = (): number => (prompted ? this.agent.reviewStart?.() : undefined) ?? messageSnapshot;
				const holdDiscardedFinal = (): boolean => {
					if (!finalCandidate || !traceId || !this.#discardedFinalTraceIds.has(traceId)) return false;
					this.#holdDiscardedFinal(traceId, finalCandidate, rawMessages, finalTurns, includesPrecompact, traceIds);
					this.#drainingDeltas = undefined;
					return true;
				};
				try {
					// Candidate 4 (multi-message split): deliver the Session update as
					// multiple user messages so the provider prompt cache can
					// incrementally hit each appended message (cache_read grows with
					// the session instead of staying pinned at the instructions/tools
					// boundary). Falls back to the single-block string when the chunk
					// renderer cannot split (e.g. empty delta). The split is
					// byte-equivalent to the old single-block render (equivalence
					// tested), so the advisor sees identical context.
					const splitMessages = this.#formatRawDeltaMessageChunks(preparedMessages, wip, batchIncludeThinking);
					const renderedInput: string | AgentMessage[] = splitMessages ?? batch();
					if (traceId && !this.#startedTraceIds.has(traceId)) {
						this.#startedTraceIds.add(traceId);
						this.#trace("review.started", traceId, {
							source,
							inProgress: wip,
							inputMessages: preparedMessages.length,
						});
					}
					let promptInput = renderedInput;
					if (this.host.fitReview) {
						let fitted: string | AgentMessage[] | undefined;
						try {
							fitted = this.host.fitReview(renderedInput, traceId);
						} catch (fitErr) {
							logger.warn("advisor review input fitting failed", { err: String(fitErr) });
						}
						if (fitted === undefined) {
							const error = new Error("Advisor review input cannot fit the active model context");
							this.#notifyFailureOnce(error);
							this.#notifyTurnAbandoned(traceId, source, "review-input-does-not-fit");
							this.#clearSeenContext();
							this.#backlog = Math.max(0, this.#backlog - finalTurns);
							this.#notifyWaiters();
							this.#activeFinalTraceId = undefined;
							this.#drainingDeltas = undefined;
							continue;
						}
						promptInput = fitted;
					}
					this.host.beginAdvisorUpdate?.(wip, traceId);
					if (traceId) {
						requestId = `${traceId}:${++this.#requestSequence}`;
						const systemPrompt = this.agent.state.systemPrompt?.join("\n\n") ?? "";
						const obfuscator = this.host.obfuscator;
						const safeSystemPrompt = obfuscator?.hasSecrets()
							? obfuscator.obfuscate(systemPrompt, this.#advisorRegexSecretValues)
							: systemPrompt;
						this.#trace("model.request", traceId, {
							requestId,
							model: this.#traceModel(),
							systemPrompt: safeSystemPrompt,
							userPrompt: advisorPromptInputText(promptInput),
						});
					}
					const prompt = this.agent.prompt(promptInput);
					prompted = true;
					this.#promptInFlight = prompt;
					try {
						await prompt;
					} finally {
						if (this.#promptInFlight === prompt) this.#promptInFlight = undefined;
					}
					// Agent.#runLoop catches provider/stream failures internally and
					// resolves prompt() cleanly with stopReason: "error". Treat that
					// as a failed turn so endpoint rejections trip the retry path.
					if (this.#superseded) throw new Error("advisor review superseded");
					if (traceId && this.#discardedFinalTraceIds.has(traceId))
						throw new Error("final advisor review discarded");
					const promptError = this.agent.state.error;
					if (promptError) throw new Error(promptError);
					// A content-less stop is a deliberate silent review — the documented
					// verifier behavior ("prefer silence when the agent is on track") — and
					// completes the turn. Sessions can legitimately have nothing to advise
					// on for any number of consecutive turns, so silence is never warned
					// about (#5216 did, spamming "Advisor unavailable" at quiet models).
					const turnError = getAdvisorTurnError(this.agent.state.messages.slice(reviewStart()));
					if (turnError) throw turnError;
					if (requestId) {
						const responseMessages = this.agent.state.messages.slice(reviewStart());
						const visibleOutput = this.#traceVisibleOutput(responseMessages);
						this.#trace("model.response", traceId, {
							requestId,
							status: "succeeded",
							...(visibleOutput ? { visibleOutput } : {}),
							usage: this.#traceUsage(responseMessages),
						});
					}
					success = true;
					for (const id of collectRenderedAdvisorIrcToolCallIds(rawMessages)) {
						this.#renderedIrcToolCallIds.add(id);
					}
					this.#seenContextInFlight = undefined;
					this.#hasReviewed = true;
					this.#failing = false;
					this.#consecutiveFailures = 0;
					this.#failureNotified = false;
					this.#droppedBacklogs = 0;
					this.#consecutiveQuarantines = 0;
					this.#refusalModelsTried.clear();
					if (this.host.onTurnSuccess) {
						try {
							await raceWithSignal(Promise.resolve(this.host.onTurnSuccess()), iterationAbort.signal);
						} catch (hookErr) {
							logger.debug("advisor onTurnSuccess hook failed", { err: String(hookErr) });
						}
					}
					if (finalCandidate && traceId && this.#discardedFinalTraceIds.has(traceId)) {
						this.#holdDiscardedFinal(
							traceId,
							finalCandidate,
							rawMessages,
							finalTurns,
							includesPrecompact,
							traceIds,
						);
						this.#drainingDeltas = undefined;
						continue;
					}
					this.#trace("review.succeeded", traceId, {
						source,
						outcome: "completed",
						silent: this.#traceVisibleOutput(this.agent.state.messages.slice(reviewStart())) === undefined,
					});
					if (traceId) this.#startedTraceIds.delete(traceId);
				} catch (err) {
					const finalDiscarded = Boolean(traceId && this.#discardedFinalTraceIds.has(traceId) && finalCandidate);
					if (requestId) {
						const failedMessages = this.agent.state.messages.slice(reviewStart());
						const visibleOutput = this.#traceVisibleOutput(failedMessages);
						this.#trace("model.response", traceId, {
							requestId,
							status:
								finalDiscarded || this.#superseded || this.#sessionTransitionPaused ? "abandoned" : "failed",
							...(visibleOutput ? { visibleOutput } : {}),
							usage: this.#traceUsage(failedMessages),
						});
					}
					if (finalDiscarded && traceId && finalCandidate) {
						this.#rollbackFailedTurn(reviewStart());
						this.#holdDiscardedFinal(
							traceId,
							finalCandidate,
							rawMessages,
							finalTurns,
							includesPrecompact,
							traceIds,
						);
						this.#drainingDeltas = undefined;
						continue;
					}
					if (this.#sessionTransitionPaused) {
						this.#rollbackFailedTurn(reviewStart());
						this.#pending.unshift(...popped);
						continue;
					}
					if (this.#superseded) {
						this.#rollbackFailedTurn(reviewStart());
						this.#trace("review.abandoned", traceId, { source, outcome: "cancelled", reason: "superseded" });
						if (traceId) this.#startedTraceIds.delete(traceId);
						this.#holdSuperseded(
							batchText,
							rawMessages,
							finalTurns,
							wip,
							source,
							traceId,
							finalCandidate,
							includesPrecompact,
							traceIds,
						);
						this.#activeFinalTraceId = undefined;
						this.#drainingDeltas = undefined;
						continue;
					}
					// reset()/dispose() aborts the in-flight prompt; treat it as a
					// reset, not a transient failure — drop the stale batch.
					if (this.#epoch !== epoch) continue;
					// Release any parked primary-agent waiters IMMEDIATELY — before
					// the async onTurnError hook or any retry sleep — and refuse new
					// parks until a turn succeeds. A failing advisor must never hold
					// the primary on the catch-up gate. Recovery-aware waiters (the
					// headless shutdown drain) stay parked so disposal cannot abort
					// the fallback switch below.
					this.#failing = true;
					this.#releaseFailureWaiters();
					const failedStart = reviewStart();
					const failedMessages = this.agent.state.messages.slice(failedStart);
					const terminalFailure = this.#terminalAssistantFailure(failedStart);
					const rawErrorId = AIError.classify(err);
					const terminalFailureId =
						terminalFailure === undefined ? undefined : AIError.classifyMessage(terminalFailure);
					const classifierRefusal =
						(terminalFailure !== undefined && isClassifierRefusal(terminalFailure)) ||
						(!AIError.is(rawErrorId, AIError.Flag.AccountPolicy) &&
							AIError.is(rawErrorId, AIError.Flag.ContentBlocked));
					const contextOverflow =
						(terminalFailureId !== undefined && AIError.is(terminalFailureId, AIError.Flag.ContextOverflow)) ||
						AIError.is(rawErrorId, AIError.Flag.ContextOverflow);
					// A terminal provider failure that is neither retriable nor an
					// overflow (e.g. a blocked prompt) will fail identically on every
					// retry — classify it before rollback so the batch is dropped after
					// one attempt instead of burning the 3-attempt budget (#5468).
					const terminalFailureRetriable =
						terminalFailureId === undefined ||
						AIError.retriable(terminalFailureId) ||
						AIError.is(terminalFailureId, AIError.Flag.ContextOverflow);
					this.#rollbackFailedTurn(failedStart);
					logger.debug("advisor turn failed", { err: String(err) });
					if (classifierRefusal) {
						// Stripping only recovers when it changes what was sent: a batch
						// without primary reasoning would be resent byte-for-byte and
						// refused again, so it goes straight to the model fallback.
						const strippingChangesBatch =
							this.#includeThinking && this.#renderPreparedDelta(preparedMessages, wip, false) !== renderBatch();
						this.#includeThinking = false;
						if (strippingChangesBatch) {
							// Do NOT advance #seenContext here: the requeued batch is
							// re-deduped by #prepareBatch on the next drain, so a mutation
							// now would double-fold first-time primary context into
							// "(unchanged — still in effect)" on the retry.
							const strippedBatch = this.#formatRawDelta(rawMessages, wip, false);
							if (strippedBatch) {
								this.#pending.unshift({
									text: strippedBatch,
									rawMessages,
									renderRevision: this.#renderRevision,
									turns: finalTurns,
									wip,
									source,
									traceId,
									finalCandidate,
									includesPrecompact,
									traceIds,
									overflowRecovery: recoveringOverflow || undefined,
								});
								logger.debug("advisor refusal recovered by stripping primary reasoning");
								continue;
							}
						}
						// A refusal that outlives the strip is this model's policy call, not
						// a malformed request, so hand it to the host's model fallback before
						// declaring the advisor dead. The cascade walks the chain to
						// exhaustion (the host returns false once candidates run out); the
						// tried-set only stops a cyclic chain from revisiting a model. The
						// primary turn-recovery path already allows fallback on refusals.
						const refusalModel = this.host.getModelIdentity?.() ?? this.#modelIdentity ?? "";
						let refusalRecovered = false;
						try {
							if (!this.#refusalModelsTried.has(refusalModel)) {
								this.#refusalModelsTried.add(refusalModel);
								refusalRecovered =
									(await raceWithSignal(
										Promise.resolve(this.host.onTurnError?.(err, failedMessages, iterationAbort.signal)),
										iterationAbort.signal,
									)) === true;
							} else {
								logger.debug("advisor refusal chain exhausted", { model: refusalModel });
							}
						} catch (hookErr) {
							logger.debug("advisor onTurnError hook failed after refusal", { err: String(hookErr) });
						}
						if (this.#epoch !== epoch) continue;
						if (holdDiscardedFinal()) continue;
						if (this.#sessionTransitionPaused) {
							this.#pending.unshift(...popped);
							continue;
						}
						if (refusalRecovered) {
							this.#consecutiveFailures = 0;
							this.#failureNotified = false;
							this.#pending.unshift({
								text: batch(),
								rawMessages,
								renderRevision: this.#renderRevision,
								turns: finalTurns,
								wip,
								source,
								traceId,
								finalCandidate,
								includesPrecompact,
								traceIds,
								overflowRecovery: recoveringOverflow || undefined,
							});
							logger.debug("advisor refusal recovered by model fallback");
							continue;
						}
						// The batch is terminal, so the next primary update is a new
						// refusal cascade and must be allowed to try the chain again.
						this.#refusalModelsTried.clear();
						this.#notifyFailureOnce(err);
						this.#notifyTurnAbandoned(traceId, source, "refusal-fallback-exhausted");
						this.#clearSeenContext();
						this.#backlog = Math.max(0, this.#backlog - finalTurns);
						this.#notifyWaiters();
						continue;
					}
					let recovered = false;
					try {
						recovered =
							(await raceWithSignal(
								Promise.resolve(this.host.onTurnError?.(err, failedMessages, iterationAbort.signal)),
								iterationAbort.signal,
							)) === true;
					} catch (hookErr) {
						logger.debug("advisor onTurnError hook failed", { err: String(hookErr) });
					}
					if (holdDiscardedFinal()) continue;
					if (this.#sessionTransitionPaused) {
						this.#pending.unshift(...popped);
						continue;
					}
					if (err instanceof AdvisorOutputQuarantinedError) {
						// A quarantine discards the advisor's whole turn before dispatch, so
						// its advice never reaches the primary. One re-prime is allowed to
						// recover a one-off hallucination silently; a persistent quarantine
						// loop is a supervision gap the user must see in the main UI — not an
						// unbounded silent retry. Surface it (deduped by #notifyFailureOnce)
						// and drop the batch to break the loop (issue #6661).
						this.#consecutiveQuarantines++;
						if (this.#consecutiveQuarantines >= MAX_QUARANTINE_RETRIES) {
							this.#notifyFailureOnce(err);
							this.#consecutiveQuarantines = 0;
							this.#notifyTurnAbandoned(traceId, source, "output-quarantined");
							this.#resetAdvisorContext(true, true, "quarantine-retry-exhausted");
							continue;
						}
						const rePrime = this.#pending.length > 0 || finalCandidate ? this.#latestMessages : undefined;
						const latestPending = this.#pending.at(-1);
						const lateFinal = this.#pending.findLast(delta => delta.finalCandidate !== undefined);
						const rePrimeCandidate = lateFinal?.finalCandidate ?? finalCandidate;
						const rePrimeTraceId =
							lateFinal?.traceId ?? (finalCandidate ? traceId : (latestPending?.traceId ?? traceId));
						const rePrimeIncludesPrecompact =
							includesPrecompact ||
							this.#pending.some(delta => delta.includesPrecompact === true || delta.source === "precompact");
						const rePrimeSource = rePrimeCandidate
							? "final"
							: rePrimeIncludesPrecompact
								? "precompact"
								: (latestPending?.source ?? source);
						const rePrimeTraceIds = Array.from(
							new Set([
								...traceIds,
								...this.#pending.flatMap(delta => delta.traceIds ?? (delta.traceId ? [delta.traceId] : [])),
							]),
						);
						// Wake catchup waiters only when nothing is re-primed; otherwise the
						// re-primed turn restores the backlog and waiters resolve on its completion.
						this.#resetAdvisorContext(true, !rePrime, "quarantine-recovery");
						if (rePrime && rePrimeCandidate) {
							this.onTurnEnd([...rePrime, rePrimeCandidate], {
								source: "final",
								traceId: rePrimeTraceId,
								traceIds: rePrimeTraceIds,
								includesPrecompact: rePrimeIncludesPrecompact,
								withheldMessageKeys: this.#latestWithheldMessageKeys,
							});
						} else if (rePrime) {
							this.onTurnEnd(rePrime, {
								source: rePrimeSource,
								traceId: rePrimeTraceId,
								traceIds: rePrimeTraceIds,
								includesPrecompact: rePrimeIncludesPrecompact,
								withheldMessageKeys: this.#latestWithheldMessageKeys,
							});
						} else {
							this.#notifyTurnAbandoned(traceId, source, "output-quarantined");
						}
						continue;
					}
					// Epoch guard after the async error hook.
					if (this.#epoch !== epoch) continue;
					if (recovered) {
						this.#consecutiveFailures = 0;
						this.#failureNotified = false;
						this.#pending.unshift({
							text: batch(),
							rawMessages,
							renderRevision: this.#renderRevision,
							turns: finalTurns,
							wip,
							source,
							traceId,
							finalCandidate,
							includesPrecompact,
							traceIds,
							overflowRecovery: recoveringOverflow || undefined,
						});
						continue;
					}
					if (AIError.isUsageLimit(err)) {
						// Host recovery declined. Keep the failed review queued without
						// spending more retries until a credential can serve it.
						logger.warn("advisor quota exhausted", { err: String(err) });
						this.#quotaExhausted = true;
						this.#consecutiveFailures = 0;
						this.#failureNotified = false;
						// Rollback restored the pre-turn dedup state. Preserve it and the
						// advisor transcript for the retry, just as for immediate recovery.
						this.#pending.unshift({
							text: batch(),
							rawMessages,
							renderRevision: this.#renderRevision,
							turns: finalTurns,
							wip,
							source,
							traceId,
							finalCandidate,
							includesPrecompact,
							traceIds,
							overflowRecovery: recoveringOverflow || undefined,
						});
						this.#wakeAllWaiters();
						try {
							this.#watchQuotaRecovery(epoch);
						} catch (watchErr) {
							logger.warn("advisor quota recovery watcher failed", { err: String(watchErr) });
						}
						try {
							this.host.notifyQuotaExhausted?.();
						} catch (notifyErr) {
							logger.warn("advisor quota notification failed", { err: String(notifyErr) });
						}
						break;
					}
					if (!terminalFailureRetriable) {
						logger.warn("advisor terminal failure is non-retriable; dropping bounded batch");
						this.#notifyFailureOnce(err);
						this.#notifyTurnAbandoned(traceId, source, "non-retriable-provider-error");
						this.#consecutiveFailures = 0;
						// The dropped batch may carry primary-context we never delivered; drop
						// the seen-state too so queued raw deltas re-expand before delivery.
						this.#clearSeenContext();
						this.#noteDroppedBacklog(err);
						success = true;
					} else if (contextOverflow) {
						this.#consecutiveFailures = 0;
						this.#clearAdvisorContextAtCurrentCursor();
						if (contextWasFresh) {
							// The bounded update cannot fit even with no advisor history. Drop
							// only this batch after its one fresh-context retry; pending and later
							// deltas remain eligible so one oversized update cannot disable the advisor.
							logger.warn("advisor update overflowed a fresh context; dropping bounded batch");
							this.#notifyFailureOnce(err);
							this.#notifyTurnAbandoned(traceId, source, "fresh-context-overflow");
							success = true;
						} else {
							// Retry once against the fresh advisor context, using only the same
							// bounded raw batch. Pending updates remain queued behind it.
							// Same double-fold guard as the refusal branch: #prepareBatch
							// re-dedups on retry, so this preview render must not mutate
							// #seenContext.
							const recoveryBatch = this.#formatRawDelta(rawMessages, wip, false) ?? batch();
							this.#pending.unshift({
								text: recoveryBatch,
								rawMessages,
								renderRevision: this.#renderRevision,
								turns: finalTurns,
								wip,
								source,
								traceId,
								finalCandidate,
								includesPrecompact,
								traceIds,
								overflowRecovery: true,
							});
							logger.debug("advisor context overflow recovered at current primary cursor");
						}
					} else {
						this.#consecutiveFailures++;
						if (this.#consecutiveFailures >= 3) {
							logger.warn("advisor failed consecutively 3 times; dropping backlog to prevent stall");
							this.#notifyFailureOnce(err);
							this.#notifyTurnAbandoned(traceId, source, "retry-budget-exhausted");
							this.#consecutiveFailures = 0;
							// The dropped batch may carry primary-context we never delivered; drop
							// the seen-state too so queued raw deltas re-expand before delivery.
							this.#clearSeenContext();
							this.#noteDroppedBacklog(err);
							success = true;
						} else {
							this.#pending.unshift({
								text: batch(),
								rawMessages,
								renderRevision: this.#renderRevision,
								turns: finalTurns,
								wip,
								source,
								traceId,
								finalCandidate,
								includesPrecompact,
								traceIds,
								overflowRecovery: recoveringOverflow || undefined,
							});
							const retryDelayMs = this.#retryDelayFor(
								this.#consecutiveFailures,
								`${err instanceof Error ? err.message : String(err)} ${terminalFailure?.errorMessage ?? ""}`,
							);
							if (retryDelayMs <= 0) {
								await Bun.sleep(0);
							} else {
								try {
									await raceWithSignal(Bun.sleep(retryDelayMs), iterationAbort.signal);
								} catch (sleepError) {
									if (!iterationAbort.signal.aborted) throw sleepError;
								}
							}
							if (holdDiscardedFinal()) continue;
						}
					}
				}

				if (success && this.#epoch === epoch) {
					this.#backlog = Math.max(0, this.#backlog - finalTurns);
					this.#notifyWaiters();
					if (finalCandidate && this.#activeFinalTraceId === traceId) this.#activeFinalTraceId = undefined;
				}
			}
		} finally {
			this.#iterationAbort = undefined;
			this.#busy = false;
			this.#collecting = false;
			this.#drainingDeltas = undefined;
			this.#activeFinalTraceId = undefined;
			// Notify on EVERY path that lands the runtime in the yielded state —
			// not just an empty backlog. The quota branch requeues the failed
			// batch (backlog/pending stay non-empty) yet `yielded` is true via
			// the quota latch, and the eye must close without waiting for an
			// unrelated repaint. Same for halt.
			if (!this.disposed && this.yielded) {
				try {
					this.host.notifyIdle?.();
				} catch (err) {
					logger.debug("advisor idle notification failed", { err: String(err) });
				}
			}
		}
	}
}

/** Mirrors turn recovery's refusal classification without treating account eligibility as a model refusal. */
export function isClassifierRefusal(message: AssistantMessage): boolean {
	if (message.stopReason !== "error") return false;
	const id = AIError.classifyMessage(message);
	if (AIError.is(id, AIError.Flag.AccountPolicy)) return false;
	const stopType = message.stopDetails?.type;
	if (stopType === "refusal" || stopType === "sensitive") return true;
	return AIError.is(id, AIError.Flag.ContentBlocked);
}

/**
 * The only malformed advisor turn shape: the prompt resolved but produced no
 * assistant response at all. Everything an assistant message carries — advice,
 * reasoning, or deliberate silence (empty `stop`) — is a completed review.
 */
function getAdvisorTurnError(messages: readonly AgentMessage[]): Error | undefined {
	if (messages.length === 0) return undefined;
	if (messages.some(message => message.role === "assistant")) return undefined;
	return new Error("Advisor turn ended without an assistant response");
}

type TextualContent = string | readonly UserContentBlock[];

function obfuscateTextualContent(
	obfuscator: SecretObfuscator,
	content: TextualContent,
	sharedRegexSecretValues: ReadonlySet<string>,
): TextualContent {
	if (typeof content === "string") return obfuscator.obfuscate(content, sharedRegexSecretValues);
	return obfuscateTextBlocks(obfuscator, content, sharedRegexSecretValues);
}

function obfuscateAssistantMessage(
	obfuscator: SecretObfuscator,
	message: AssistantMessage,
	sharedRegexSecretValues: ReadonlySet<string>,
): AssistantMessage {
	let changed = false;
	// A rewritten thinking block or argument also voids the turn's chat-completions
	// `reasoning_details` envelope, which holds the raw text and call signatures.
	let replayStateChanged = false;
	const content = message.content.map((block): AssistantMessage["content"][number] => {
		if (block.type === "text") {
			const text = obfuscator.obfuscate(block.text, sharedRegexSecretValues);
			if (text === block.text) return block;
			changed = true;
			return { ...block, text };
		}
		if (block.type === "thinking") {
			const thinking = obfuscator.obfuscate(block.thinking, sharedRegexSecretValues);
			if (thinking === block.thinking) return block;
			changed = true;
			replayStateChanged = true;
			return { ...block, thinking, thinkingSignature: undefined };
		}
		if (block.type === "toolCall") {
			const args = obfuscateToolArguments(obfuscator, block.arguments, sharedRegexSecretValues);
			if (args === block.arguments) return block;
			changed = true;
			replayStateChanged = true;
			return { ...block, arguments: args, thoughtSignature: undefined };
		}
		return block;
	});
	if (!changed) return message;
	return { ...message, content: replayStateChanged ? dropReasoningDetailsEnvelopes(content) : content };
}

function obfuscateDetails(
	obfuscator: SecretObfuscator,
	details: Record<string, unknown> | undefined,
	sharedRegexSecretValues: ReadonlySet<string>,
): Record<string, unknown> | undefined {
	if (!details) return details;
	// Walk strings at every depth: `customOneLiner` renders nested fields
	// (e.g. `async-result` reads `details.jobs[].label`/`jobId`), so a shallow
	// pass leaks any secret a background job's label happens to contain.
	return obfuscateToolArguments(obfuscator, details, sharedRegexSecretValues);
}

function obfuscateAdvisorMessage(
	obfuscator: SecretObfuscator,
	message: AgentMessage,
	sharedRegexSecretValues: ReadonlySet<string>,
): AgentMessage {
	switch (message.role) {
		case "user":
		case "developer": {
			const content = obfuscateTextualContent(
				obfuscator,
				message.content as TextualContent,
				sharedRegexSecretValues,
			);
			return content === message.content ? message : ({ ...(message as object), content } as AgentMessage);
		}
		case "toolResult": {
			const msg = message as AgentMessage & {
				content: TextualContent;
				details?: Record<string, unknown>;
				isError?: boolean;
			};
			const content = obfuscateTextualContent(obfuscator, msg.content, sharedRegexSecretValues);
			let details = msg.details;
			if (typeof details?.diff === "string") {
				const diff = obfuscator.obfuscate(details.diff, sharedRegexSecretValues);
				if (diff !== details.diff) details = { ...details, diff };
			}
			if (content === msg.content && details === msg.details) return message;
			return { ...(message as object), content, details } as AgentMessage;
		}
		case "assistant":
			return obfuscateAssistantMessage(
				obfuscator,
				message as AssistantMessage,
				sharedRegexSecretValues,
			) as AgentMessage;
		case "custom":
		case "hookMessage": {
			if (!formatSessionHistoryMarkdown([message], { expandPrimaryContext: true }).trim()) return message;
			const msg = message as AgentMessage & {
				content: TextualContent;
				details?: Record<string, unknown>;
			};
			const content = obfuscateTextualContent(obfuscator, msg.content, sharedRegexSecretValues);
			const details = obfuscateDetails(obfuscator, msg.details, sharedRegexSecretValues);
			if (content === msg.content && details === msg.details) return message;
			return { ...(message as object), content, details } as AgentMessage;
		}
		case "bashExecution": {
			const msg = message as AgentMessage & { command: string };
			const command = formatExecutionSourcePreview(
				msg.command,
				secretToolIOTransform(obfuscator, sharedRegexSecretValues),
			);
			return command === msg.command ? message : ({ ...(message as object), command } as AgentMessage);
		}
		case "pythonExecution": {
			const msg = message as AgentMessage & { code: string };
			const code = formatExecutionSourcePreview(
				msg.code,
				secretToolIOTransform(obfuscator, sharedRegexSecretValues),
			);
			return code === msg.code ? message : ({ ...(message as object), code } as AgentMessage);
		}
		case "branchSummary": {
			const msg = message as AgentMessage & { summary: string };
			const summary = obfuscator.obfuscate(msg.summary, sharedRegexSecretValues);
			return summary === msg.summary ? message : ({ ...(message as object), summary } as AgentMessage);
		}
		case "compactionSummary": {
			const msg = message as AgentMessage & { summary: string };
			const summary = obfuscator.obfuscate(msg.summary, sharedRegexSecretValues);
			return summary === msg.summary ? message : ({ ...(message as object), summary } as AgentMessage);
		}
		case "fileMention": {
			const msg = message as AgentMessage & {
				files: Array<{ path: string; content: string; image?: unknown }>;
			};
			let changed = false;
			const files = msg.files.map(file => {
				const path = obfuscator.obfuscate(file.path, sharedRegexSecretValues);
				if (path === file.path) return file;
				changed = true;
				return { ...file, path };
			});
			return changed ? ({ ...(message as object), files } as AgentMessage) : message;
		}
		default:
			return message;
	}
}

function scrubAdvisorHistory(
	obfuscator: SecretObfuscator,
	messages: AgentMessage[],
	sharedRegexSecretValues: Set<string>,
): boolean {
	const previousSize = sharedRegexSecretValues.size;
	// Collect across the entire history first: redacting a search-only regex
	// value would otherwise erase the evidence needed to scrub an earlier prefix.
	for (const message of messages) {
		if (
			message.role === "user" ||
			message.role === "developer" ||
			message.role === "assistant" ||
			message.role === "compactionSummary"
		) {
			collectNativeReplayRegexSecretValues(obfuscator, message, sharedRegexSecretValues);
		}
	}
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		const replay =
			message.role === "user" ||
			message.role === "developer" ||
			message.role === "assistant" ||
			message.role === "compactionSummary"
				? obfuscateNativeReplay(obfuscator, message, sharedRegexSecretValues)
				: message;
		const next = obfuscateAdvisorMessage(obfuscator, replay, sharedRegexSecretValues);
		if (next !== message) messages[index] = next;
	}
	return sharedRegexSecretValues.size !== previousSize;
}
