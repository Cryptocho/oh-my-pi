/**
 * Perplexity Web Search Provider
 *
 * Uses the anonymous public web-search endpoint only.
 */

import { type AuthStorage, type FetchImpl } from "@oh-my-pi/pi-ai";
import { asRecord, readSseJson, tryParseJson } from "@oh-my-pi/pi-utils";
import { chromeUserAgent } from "@oh-my-pi/pi-utils/headers";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../../../web/search/types";
import { formatQuery, parseSearchQuery, type QuerySyntax, type StructuredQuery } from "../query";
import { dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const PERPLEXITY_PUBLIC_ASK_URL = "https://www.perplexity.ai/rest/sse/perplexity_ask";

const PERPLEXITY_ASK_VERSION = "2.18";

/**
 * Query-string operators Perplexity's search backend tolerates as text signal.
 * `site:`/date/`lang:` directives are excluded: they map onto native request
 * fields (`search_domain_filter`, `search_*_date_filter`,
 * `search_language_filter`) and must be stripped from the query so the engine
 * is not double-constrained.
 */
const PERPLEXITY_QUERY_SYNTAX: QuerySyntax = {
	phrases: true,
	negation: true,
	or: true,
	inUrl: true,
	inTitle: true,
	filetype: true,
};

/** Native Perplexity search filters derived from parsed query directives. */
interface PerplexityNativeFilters {
	/** Query rebuilt without natively-mapped directives. */
	query: string;
	/** `search_domain_filter`: allow entries as bare hosts, deny entries as `-host`. */
	domainFilter?: string[];
	/** `search_after_date_filter`, `%m/%d/%Y`. */
	afterDate?: string;
	/** `search_before_date_filter`, `%m/%d/%Y`. */
	beforeDate?: string;
	/** `search_language_filter`: ISO 639-1 two-letter codes. */
	languageFilter?: string[];
}

/**
 * Bare host of a `site:` value (`github.com/anthropics` → `github.com`);
 * Perplexity's domain filter takes hosts only, the path part is enforced by
 * the central lenient post-filter.
 */
function siteHost(site: string): string {
	const slash = site.indexOf("/");
	return slash === -1 ? site : site.slice(0, slash);
}

/** ISO `YYYY-MM-DD` → Perplexity's documented `%m/%d/%Y` date-filter format (e.g. `3/1/2025`). */
function toPerplexityDate(iso: string): string {
	const [year, month, day] = iso.split("-");
	return `${Number(month)}/${Number(day)}/${year}`;
}

/** Map parsed query directives onto native Perplexity search filters. */
function buildNativeFilters(parsed: StructuredQuery, rawQuery: string): PerplexityNativeFilters {
	if (!parsed.hasDirectives) return { query: rawQuery };
	// Allow + deny share one array; the API caps it at 20 entries.
	const domains = [
		...new Set([...parsed.sites.map(siteHost), ...parsed.excludedSites.map(site => `-${siteHost(site)}`)]),
	].slice(0, 20);
	// search_language_filter takes ISO 639-1 two-letter codes; pass `en-us` as
	// `en`, and leave anything else to the central post-filter.
	const langCode = parsed.lang ? /^([a-z]{2})(?:[-_]|$)/.exec(parsed.lang)?.[1] : undefined;
	return {
		query: formatQuery(parsed, PERPLEXITY_QUERY_SYNTAX),
		domainFilter: domains.length > 0 ? domains : undefined,
		afterDate: parsed.after ? toPerplexityDate(parsed.after) : undefined,
		beforeDate: parsed.before ? toPerplexityDate(parsed.before) : undefined,
		languageFilter: langCode ? [langCode] : undefined,
	};
}

interface PerplexityAskStreamMarkdownBlock {
	answer?: string;
	chunks?: string[];
	chunk_starting_offset?: number;
}
interface PerplexityAskStreamWebResult {
	name?: string;
	url?: string;
	snippet?: string;
	timestamp?: string;
}

interface PerplexityAskStreamWebResultBlock {
	web_results?: PerplexityAskStreamWebResult[];
}

interface PerplexityAskStreamBlock {
	intended_usage?: string;
	markdown_block?: PerplexityAskStreamMarkdownBlock;
	web_result_block?: PerplexityAskStreamWebResultBlock;
}

interface PerplexityAskStreamSource {
	title?: string;
	url?: string;
	snippet?: string;
	date?: string;
}

interface PerplexityAskStreamEvent {
	status?: string;
	final?: boolean;
	text?: string;
	blocks?: PerplexityAskStreamBlock[];
	sources_list?: PerplexityAskStreamSource[];
	error_code?: string;
	error_message?: string;
	display_model?: string;
	user_selected_model?: string;
	uuid?: string;
}

function mergeMarkdownBlock(
	existing: PerplexityAskStreamMarkdownBlock | undefined,
	incoming: PerplexityAskStreamMarkdownBlock,
): PerplexityAskStreamMarkdownBlock {
	if (!existing) return { ...incoming };

	const result: PerplexityAskStreamMarkdownBlock = { ...existing, ...incoming };
	if (incoming.chunks?.length) {
		const offset = incoming.chunk_starting_offset ?? 0;
		const existingChunks = existing.chunks ?? [];
		result.chunks = offset === 0 ? [...incoming.chunks] : [...existingChunks.slice(0, offset), ...incoming.chunks];
	}

	return result;
}

function mergeBlocks(
	existing: PerplexityAskStreamBlock[],
	incoming: PerplexityAskStreamBlock[],
): PerplexityAskStreamBlock[] {
	const blockMap = new Map<string, PerplexityAskStreamBlock>(
		existing
			.filter(block => typeof block.intended_usage === "string" && block.intended_usage.length > 0)
			.map(block => [block.intended_usage as string, block]),
	);

	for (const block of incoming) {
		if (!block.intended_usage) continue;
		const prev = blockMap.get(block.intended_usage);
		if (block.markdown_block) {
			blockMap.set(block.intended_usage, {
				...prev,
				...block,
				markdown_block: mergeMarkdownBlock(prev?.markdown_block, block.markdown_block),
			});
			continue;
		}

		blockMap.set(block.intended_usage, { ...prev, ...block });
	}

	return [...blockMap.values()];
}

function mergeAskEventSnapshot(
	existing: PerplexityAskStreamEvent,
	incoming: PerplexityAskStreamEvent,
): PerplexityAskStreamEvent {
	const merged: PerplexityAskStreamEvent = { ...existing, ...incoming };
	if (incoming.blocks && incoming.blocks.length > 0) {
		merged.blocks = mergeBlocks(existing.blocks ?? [], incoming.blocks);
	} else {
		merged.blocks = existing.blocks ?? [];
	}

	if (!merged.sources_list && existing.sources_list) {
		merged.sources_list = existing.sources_list;
	}

	return merged;
}

function textFromChunks(value: unknown): string | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	let text = "";
	for (const chunk of value) {
		if (typeof chunk !== "string") return null;
		text += chunk;
	}
	return text.length > 0 ? text : null;
}

