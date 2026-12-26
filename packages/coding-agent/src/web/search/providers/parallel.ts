import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { isRecord, USER_AGENT } from "@oh-my-pi/pi-utils";
import { callMCP } from "../../../mcp/json-rpc";
import type { SearchResponse } from "../types";
import { SearchProviderError } from "../../../web/search/types";
import { type ParallelSearchResult, parseParallelSearchPayload } from "../../parallel";
import { formatQuery, parseSearchQuery, scopeConstraints, type StructuredQuery } from "../query";
import { clampNumResults, recencyAfterDate } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, toSearchSources, withHardTimeout } from "./utils";

const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 40;
const PARALLEL_MCP_URL = "https://mcp.parallel.ai/mcp";

/** Natural-language objective syntax accepted by Parallel. */
const PARALLEL_OBJECTIVE_SYNTAX = { phrases: true, negation: true, or: true } as const;
/** Query syntax accepted in the public MCP's search_queries field. */
const PARALLEL_QUERY_SYNTAX = { ...PARALLEL_OBJECTIVE_SYNTAX, site: true, dateRange: true } as const;

interface ParallelMcpToolResult {
	structuredContent?: unknown;
	content?: Array<{ type: string; text?: string }>;
	isError?: boolean;
}

/** Narrow an MCP tools/call result to the fields the keyless search path reads. */
function toMcpToolResult(result: unknown): ParallelMcpToolResult | undefined {
	if (!isRecord(result)) return undefined;
	const content = Array.isArray(result.content)
		? result.content.filter(
				(item): item is { type: string; text?: string } => isRecord(item) && typeof item.type === "string",
			)
		: undefined;
	return { structuredContent: result.structuredContent, content, isError: result.isError === true };
}

/** Anonymous public MCP search. Sends only the query: no account or session identifiers. */
async function searchWithPublicMcp(
	objective: string,
	queries: string[],
	params: { signal?: AbortSignal; timeoutMs?: number; fetch?: FetchImpl },
): Promise<ParallelSearchResult> {
	const mcpResponse = await callMCP(
		PARALLEL_MCP_URL,
		"tools/call",
		{
			name: "web_search",
			arguments: { objective, search_queries: queries },
		},
		{
			fetch: params.fetch,
			headers: { "User-Agent": USER_AGENT },
			signal: withHardTimeout(params.signal, params.timeoutMs),
			onHttpError(response, errorText) {
				const classified = classifyProviderHttpError("parallel", response.status, errorText);
				if (classified) return classified;
				if (response.status === 429) {
					return new SearchProviderError(
						"parallel",
						"Parallel MCP rate limit reached (429); retry later",
						response.status,
					);
				}
				return new SearchProviderError(
					"parallel",
					`Parallel MCP request failed (${response.status}): ${errorText}`,
					response.status,
				);
			},
			onParseError: () => new SearchProviderError("parallel", "Failed to parse Parallel MCP response"),
		},
	);

	if (mcpResponse.error) {
		throw new SearchProviderError("parallel", `Parallel MCP error: ${mcpResponse.error.message}`);
	}
	const result = toMcpToolResult(mcpResponse.result);
	if (result?.isError) {
		const message = result.content?.find(item => item.type === "text" && typeof item.text === "string")?.text?.trim();
		throw new SearchProviderError("parallel", message || "Parallel MCP returned an error");
	}
	if (result?.structuredContent !== undefined) {
		return parseParallelSearchPayload(result.structuredContent, { parseMetadata: false });
	}
	for (const item of result?.content ?? []) {
		if (item.type !== "text" || typeof item.text !== "string") continue;
		let payload: unknown;
		try {
			payload = JSON.parse(item.text);
		} catch {
			continue;
		}
		return parseParallelSearchPayload(payload, { parseMetadata: false });
	}

	if (result) return parseParallelSearchPayload({ results: [] }, { parseMetadata: false });
	throw new SearchProviderError("parallel", "Parallel MCP search returned an unexpected response shape.");
}

export async function searchParallel(params: {
	query: string;
	num_results?: number;
	recency?: SearchParams["recency"];
	signal?: AbortSignal;
	timeoutMs?: number;
	fetch?: FetchImpl;
	parsedQuery?: StructuredQuery;
	keylessAllowed?: boolean;
}): Promise<SearchResponse> {
	if (params.keylessAllowed === false) {
		throw new SearchProviderError("parallel", "Parallel's public MCP is disabled by providers.webKeyless", 403);
	}
	const numResults = clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const objective = parsed.hasDirectives ? formatQuery(parsed, PARALLEL_OBJECTIVE_SYNTAX) : params.query;
	const searchQuery = parsed.hasDirectives ? formatQuery(parsed, PARALLEL_QUERY_SYNTAX) : params.query;
	const after = parsed.after ?? (params.recency ? recencyAfterDate(params.recency) : undefined);
	const mcpQuery = after && !parsed.after ? `${searchQuery} after:${after}` : searchQuery;
	const result = await searchWithPublicMcp(objective, [mcpQuery], params);

	const scope = scopeConstraints(parsed);
	const ranked = scope
		? [...result.sources.filter(scope.matches), ...result.sources.filter(source => !scope.matches(source))]
		: result.sources;
	return {
		provider: "parallel",
		sources: toSearchSources(ranked, numResults),
		requestId: result.requestId,
	};
}

export class ParallelProvider extends SearchProvider {
	readonly id = "parallel";
	readonly label = "Parallel";

	isAvailable(_authStorage: AuthStorage): boolean {
		return true;
	}

	override isKeyless(_authStorage: AuthStorage): boolean {
		return true;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchParallel({
			query: params.query,
			num_results: params.numSearchResults ?? params.limit,
			recency: params.recency,
			signal: params.signal,
			timeoutMs: params.timeoutMs,
			fetch: params.fetch,
			parsedQuery: params.parsedQuery,
			keylessAllowed: params.keylessAllowed,
		});
	}
}
