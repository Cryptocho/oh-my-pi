/**
 * Spotlight passages for `web_search`: an agent's own call can show the most relevant parts of its long source
 * snippets instead of only their heads. All passages for that call are ranked in one request through the session's
 * configured Judge. A score-free call, or a judge answer that cannot score, uses query-word ranking instead.
 */
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import { shapingExperiment } from "../../spotlight";
import { buildCallContext, callSummary } from "../../spotlight/context";
import { RecordingScorer } from "../../spotlight/scorer";
import { countTokens, noteCall, noteShown, SHORT_CHARS, syncSeen } from "../../spotlight/shape";
import { words } from "../../spotlight/shape/lines";
import { SPOTLIGHT_ENTRY } from "../../spotlight/types";
import type { ToolSession } from "../../tools";
import { keptRanges, type SpotlightDetails } from "../../tools/details/spotlight";
import { throwIfAborted } from "../../tools/tool-errors";
import type { SearchSource } from "./provider-types";
import { SNIPPET_CHARS } from "./types";

/** Passages one long snippet shows. */
const PASSAGES_PER_SOURCE = 2;
/** Maximum text a long snippet's passages take, including elision marks. */
const EXCERPT_CHARS = PASSAGES_PER_SOURCE * SNIPPET_CHARS;
/** Two passages plus their three elision marks fit within {@link EXCERPT_CHARS}. */
const PASSAGE_CHARS = (EXCERPT_CHARS - 8) / PASSAGES_PER_SOURCE;
/** Keep the single Judge request bounded even when providers return unusually large snippets. */
const RANK_INPUT_CHARS = 64_000;

/** The search tool, its session, and the call's agent context. */
export interface SnippetRankingCall {
	tool: Pick<AgentTool, "name" | "customWireName">;
	session: Pick<
		ToolSession,
		"spotlight" | "settings" | "isToolActive" | "getCallContext" | "getToolCallIntent" | "getContextMessages"
	>;
	context: AgentToolContext | undefined;
}

/** A ranked call's result text and trace. */
export interface RankedSnippets {
	text: string;
	spotlight: SpotlightDetails;
}

/** Whether this tool-call id appears in the current agent tool batch under this tool's wire name. */
function isAgentCall(tool: SnippetRankingCall["tool"], toolCallId: string, context: AgentToolContext): boolean {
	const calls = context.toolCall?.toolCalls;
	return (
		calls?.some(call => call.id === toolCallId && (call.name === tool.name || call.name === tool.customWireName)) ??
		false
	);
}

/**
 * A snippet's passages: whitespace-collapsed lines, long lines broken at a nearby space, and short adjacent lines
 * joined while they fit. Hard breaks avoid splitting surrogate pairs.
 */
function snippetPassages(snippet: string): string[] {
	const passages: string[] = [];
	for (const raw of snippet.split("\n")) {
		let line = raw.replace(/\s+/g, " ").trim();
		while (line) {
			let end = line.length;
			if (end > PASSAGE_CHARS) {
				const space = line.lastIndexOf(" ", PASSAGE_CHARS);
				end = space >= PASSAGE_CHARS / 2 ? space : PASSAGE_CHARS;
				const code = line.charCodeAt(end - 1);
				if (code >= 0xd800 && code <= 0xdbff) end--;
			}
			const part = line.slice(0, end);
			line = line.slice(end).trimStart();
			const last = passages.length - 1;
			if (last >= 0 && passages[last].length + 1 + part.length <= PASSAGE_CHARS) passages[last] += ` ${part}`;
			else passages.push(part);
		}
	}
	return passages;
}

/** Selects the best passage and, when it fits, the next best one, restoring their source order. */
function excerpt(passages: readonly string[], scores: readonly number[], cap: number): string {
	const ranked = passages.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
	let chosen = ranked.slice(0, 1);
	for (const next of ranked.slice(1, PASSAGES_PER_SOURCE)) {
		const wider = [...chosen, next].sort((a, b) => a - b);
		if (marked(passages, wider).length <= cap) chosen = wider;
	}
	return marked(passages, chosen);
}