function textFromStructuredAnswer(value: unknown): string | null {
	if (!Array.isArray(value)) return null;
	for (const item of value) {
		const record = asRecord(item);
		if (!record) continue;
		const text = record.text;
		if (typeof text === "string" && text.length > 0) return text;
		const chunks = textFromChunks(record.chunks);
		if (chunks) return chunks;
	}
	return null;
}

function answerFromTextPayload(payload: Record<string, unknown>): string | null {
	const structured = textFromStructuredAnswer(payload.structured_answer);
	if (structured) return structured;
	const chunks = textFromChunks(payload.chunks);
	if (chunks) return chunks;
	const answer = payload.answer;
	return typeof answer === "string" && answer.length > 0 ? answer : null;
}

function parseAskTextPayload(text: string): Record<string, unknown> | null {
	const parsed = tryParseJson(text);
	const direct = asRecord(parsed);
	if (direct) return direct;
	if (!Array.isArray(parsed)) return null;

	for (const item of parsed) {
		const step = asRecord(item);
		const content = asRecord(step?.content);
		const answer = content?.answer;
		if (typeof answer !== "string" || answer.length === 0) continue;
		const payload = asRecord(tryParseJson(answer));
		if (payload) return payload;
	}
	return null;
}

function parseAskTextAnswer(text: string): string {
	const payload = parseAskTextPayload(text);
	if (payload) {
		const answer = answerFromTextPayload(payload);
		if (answer) return answer;
	}

	const parsed = tryParseJson(text);
	if (!Array.isArray(parsed)) return text;
	for (const item of parsed) {
		const step = asRecord(item);
		const content = asRecord(step?.content);
		const answer = content?.answer;
		if (typeof answer === "string" && answer.length > 0) return answer;
	}
	return text;
}

