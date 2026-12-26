import { afterEach, describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveModelRoleValue, resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getSearchProvider, isRegisteredSearchEngine } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const storages = new Set<AuthStorage>();

/** A web role candidate pool over isolated settings; `keys` are stored runtime credentials. */
function createRuntime(overrides: Parameters<typeof Settings.isolated>[0] = {}, keys: Record<string, string> = {}) {
	const authStorage = createInMemoryAuthStorage();
	storages.add(authStorage);
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]!);
	const settings = Settings.isolated(overrides);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
	return { authStorage, settings, modelRegistry, pool: roleCandidatePool("web", settings, modelRegistry) };
}

afterEach(() => {
	for (const authStorage of storages) authStorage.close();
	storages.clear();
});

describe("web model role resolution", () => {
	it.each<{ selector: string; keys: Record<string, string>; model: object }>([
		{ selector: "web/duckduckgo", keys: {}, model: { provider: "web", id: "duckduckgo", kind: "search" } },
		{
			selector: "google/gemini-2.5-flash",
			keys: { google: "test-google-key" },
			model: { provider: "google", id: "gemini-2.5-flash", webSearch: "gemini" },
		},
	])("resolves $selector from the catalog pool", ({ selector, keys, model }) => {
		const { pool, settings } = createRuntime({}, keys);
		expect(resolveModelRoleValue(selector, pool, { settings }).model).toMatchObject(model);
	});

	it("keeps paid LLMs available to chat but out of the web-search role", () => {
		const { modelRegistry, pool } = createRuntime(
			{},
			{
				openai: "test-openai-key",
				"openai-codex": "test-codex-key",
				anthropic: "test-anthropic-key",
				xai: "test-xai-key",
				openrouter: "test-openrouter-key",
			},
		);
		expect(modelRegistry.find("openai", "gpt-6-luna")).toBeDefined();
		expect(
			pool.some(model => ["openai", "openai-codex", "anthropic", "xai", "openrouter"].includes(model.provider)),
		).toBe(false);
	});

	it("registers DeepSeek and free backends, not paid-only search adapters", () => {
		for (const provider of [
			"deepseek",
			"duckduckgo",
			"ecosia",
			"exa",
			"firecrawl",
			"brave",
			"tavily",
			"tinyfish",
			"ollama",
			"parallel",
			"searxng",
			"jina",
			"keenable",
			"perplexity",
			"google",
			"startpage",
			"mojeek",
			"public",
			"hackernews",
		]) {
			expect(isRegisteredSearchEngine(provider), provider).toBe(true);
		}
		for (const provider of [
			"kagi",
			"kimi",
			"sofya",
			"synthetic",
			"zai",
			"anthropic",
			"codex",
			"openai",
			"xai",
			"openrouter",
		]) {
			expect(isRegisteredSearchEngine(provider), provider).toBe(false);
		}
	});

	it("marks configured primaries and configured fallbacks explicit", () => {
		const { pool, settings } = createRuntime({
			modelRoles: { web: "web/perplexity" },
			"retry.fallbackChains": { web: ["web/duckduckgo"] },
		});
		expect(
			resolveRoleChain("web", settings, pool).map(candidate => [candidate.model.id, candidate.explicit]),
		).toEqual([
			["perplexity", true],
			["duckduckgo", true],
		]);
	});
});

describe("web model candidate availability", () => {
	it("skips anonymous explicit-only engines in the default chain but admits a configured one explicitly", async () => {
		const { authStorage, pool } = createRuntime();
		const model = pool.find(candidate => candidate.provider === "web" && candidate.id === "perplexity")!;
		const provider = await getSearchProvider(model.id);
		expect(await provider.isAvailable(authStorage, model)).toBe(false);
		expect(await provider.isExplicitlyAvailable(authStorage, model)).toBe(true);

		const configured = createRuntime({ modelRoles: { web: "web/perplexity" } });
		const [candidate] = resolveRoleChain("web", configured.settings, configured.pool);
		expect(candidate?.explicit).toBe(true);
		expect(await provider.isExplicitlyAvailable(configured.authStorage, candidate!.model)).toBe(true);
	});
});
