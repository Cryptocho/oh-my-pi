import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgProvidersWebKeyless, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { type RunSearchQueryOptions, runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import type { SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

/** The real engine loader, captured before any test replaces it. */
const loadSearchProvider = provider.getSearchProvider;

describe("default web chain", () => {
	let settings: Settings;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let attempted: string[];

	/** Records each attempted `provider/id` and fails so the chain keeps walking. */
	const recordAndFail = async (params: SearchParams): Promise<SearchResponse> => {
		attempted.push(`${params.model.provider}/${params.model.id}`);
		throw new Error("try next");
	};

	function grounded(search: (params: SearchParams) => Promise<SearchResponse>): provider.SearchProvider {
		return {
			id: "gemini",
			label: "Gemini",
			isAvailable: () => true,
			isExplicitlyAvailable: () => true,
			isKeyless: () => false,
			search,
		};
	}

	beforeEach(async () => {
		settings = await Settings.init({ inMemory: true });
		authStorage = createInMemoryAuthStorage();
		// Paid model credentials must not turn hosted search into a paid fallback.
		for (const paid of ["openai", "openai-codex", "anthropic", "xai", "openrouter"]) {
			authStorage.keys.setRuntime(paid, `test-${paid}-key`);
		}
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		attempted = [];
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(grounded(recordAndFail));
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(grounded(recordAndFail));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		authStorage.close();
	});

	const sessionModel = (host: string, id: string) => {
		const model = modelRegistry.find(host, id);
		if (!model) throw new Error(`Missing test model ${host}/${id}`);
		return model;
	};
	const paidOpenAI = () => sessionModel("openai", "gpt-6-luna");

	function run(query: { query: string; model?: string }, extra: RunSearchQueryOptions = {}) {
		return runSearchQuery(query, { authStorage, modelRegistry, ...extra });
	}

	it("offline does not route search through the paid session model", async () => {
		await run(
			{ query: "anything" },
			{ sessionModel: paidOpenAI(), settings: Settings.isolated({ "models.offline": true }) },
		);
		expect(attempted).toEqual([]);
	});

	it.each([
		["openai", "gpt-6.1-sol"],
		["openai-codex", "gpt-6.1-sol"],
		["xai", "grok-4.5"],
	])("does not add the paid %s session model as a search candidate", async (host, sessionId) => {
		await run({ query: "anything" }, { sessionModel: sessionModel(host, sessionId) });
		expect(attempted.every(selector => selector.startsWith("web/"))).toBe(true);
	});

	it("does not route the search tool through a paid healthcare model", async () => {
		await run({ query: "anything" }, { sessionModel: sessionModel("openai", "gpt-6.2-sol-healthcare") });
		expect(attempted.every(selector => selector.startsWith("web/"))).toBe(true);
	});

	it("does not use a paid session model for an explicit hosted placeholder", async () => {
		const paidModel = paidOpenAI();
		expect(paidModel.provider).toBe("openai");
		await run(
			{ query: "anything", model: "web/hosted" },
			{ sessionModel: { ...paidModel, webSearchModel: "not-exposed-here" } },
		);
		expect(attempted).toEqual([]);
	});

	it("expands the free hosted placeholder through a Gemini Developer API session", async () => {
		authStorage.keys.setRuntime("google", "test-google-key");
		await run(
			{ query: "anything", model: "web/hosted" },
			{ sessionModel: sessionModel("google", "gemini-2.5-flash") },
		);
		expect(attempted).toEqual(["google/gemini-2.5-flash"]);
	});

	it("skips web/hosted when the session model has no search grounding", async () => {
		const realtime = sessionModel("openai", "gpt-realtime-2.1");
		expect(realtime.webSearch).toBeUndefined();
		await run({ query: "anything" }, { sessionModel: realtime });
		expect(attempted.every(selector => selector.startsWith("web/"))).toBe(true);
		expect(attempted).not.toContain("web/hosted");
	});

	it("walks the session's web role, not the process-global one (#11296)", async () => {
		// An ACP session opened for another project carries that project's settings; the global stays default.
		const session = Settings.isolated({
			modelRoles: { web: "web/tavily" },
			"retry.fallbackChains": { web: ["web/exa"] },
		});
		await run({ query: "anything" }, { settings: session });
		expect(attempted).toEqual(["web/tavily", "web/exa"]);
	});

	it("rejects a grounded answer without sources so a tool-dropping host cannot pass off a plain reply", async () => {
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(
			grounded(async () => ({ provider: "gemini", answer: "from weights", sources: [] })),
		);
		authStorage.keys.setRuntime("google", "test-google-key");
		const result = await run(
			{ query: "anything", model: "web/hosted" },
			{ sessionModel: sessionModel("google", "gemini-2.5-flash") },
		);
		expect(result.details.error).toContain("returned no sources");
	});

	it("labels a hosted answer as synthesized and drops citations outside a site: scope", async () => {
		const forum = { title: "Forum", url: "https://forums.example.com/t/1" };
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(
			grounded(async () => ({
				provider: "gemini",
				answer: "ARR was $6.3M",
				sources: [forum],
				citations: [forum, { title: "Press", url: "https://press.other.com/release" }],
			})),
		);
		authStorage.keys.setRuntime("google", "test-google-key");
		const result = await run(
			{ query: "arr site:forums.example.com", model: "web/hosted" },
			{ sessionModel: sessionModel("google", "gemini-2.5-flash") },
		);
		const text = result.content[0]?.text ?? "";
		expect(text).toStartWith("Note: synthesized answer by google/");
		expect(text).toContain("removed 1 source outside `site:forums.example.com`");
		expect(result.details.response.citations?.map(citation => citation.url)).toEqual([forum.url]);
	});

	it("fails an explicit web/hosted selection outside a session instead of substituting another engine", async () => {
		const result = await run({ query: "anything", model: "web/hosted" });
		expect(attempted).toEqual([]);
		expect(result.details.error).toContain("no web search grounding");
	});

	describe("with providers.webKeyless off", () => {
		/** Credentials and endpoints that would make a keyless-capable engine count as configured. */
		const ENGINE_ENV = [
			"EXA_API_KEY",
			"FIRECRAWL_API_KEY",
			"FIRECRAWL_BASE_URL",
			"FIRECRAWL_API_URL",
			"SEARXNG_ENDPOINT",
		];
		const savedEnv = new Map(ENGINE_ENV.map(name => [name, process.env[name]]));

		beforeEach(() => {
			for (const name of ENGINE_ENV) delete process.env[name];
			cfgProvidersWebKeyless.set(settings, false);
			// Real engines, so their own keyless detection runs; searches record and fail.
			vi.spyOn(provider, "getSearchProvider").mockImplementation(async id => {
				const engine = await loadSearchProvider(id);
				vi.spyOn(engine, "search").mockImplementation(recordAndFail);
				return engine;
			});
		});

		afterEach(() => {
			for (const [name, value] of savedEnv) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});

		it("does not let a Parallel API key bypass the public-search keyless gate", async () => {
			settings.setModelRole("web", "web/parallel");
			cfgRetryFallbackChains.set(settings, { web: [] });
			authStorage.keys.setRuntime("parallel", "test-parallel-key");
			vi.spyOn(provider, "getSearchProvider").mockImplementation(async id =>
				id === "parallel" ? loadSearchProvider(id) : grounded(recordAndFail),
			);
			const result = await run({ query: "anything" }, { sessionModel: paidOpenAI() });
			expect(attempted).toEqual([]);
			expect(result.details.error).toContain("providers.webKeyless is off");
		});

		it("skips keyless engines the web role lists and says why nothing ran", async () => {
			settings.setModelRole("web", "web/exa");
			cfgRetryFallbackChains.set(settings, { web: ["web/duckduckgo"] });
			const result = await run({ query: "anything" });
			expect(attempted).toEqual([]);
			expect(result.details.error).toContain("providers.webKeyless is off");
		});

		it("still runs a keyless engine the request names", async () => {
			await run({ query: "anything", model: "web/duckduckgo" });
			expect(attempted).toEqual(["web/duckduckgo"]);
		});
	});
});