function sourcesFromTextPayload(text: string | undefined): SearchSource[] {
	if (!text) return [];
	const payload = parseAskTextPayload(text);
	const webResults = payload?.web_results;
	if (!Array.isArray(webResults) || webResults.length === 0) return [];

	const sources: SearchSource[] = [];
	for (const value of webResults) {
		const result = asRecord(value);
		if (!result) continue;
		const url = result.url;
		if (typeof url !== "string" || url.length === 0) continue;
		const name = result.name ?? result.title;
		const snippet = result.snippet;
		const timestamp = result.timestamp;
		sources.push({
			title: typeof name === "string" && name.length > 0 ? name : url,
			url,
			snippet: typeof snippet === "string" ? snippet : undefined,
			publishedDate: typeof timestamp === "string" ? timestamp : undefined,
			ageSeconds: dateToAgeSeconds(typeof timestamp === "string" ? timestamp : undefined),
		});
	}
	return sources;
}
export interface PerplexitySearchParams {
	signal?: AbortSignal;
	timeoutMs?: number;
	query: string;
	/** Pre-parsed view of `query` from the search pipeline; parsed locally when absent. */
	parsedQuery?: StructuredQuery;
	search_recency_filter?: "hour" | "day" | "week" | "month" | "year";
	num_results?: number;
	fetch?: FetchImpl;
}

function askSourceKey(url: string): string {
	const trimmed = url.trim().replace(/\/$/, "");
	try {
		return new URL(trimmed).href.replace(/\/$/, "");
	} catch {
		return trimmed.toLowerCase();
	}
}

function buildAskSources(event: PerplexityAskStreamEvent): SearchSource[] {
	const results =
		event.blocks?.find(block => block.intended_usage === "web_results")?.web_result_block?.web_results ?? [];

	if (results.length > 0) {
		return results
			.filter(result => typeof result.url === "string" && result.url.length > 0)
			.map(result => ({
				title: result.name ?? result.url ?? "",
				url: result.url ?? "",
				snippet: result.snippet,
				publishedDate: result.timestamp,
				ageSeconds: dateToAgeSeconds(result.timestamp),
			}));
	}

	const sources = (event.sources_list ?? [])
		.filter(source => typeof source.url === "string" && source.url.length > 0)
		.map(source => ({
			title: source.title ?? source.url ?? "",
			url: source.url ?? "",
			snippet: source.snippet,
			publishedDate: source.date,
			ageSeconds: dateToAgeSeconds(source.date),
		}));
	if (sources.length > 0) return sources;
	return sourcesFromTextPayload(event.text);
}

/** Where a snapshot's answer comes from, resolved without materializing the text. */
type AskAnswerSource =
	| { kind: "chunks"; chunks: unknown[] }
	| { kind: "answer"; answer: string }
	| { kind: "text"; text: string };

function resolveAskAnswerSource(event: PerplexityAskStreamEvent): AskAnswerSource | null {
	if (!event.blocks?.length) {
		return typeof event.text === "string" ? { kind: "text", text: event.text } : null;
	}

	const markdownBlock = event.blocks.find(
		block => block.intended_usage?.includes("markdown") && block.markdown_block,
	)?.markdown_block;
	if (markdownBlock) {
		if (Array.isArray(markdownBlock.chunks) && markdownBlock.chunks.length > 0) {
			return { kind: "chunks", chunks: markdownBlock.chunks };
		}
		if (typeof markdownBlock.answer === "string" && markdownBlock.answer.length > 0) {
			return { kind: "answer", answer: markdownBlock.answer };
		}
	}

	const textBlock = event.blocks.find(
		block => block.intended_usage === "ask_text" && block.markdown_block,
	)?.markdown_block;
	if (textBlock) {
		if (Array.isArray(textBlock.chunks) && textBlock.chunks.length > 0) {
			return { kind: "chunks", chunks: textBlock.chunks };
		}
		if (typeof textBlock.answer === "string" && textBlock.answer.length > 0) {
			return { kind: "answer", answer: textBlock.answer };
		}
	}
	if (typeof event.text === "string" && event.text.length > 0) {
		return { kind: "text", text: event.text };
	}
	return null;
}