/** Selected passages in source order, with ellipses showing omitted text. */
function marked(passages: readonly string[], chosen: readonly number[]): string {
	let text = chosen[0] > 0 ? "… " : "";
	for (const [k, i] of chosen.entries()) {
		if (k > 0) text += i === chosen[k - 1] + 1 ? " " : " … ";
		text += passages[i];
	}
	return chosen[chosen.length - 1] < passages.length - 1 ? `${text} …` : text;
}

/** ASCII identifiers plus Chinese bigrams; fewer passages sharing a term carry more weight. */
function lexicalTerms(text: string): Set<string> {
	const terms = words(text);
	for (const run of text.toLowerCase().match(/\p{Script=Han}+/gu) ?? []) {
		const chars = [...run];
		if (chars.length === 1) terms.add(chars[0]!);
		for (let i = 0; i + 1 < chars.length; i++) terms.add(chars[i]! + chars[i + 1]!);
	}
	return terms;
}

/** Fallback passage scores: query terms shared by fewer passages carry more weight. */
function lexicalScores(items: readonly string[], query: string): number[] {
	const held = items.map(lexicalTerms);
	const weights = [...lexicalTerms(query)].flatMap(term => {
		const count = held.filter(set => set.has(term)).length;
		return count > 0 ? [[term, Math.log(1 + items.length / count)] as const] : [];
	});
	return held.map(set => weights.reduce((sum, [term, weight]) => (set.has(term) ? sum + weight : sum), 0));
}

/**
 * Ranks only the agent's own search calls in a session whose Spotlight experiment shapes `web_search`. It claims and
 * journals the call so the generic tool wrapper does not shape it twice. Long originals and held-out would-be output
 * are saved as local artifacts; aborts propagate rather than turning into lexical fallback.
 */
