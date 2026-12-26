import { describe, expect, it } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { PerplexityProvider, searchPerplexity } from "@oh-my-pi/pi-coding-agent/web/search/providers/perplexity";

const ASK_URL = "https://www.perplexity.ai/rest/sse/perplexity_ask";

function sse(events: unknown[]): Response {
	const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function anonymousEvent(payload: Record<string, unknown>) {
	return {
		final: true,
		display_model: "turbo",
		uuid: "req-anon",
		text: JSON.stringify([{ step_type: "FINAL", content: { answer: JSON.stringify(payload) }, uuid: "" }]),
	};
}

describe("Perplexity public web search", () => {
	it("is explicit-only and keyless", () => {
		const provider = new PerplexityProvider();
		const auth = {} as AuthStorage;
		expect(provider.isAvailable(auth)).toBe(false);
		expect(provider.isExplicitlyAvailable(auth)).toBe(true);
		expect(provider.isKeyless()).toBe(true);
	});

	it("uses the anonymous public endpoint without authentication headers", async () => {
		const seen: { urls: string[]; headers?: Headers } = { urls: [] };
		const fetch: FetchImpl = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			seen.urls.push(url);
			seen.headers = new Headers(init?.headers);
			return sse([
				anonymousEvent({
					answer: "Anonymous answer",
					web_results: [{ name: "Example", url: "https://example.com", snippet: "public result" }],
				}),
			]);
		};

		const response = await searchPerplexity({ query: "anonymous search", fetch });
		expect(seen.urls).toEqual([ASK_URL]);
		expect(seen.headers?.has("authorization")).toBe(false);
		expect(seen.headers?.has("cookie")).toBe(false);
		expect(response).toMatchObject({ provider: "perplexity", authMode: "anonymous", answer: "Anonymous answer" });
		expect(response.sources).toEqual([
			{
				title: "Example",
				url: "https://example.com",
				snippet: "public result",
				publishedDate: undefined,
				ageSeconds: undefined,
			},
		]);
	});
});