/** Whether {@link materializeAskAnswer} would produce a non-empty answer, without building it. */
function askAnswerIsNonEmpty(source: AskAnswerSource): boolean {
	switch (source.kind) {
		case "chunks":
			// `join("")` renders null/undefined as "" and everything else via String().
			return source.chunks.some(chunk => chunk != null && String(chunk) !== "");
		case "answer":
			return true;
		case "text":
			// parseAskTextAnswer falls back to the raw text, so only "" yields "".
			return source.text.length > 0;
	}
}

function materializeAskAnswer(source: AskAnswerSource): string {
	switch (source.kind) {
		case "chunks":
			return source.chunks.join("");
		case "answer":
			return source.answer;
		case "text":
			return parseAskTextAnswer(source.text);
	}
}

async function callPerplexityAsk(
	params: PerplexitySearchParams,
	filters: PerplexityNativeFilters,
): Promise<{ answer: string; sources: SearchSource[]; model?: string; requestId?: string }> {
	const requestId = crypto.randomUUID();
	// The consumer `perplexity_ask` endpoint is itself a research assistant and
	// has no system-message slot. Prepending the API-style system prompt to the
	// query makes the model read it as a meta-instruction and refuse with
	// "I don't have access to web-search tools in this turn", so public searches
	// send the bare query.
	const effectiveQuery = filters.query;

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "text/event-stream",
		Origin: "https://www.perplexity.ai",
		Referer: "https://www.perplexity.ai/",
		"User-Agent": chromeUserAgent("macos"),
		"X-Request-ID": requestId,
	};

	const requestParams: Record<string, unknown> = {
		query_str: effectiveQuery,
		search_focus: "internet",
		mode: "copilot",
		sources: ["web"],
		attachments: [],
		frontend_uuid: crypto.randomUUID(),
		frontend_context_uuid: crypto.randomUUID(),
		version: PERPLEXITY_ASK_VERSION,
		language: "en-US",
		timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
		// Recency cannot be combined with absolute date filters; explicit
		// before:/after: bounds take precedence.
		search_recency_filter: filters.afterDate || filters.beforeDate ? null : (params.search_recency_filter ?? null),
		is_incognito: true,
		use_schematized_api: true,
		// `true` (the native app's default) lets the backend classifier skip
		// retrieval for queries it deems answerable from memory — the model then
		// runs ungrounded and refuses with "I don't currently have live access".
		// We are a search tool; always retrieve.
		skip_search_enabled: false,
		// Belt and braces with `skip_search_enabled: false`: the web client sets
		// this to force retrieval even when the skip classifier fires.
		always_search_override: true,
		prompt_source: "user",
		source: "default",
		local_search_enabled: false,
		// Declare no tool-approval UI and no local (Comet) browser agent, so the
		// stream never stalls waiting for a confirmation we cannot render.
		should_ask_for_mcp_tool_confirmation: false,
		supports_tool_approval_modal: false,
		force_enable_browser_agent: false,
		is_local_browser_available: false,
		is_local_browser_allowed: false,
		send_back_text_in_streaming_api: true,
	};
	if (filters.domainFilter) requestParams.search_domain_filter = filters.domainFilter;
	if (filters.afterDate) requestParams.search_after_date_filter = filters.afterDate;
	if (filters.beforeDate) requestParams.search_before_date_filter = filters.beforeDate;
	if (filters.languageFilter) requestParams.search_language_filter = filters.languageFilter;

	const requestInit = {
		method: "POST",
		headers,
		body: JSON.stringify({
			query_str: effectiveQuery,
			params: requestParams,
		}),
		signal: withHardTimeout(params.signal, params.timeoutMs),
	};

	// The consumer ask endpoint intermittently drops the socket before sending an
	// HTTP response (#5315). Retry the transport exactly once; once we hold an
	// HTTP response (handled below) the outcome — including non-2xx — is final and
	// never retried, so a real 401/429 is never papered over by a second attempt.
	let response: Response;
	try {
		response = await (params.fetch ?? fetch)(PERPLEXITY_PUBLIC_ASK_URL, requestInit);
	} catch (error) {
		if (params.signal?.aborted) throw error;
		response = await (params.fetch ?? fetch)(PERPLEXITY_PUBLIC_ASK_URL, requestInit);
	}

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("perplexity", response.status, errorText);
		if (classified) throw classified;
		throw new SearchProviderError(
			"perplexity",
			`Perplexity ask API error (${response.status}): ${errorText}`,
			response.status,
		);
	}

	if (!response.body) {
		throw new SearchProviderError("perplexity", "Perplexity ask API returned no response body", 500);
	}

	let model: string | undefined;
	let finalRequestId: string | undefined;
	const sourcesByUrl = new Map<string, SearchSource>();
	let mergedEvent: PerplexityAskStreamEvent = { blocks: [] };
	// Answer of the latest snapshot that had one; materialized once after the stream.
	let answerSource: AskAnswerSource | null = null;
	// buildAskSources reads only these snapshot fields; re-run it only when one changes.
	let lastWebResults: unknown;
	let lastSourcesList: unknown;
	let lastText: unknown;

	for await (const event of readSseJson<PerplexityAskStreamEvent>(response.body, params.signal)) {
		if (event.error_code) {
			const message = event.error_message ?? event.error_code;
			throw new SearchProviderError("perplexity", `Perplexity ask stream error: ${message}`, 400);
		}

		mergedEvent = mergeAskEventSnapshot(mergedEvent, event);

		const snapshotAnswer = resolveAskAnswerSource(mergedEvent);
		if (snapshotAnswer && askAnswerIsNonEmpty(snapshotAnswer)) {
			answerSource = snapshotAnswer;
		}
		const webResults = mergedEvent.blocks?.find(block => block.intended_usage === "web_results")?.web_result_block
			?.web_results;
		if (
			webResults !== lastWebResults ||
			mergedEvent.sources_list !== lastSourcesList ||
			mergedEvent.text !== lastText
		) {
			lastWebResults = webResults;
			lastSourcesList = mergedEvent.sources_list;
			lastText = mergedEvent.text;
			for (const source of buildAskSources(mergedEvent)) {
				sourcesByUrl.set(askSourceKey(source.url), source);
			}
		}

		const reportedModel = [mergedEvent.user_selected_model, mergedEvent.display_model].find(
			candidate => candidate && candidate !== "turbo",
		);
		if (reportedModel) model = reportedModel;
		if (mergedEvent.uuid) finalRequestId = mergedEvent.uuid;
		if (mergedEvent.final || mergedEvent.status === "COMPLETED") {
			break;
		}
	}
	const answer = answerSource ? materializeAskAnswer(answerSource) : "";

	// A source-less answer is usually the public signup wall or exhausted
	// anonymous quota, so let the fallback chain advance.
	if (sourcesByUrl.size === 0) {
		throw new SearchProviderError(
			"perplexity",
			"Perplexity anonymous ask returned no sources (likely signup wall or exhausted anonymous quota).",
			429,
		);
	}

	return {
		answer,
		sources: [...sourcesByUrl.values()],
		model: model ?? mergedEvent.display_model,
		requestId: finalRequestId ?? requestId,
	};
}

