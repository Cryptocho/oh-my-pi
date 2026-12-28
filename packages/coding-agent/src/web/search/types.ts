import type { SearchProviderId, SearchResponse } from "./provider-types";
import type { SpotlightDetails } from "../../tools/details/spotlight";

export * from "./provider-types";

/** One provider that failed before another answered, or before the search gave up. */
export interface SearchFailureDetail {
	/** Provider id, or the catalog model id when the provider never loaded. */
	provider: string;
	label: string;
	/** Flattened, length-capped reason, as the LLM-facing fallback note quotes it. */
	reason: string;
	/** HTTP-style status the provider error carried (204 marks a sourceless answer). */
	status?: number;
}

export interface SearchResultDetails {
	response: SearchResponse;
	error?: string;
	/** Providers that failed, in chain order; absent when the first candidate answered. */
	failures?: SearchFailureDetail[];
	/** The Spotlight trace of a call whose source snippets Spotlight ranked. */
	spotlight?: SpotlightDetails;
}

/** Longest source snippet the search result shows whole; longer ones are shortened or ranked as passages. */
export const SNIPPET_CHARS = 240;

/** Default hard timeout for each web-search provider transport. */
export const DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS = 60;

/** Maximum configurable hard timeout for each web-search provider transport. */
export const MAX_WEB_SEARCH_TIMEOUT_SECONDS = 300;

/** Search engines exposed as `web/<id>` catalog models by this tool. */
export type SearchEngineId =
	| "perplexity"
	| "exa"
	| "tinyfish"
	| "keenable"
	| "jina"
	| "tavily"
	| "firecrawl"
	| "brave"
	| "deepseek"
	| "ollama"
	| "parallel"
	| "searxng"
	| "duckduckgo"
	| "google"
	| "ecosia"
	| "startpage"
	| "mojeek"
	| "public"
	| "hackernews";

/** Provider-specific error with optional HTTP status. */
export class SearchProviderError extends Error {
	constructor(
		public readonly provider: SearchProviderId,
		message: string,
		public readonly status?: number,
	) {
		super(message);
		this.name = "SearchProviderError";
	}
}
