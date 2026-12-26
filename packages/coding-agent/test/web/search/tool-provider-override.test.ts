/**
 * `web_search`'s opt-in `provider` argument (`providers.webSearchProviderChoice`):
 * the model picks one search family of the configured `web` chain, which runs only
 * that family's entries and never falls back to another engine. Off, the argument is
 * neither advertised nor honored.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgProvidersWebKeyless,
	cfgProvidersWebSearchProviderChoice,
	cfgRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { runSearchQuery, type SearchToolParams, WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { SearchProviderError, type SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

describe("web_search provider choice", () => {
	let settings: Settings;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let attempted: string[];

	/** Records the attempted `provider/id`, then answers with one source. */
	const recordAndAnswer = async (params: SearchParams): Promise<SearchResponse> => {
		attempted.push(`${params.model.provider}/${params.model.id}`);
		return {
			provider: "brave",
			sources: [{ title: params.model.id, url: `https://example.com/${params.model.id}` }],
		};
	};

	function engine(
		search: (params: SearchParams) => Promise<SearchResponse> = recordAndAnswer,
		{ available = true, keyless = false } = {},
	): provider.SearchProvider {
		return {
			id: "brave",
			label: "Engine",
			isAvailable: () => available,
			isExplicitlyAvailable: () => available,
			isKeyless: () => keyless,
			search,
		};
	}

	const tool = () => new WebSearchTool({ authStorage, modelRegistry, settings } as unknown as ToolSession);
	const run = (params: SearchToolParams) => runSearchQuery(params, { authStorage, modelRegistry, settings });
	const advertised = () =>
		(tool().parameters.toJsonSchema() as { properties: { provider?: { enum?: string[] } } }).properties.provider;

	beforeEach(async () => {
		settings = await Settings.init({ inMemory: true });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("brave", "test-brave-key");
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		attempted = [];
		settings.setModelRole("web", "web/brave");
		cfgRetryFallbackChains.set(settings, { web: ["web/duckduckgo"] });
		cfgProvidersWebSearchProviderChoice.set(settings, true);
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(engine());
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(engine());
	});

	afterEach(() => {
		vi.restoreAllMocks();
		setSystemTime();
		resetSettingsForTest();
		authStorage.close();
	});

	it("neither advertises nor honors provider while the setting is off", async () => {
		cfgProvidersWebSearchProviderChoice.set(settings, false);
		expect(advertised()).toBeUndefined();

		const result = await tool().execute("call", { query: "anything", provider: "duckduckgo" });
		expect(attempted).toEqual(["web/brave"]);
		expect(result.details?.error).toBeUndefined();
	});

	it("offers auto plus the configured chain's families, nothing else", () => {
		expect(advertised()?.enum?.toSorted()).toEqual(["auto", "brave", "duckduckgo"]);
	});

	it("queries only the picked family, ahead of the chain's primary", async () => {
		const result = await run({ query: "anything", provider: "duckduckgo" });
		expect(attempted).toEqual(["web/duckduckgo"]);
		expect(result.details.error).toBeUndefined();
	});

	it("walks the whole chain for auto", async () => {
		vi.spyOn(provider, "getSearchProvider").mockImplementation(async id =>
			engine(
				id === "brave"
					? async params => {
							attempted.push(`${params.model.provider}/${params.model.id}`);
							throw new Error("down");
						}
					: recordAndAnswer,
			),
		);
		await run({ query: "anything", provider: "auto" });
		expect(attempted).toEqual(["web/brave", "web/duckduckgo"]);
	});

	it("refuses a family outside the chain without querying anything", async () => {
		const result = await run({ query: "anything", provider: "mojeek" });
		expect(attempted).toEqual([]);
		expect(result.details.error).toContain("not in the configured web search chain");
	});

	it("fails instead of falling back when the picked family fails", async () => {
		vi.spyOn(provider, "getSearchProvider").mockImplementation(async id =>
			engine(
				id === "duckduckgo"
					? async params => {
							attempted.push(`${params.model.provider}/${params.model.id}`);
							throw new Error("DuckDuckGo is down");
						}
					: recordAndAnswer,
			),
		);
		const result = await run({ query: "anything", provider: "duckduckgo" });
		expect(attempted).toEqual(["web/duckduckgo"]);
		expect(result.details.error).toContain("DuckDuckGo is down");
	});

	it("falls back within the free Gemini family across its chain entries", async () => {
		authStorage.keys.setRuntime("google", "test-google-key");
		settings.setModelRole("web", "google/gemini-3.5-flash");
		cfgRetryFallbackChains.set(settings, { web: ["google/gemini-2.5-flash"] });
		let first = true;
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(
			engine(async params => {
				if (first) {
					first = false;
					attempted.push(`${params.model.provider}/${params.model.id}`);
					throw new Error("first transport down");
				}
				return recordAndAnswer(params);
			}),
		);
		expect(advertised()?.enum?.toSorted()).toEqual(["auto", "gemini"]);

		const result = await run({ query: "anything", provider: "gemini" });
		expect(result.details.error).toBeUndefined();
		expect(attempted).toEqual(["google/gemini-3.5-flash", "google/gemini-2.5-flash"]);
	});

	it("keeps a picked engine inside its rate-limit cooldown", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		let limited = true;
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(
			engine(async params => {
				if (!limited) return recordAndAnswer(params);
				attempted.push(`${params.model.provider}/${params.model.id}`);
				throw new SearchProviderError("brave", "slow down", 429);
			}),
		);
		try {
			await run({ query: "anything", provider: "duckduckgo" });
			limited = false;
			const skipped = await run({ query: "anything", provider: "duckduckgo" });
			expect(attempted).toEqual(["web/duckduckgo"]);
			expect(skipped.details.error).toContain("rate-limited");

			// The one-shot CLI selector still retries inside the cooldown.
			const cli = await runSearchQuery(
				{ query: "anything", model: "web/duckduckgo" },
				{ authStorage, modelRegistry, settings },
			);
			expect(cli.details.error).toBeUndefined();
			expect(attempted).toEqual(["web/duckduckgo", "web/duckduckgo"]);
		} finally {
			// Past the cooldown the engine runs again, which also clears its entry for later tests.
			setSystemTime(new Date("2026-01-01T00:06:00Z"));
			limited = false;
			const resumed = await run({ query: "anything", provider: "duckduckgo" });
			expect(resumed.details.error).toBeUndefined();
		}
	});

	it("pins hosted search to the free Gemini session grounding", async () => {
		authStorage.keys.setRuntime("google", "test-google-key");
		settings.setModelRole("web", "web/hosted");
		cfgRetryFallbackChains.set(settings, { web: ["web/duckduckgo"] });
		const sessionModel = modelRegistry.find("google", "gemini-2.5-flash")!;
		const result = await runSearchQuery(
			{ query: "anything", provider: "hosted" },
			{ authStorage, modelRegistry, settings, sessionModel },
		);
		expect(result.details.error).toBeUndefined();
		expect(attempted).toHaveLength(1);
		expect(attempted[0]).toStartWith("google/");
	});

	it("keeps a keyless family behind providers.webKeyless", async () => {
		cfgProvidersWebKeyless.set(settings, false);
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(engine(recordAndAnswer, { keyless: true }));
		const result = await run({ query: "anything", provider: "duckduckgo" });
		expect(attempted).toEqual([]);
		expect(result.details.error).toContain("providers.webKeyless is off");
	});

	it("ignores a model selector smuggled into tool arguments", async () => {
		const smuggled = { query: "anything", model: "web/mojeek" } as SearchToolParams;
		await tool().execute("call", smuggled);
		expect(attempted).toEqual(["web/brave"]);
	});
});