function applySourceLimit(result: SearchResponse, limit?: number): SearchResponse {
	if (limit && result.sources.length > limit) {
		result.sources = result.sources.slice(0, limit);
	}
	return result;
}

/** Execute Perplexity web search */
export async function searchPerplexity(params: PerplexitySearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const filters = buildNativeFilters(parsed, params.query);
	const askResult = await callPerplexityAsk(params, filters);
	return applySourceLimit(
		{
			provider: "perplexity",
			answer: askResult.answer || undefined,
			sources: askResult.sources,
			model: askResult.model,
			requestId: askResult.requestId,
			authMode: "anonymous",
		},
		params.num_results,
	);
}

/** Search provider for Perplexity. */
export class PerplexityProvider extends SearchProvider {
	readonly id = "perplexity";
	readonly label = "Perplexity";

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	/**
	 * Perplexity accepts anonymous browser-style ask requests, so explicit
	 * selection always runs. Auto-chain admission stays credential-gated so a
	 * configured provider keeps priority over the anonymous fallback.
	 */
	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return true;
	}

	/** The public ask endpoint is always unauthenticated and explicit-only. */
	override isKeyless(): boolean {
		return true;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchPerplexity({
			signal: params.signal,
			timeoutMs: params.timeoutMs,
			query: params.query,
			parsedQuery: params.parsedQuery,
			search_recency_filter: params.recency,
			num_results: params.limit,
			fetch: params.fetch,
		});
	}
}