export async function rankSnippets(
	call: SnippetRankingCall | undefined,
	toolCallId: string,
	params: Record<string, unknown> & { query: string },
	sources: readonly SearchSource[],
	format: (snippets?: readonly (string | undefined)[]) => string,
	signal?: AbortSignal,
): Promise<RankedSnippets | undefined> {
	if (!call) return undefined;
	const { tool, session, context } = call;
	if (!context?.spotlightShape || context.programmatic || !isAgentCall(tool, toolCallId, context)) return undefined;
	const experiment = shapingExperiment(session);
	if (!experiment?.shapesTool(tool.name)) return undefined;
	const secrets = context.toolSecrets;
	const snippets = sources.map(({ snippet }) => (snippet && secrets ? secrets.sanitizeText(snippet) : snippet));
	const passages = snippets.map(snippet =>
		snippet && snippet.length > SNIPPET_CHARS ? snippetPassages(snippet) : [],
	);
	const items = passages.flat();
	const ranked = passages.filter(list => list.length > 0).length;
	if (ranked === 0 || items.reduce((sum, item) => sum + item.length, 0) > RANK_INPUT_CHARS) return undefined;
	// A redaction that brings a long snippet under the normal cap should be shown whole, not cut inside its replacement.
	const masked = snippets.map((redacted, i) =>
		typeof redacted === "string" &&
		redacted.length <= SNIPPET_CHARS &&
		(sources[i].snippet?.length ?? 0) > SNIPPET_CHARS
			? redacted
			: undefined,
	);
	const plain = format(masked);
	if (plain.length > SHORT_CHARS || !experiment.claimCall(toolCallId)) return undefined;

	const coins = experiment.drawCoins();
	const scorer = new RecordingScorer(experiment.createRanker());
	const state = experiment.shapeState;
	const started = performance.now();
	const coinFields = { ...(coins.holdout ? { holdout: true } : {}), ...(coins.scoreFree ? { scoreFree: true } : {}) };
	const journal = (spotlight: SpotlightDetails, stats: Record<string, number>, error?: string) => {
		experiment.log(SPOTLIGHT_ENTRY.shape, {
			toolCallId,
			tool: tool.name,
			steps: spotlight.steps,
			inChars: spotlight.inChars,
			outChars: spotlight.outChars,
			inTokens: spotlight.inTokens,
			outTokens: spotlight.outTokens,
			ms: Math.round(performance.now() - started),
			spotlight: { ...scorer.usage, costUsd: Number(scorer.usage.costUsd.toFixed(8)) },
			stats,
			plainChars: spotlight.plainChars,
			plainTokens: spotlight.plainTokens,
			...coinFields,
			...(error ? { error } : {}),
		});
	};
	try {
		const args = secrets?.sanitizeArguments(params, tool.name) ?? params;
		const source = callSummary(tool.name, args);
		const called =
			session.getCallContext?.(toolCallId, source) ??
			buildCallContext([], toolCallId, source, session.getToolCallIntent?.(toolCallId));
		const messages = session.getContextMessages?.();
		if (messages) syncSeen(state, messages);
		noteCall(state, called, tool.name, source, toolCallId);
		const ctx = called.intent.trim() ? called : { ...called, intent: String(args.query) };
		const scored = coins.scoreFree ? null : await scorer.score(items, ctx, signal);
		throwIfAborted(signal);
		const scores = scored ?? lexicalScores(items, `${String(args.query)} ${called.intent}`);
		const cap = Math.min(EXCERPT_CHARS, SNIPPET_CHARS + Math.floor((SHORT_CHARS - plain.length) / ranked));
		let at = 0;
		const excerpts = passages.map((list, i) => {
			if (list.length === 0) return masked[i];
			at += list.length;
			return excerpt(list, scores.slice(at - list.length, at), cap);
		});
		const shown = format(excerpts);
		const whole = format(snippets);
		const plainTokens = countTokens(plain);
		const outTokens = countTokens(shown);
		const spotlight: SpotlightDetails = {
			tool: tool.name,
			steps: ["passages"],
			inChars: whole.length,
			outChars: shown.length,
			inTokens: countTokens(whole),
			outTokens,
			plainChars: plain.length,
			plainTokens,
			savedTokens: plainTokens - outTokens,
			...coinFields,
		};
		if (scorer.params) spotlight.request = scorer.params;
		const redact = (text: string) => (secrets ? secrets.sanitizeText(text) : text);
		const safeShown = redact(shown);
		try {
			const shownLines = new Set(safeShown.split("\n"));
			const lines = redact(whole).split("\n");
			spotlight.original = {
				url: await experiment.sink.save(lines.join("\n"), tool.name),
				lines: lines.length,
				start: 1,
				heat: "",
				kept: keptRanges(lines.map(line => shownLines.has(line))),
				...(coins.holdout ? { shapedUrl: await experiment.sink.save(safeShown, tool.name) } : {}),
			};
		} catch (error) {
			logger.debug("spotlight: original not saved", {
				tool: tool.name,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		throwIfAborted(signal);
		const text = coins.holdout ? plain : shown;
		noteShown(state, coins.holdout ? redact(plain) : safeShown, toolCallId);
		journal(spotlight, {
			sources: ranked,
			passages: items.length,
			...(scored === null && !coins.scoreFree ? { fallbacks: 1 } : {}),
		});
		return { text, spotlight };
	} catch (error) {
		throwIfAborted(signal);
		const message = error instanceof Error ? error.message : String(error);
		logger.warn("spotlight: ranking search snippets failed; keeping their heads", { error: message });
		const tokens = countTokens(plain);
		const spotlight: SpotlightDetails = {
			tool: tool.name,
			steps: ["none"],
			inChars: plain.length,
			outChars: plain.length,
			inTokens: tokens,
			outTokens: tokens,
			plainChars: plain.length,
			plainTokens: tokens,
			savedTokens: 0,
			...(coins.scoreFree ? { scoreFree: true } : {}),
		};
		journal(spotlight, {}, message);
		return { text: plain, spotlight };
	}
}
