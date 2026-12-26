import { afterAll, afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ParallelProvider, searchParallel } from "@oh-my-pi/pi-coding-agent/web/search/providers/parallel";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const anonymous = createInMemoryAuthStorage();
afterAll(() => anonymous.close());

const mcpEndpoint = "https://mcp.parallel.ai/mcp";
const article = {
	title: "Parallel result",
	url: "https://example.com/article",
	publish_date: "2025-01-01",
	excerpts: ["First excerpt", "Second excerpt"],
};
const payload = { search_id: "search-1", results: [article] };
const source = {
	title: article.title,
	url: article.url,
	snippet: "First excerpt\n\nSecond excerpt",
	publishedDate: "2025-01-01",
};

function rpc(result: object, sse = false) {
	return (request: { id?: string }) => {
		const body = { jsonrpc: "2.0", id: request.id, ...result };
		return sse
			? new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				})
			: Response.json(body);
	};
}

function fixture(reply = (_request: { id?: string }) => Response.json({ result: { structuredContent: payload } })) {
	const fetch = vi.fn<FetchImpl>(async (_url, init) => reply(JSON.parse(String(init?.body))));
	return {
		fetch,
		request() {
			const [url, init] = fetch.mock.calls[0]!;
			return { url: String(url), headers: init?.headers, body: JSON.parse(String(init?.body)) };
		},
	};
}

beforeEach(() => setSystemTime(new Date("2026-08-10T12:00:00Z")));
afterEach(() => setSystemTime());

describe("anonymous Parallel MCP", () => {
	it("is available only as a keyless search route and sends no account/session metadata", async () => {
		const provider = new ParallelProvider();
		const f = fixture(rpc({ result: { structuredContent: payload } }));
		expect(provider.isAvailable(anonymous)).toBe(true);
		expect(provider.isKeyless(anonymous)).toBe(true);
		const result = await searchParallel({ query: "session-aware search", fetch: f.fetch });
		expect(result).toMatchObject({
			provider: "parallel",
			requestId: "search-1",
			sources: [{ ...source, ageSeconds: expect.any(Number) }],
		});
		expect(f.request()).toEqual({
			url: mcpEndpoint,
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"User-Agent": USER_AGENT,
			},
			body: {
				jsonrpc: "2.0",
				id: expect.any(String),
				method: "tools/call",
				params: {
					name: "web_search",
					arguments: { objective: "session-aware search", search_queries: ["session-aware search"] },
				},
			},
		});
	});

	it.each([
		[
			'"web api" -legacy site:parallel.ai -site:reddit.com after:2025-06-01 before:2026-01-01',
			'"web api" -legacy',
			'"web api" -legacy site:parallel.ai -site:reddit.com after:2025-06-01 before:2026-01-01',
			"day",
			"",
		],
		[
			"recent api changes site:parallel.ai",
			"recent api changes",
			"recent api changes site:parallel.ai",
			"week",
			" after:2026-08-03",
		],
	] as const)("preserves or adds operators for %s", async (query, objective, searchQuery, recency, suffix) => {
		const f = fixture(rpc({ result: { structuredContent: payload } }));
		const result = await searchParallel({ query, recency, num_results: 1, fetch: f.fetch });
		expect(result).toMatchObject({
			provider: "parallel",
			requestId: "search-1",
			sources: [{ ...source, ageSeconds: expect.any(Number) }],
		});
		expect(f.request().body.params.arguments).toEqual({
			objective,
			search_queries: [searchQuery + suffix],
		});
	});

	it("keeps in-scope results ahead of the result limit", async () => {
		const results = ["news/a", "news/b", "index/codex"].map(path => ({
			title: path,
			url: `https://openai.com/${path}`,
			excerpts: ["excerpt"],
		}));
		const f = fixture(rpc({ result: { structuredContent: { ...payload, results } } }));
		const response = await searchParallel({
			query: "codex site:openai.com/index",
			num_results: 2,
			fetch: f.fetch,
		});
		expect(response.sources.map(s => s.url)).toEqual(["https://openai.com/index/codex", "https://openai.com/news/a"]);
	});

	it.each([
		["JSON-RPC", rpc({ error: { code: -32602, message: "Search rejected" } }), "Search rejected"],
		[
			"tool",
			rpc({ result: { isError: true, content: [{ type: "text", text: "Search unavailable" }] } }),
			"Search unavailable",
		],
		[
			"rate limit",
			() => new Response("rate limited", { status: 429 }),
			"Parallel MCP rate limit reached (429); retry later",
		],
	] as const)("surfaces %s errors", async (_kind, reply, message) => {
		const f = fixture(reply);
		await expect(searchParallel({ query: "query", fetch: f.fetch })).rejects.toMatchObject({
			provider: "parallel",
			message: expect.stringContaining(message),
		});
	});

	it("does not call the public service when keyless search is disabled", async () => {
		const f = fixture();
		await expect(searchParallel({ query: "query", fetch: f.fetch, keylessAllowed: false })).rejects.toMatchObject({
			provider: "parallel",
			message: expect.stringContaining("providers.webKeyless"),
		});
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it.each([true, false])("parses SSE text (JSON payload present: %s)", async hasJson => {
		const content = [{ type: "text", text: "Search completed" }];
		if (hasJson) content.push({ type: "text", text: JSON.stringify(payload) });
		const f = fixture(rpc({ result: { content } }, true));
		const result = await searchParallel({ query: "query", fetch: f.fetch });
		expect(result).toMatchObject({
			provider: "parallel",
			requestId: hasJson ? "search-1" : "",
			sources: hasJson ? [{ ...source, ageSeconds: expect.any(Number) }] : [],
		});
	});
});
