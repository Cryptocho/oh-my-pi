import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { promptCacheRefresh } from "@oh-my-pi/pi-catalog/compat/prompt-cache-refresh";
import { spec } from "./helpers/ucatalog2";

test("enables refresh only where the provider roster exposes the endpoint", () => {
	const anthropic = buildModel(
		spec("anthropic-messages", "anthropic", "claude-sonnet-5", {
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
		}),
	);
	const bedrock = buildModel(
		spec("bedrock-converse-stream", "amazon-bedrock", "eu.anthropic.claude-opus-5-5", {
			baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com",
			reasoning: true,
		}),
	);
	const openrouter = buildModel(
		spec("openai-completions", "openrouter", "anthropic/claude-sonnet-5", {
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: true,
		}),
	);
	// The fork has no standalone Anthropic provider, so its first-party-only prewarm route is not selectable.
	expect(promptCacheRefresh(anthropic)).toBeUndefined();
	expect(promptCacheRefresh({ ...anthropic, baseUrl: "https://claude-proxy.example" })).toBeUndefined();
	expect(promptCacheRefresh(bedrock)).toBe("replay");
	expect(promptCacheRefresh(openrouter)).toBeUndefined();
});
