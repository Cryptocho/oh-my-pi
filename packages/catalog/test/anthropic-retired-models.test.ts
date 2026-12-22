import { expect, test } from "bun:test";
import { filterModelsDevCatalogRows } from "@oh-my-pi/pi-catalog/provider-models/models-dev-policies";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

function anthropicModel(id: string, provider = "anthropic"): ModelSpec<"anthropic-messages"> {
	return {
		id,
		name: id,
		api: "anthropic-messages",
		provider,
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	};
}

test("drops direct and hosted Claude rows, including active models", () => {
	const models = filterModelsDevCatalogRows([
		anthropicModel("claude-3-5-sonnet-20240620"),
		anthropicModel("claude-3-haiku-20240307"),
		anthropicModel("claude-sonnet-4-0"),
		anthropicModel("claude-opus-4-1-20250805"),
		anthropicModel("claude-3-5-sonnet-20241022"),
		anthropicModel("claude-sonnet-4-5-20250929"),
		anthropicModel("us.anthropic.claude-opus-5-5", "amazon-bedrock"),
		{
			...anthropicModel("gpt-5.6-luna", "openrouter"),
			name: "GPT 5.6 Luna",
			api: "openrouter",
		},
	]);

	expect(models.map(model => `${model.provider}/${model.id}`)).toEqual(["openrouter/gpt-5.6-luna"]);
});
