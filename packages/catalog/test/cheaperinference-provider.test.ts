import { describe, expect, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { cheaperInferenceModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch, restoreEnvAfterEach } from "./helpers/ucatalog2";

restoreEnvAfterEach("CHEAPER_INFERENCE_API_KEY");

describe("CheaperInference provider support", () => {
	test("registers env resolution and validates API-key login against /v1/models", async () => {
		Bun.env.CHEAPER_INFERENCE_API_KEY = "ci_live_test-key";
		expect(getEnvApiKey("cheaperinference")).toBe("ci_live_test-key");
		expect(PROVIDER_DESCRIPTORS.find(item => item.providerId === "cheaperinference")).toMatchObject({
			defaultModel: "deepseek-v4.1-flash-1214",
			dynamicModelsAuthoritative: true,
		});
		expect(getOAuthProviders().find(item => item.id === "cheaperinference")).toMatchObject({
			name: "CheaperInference",
			available: true,
		});
		const requests: string[] = [];
		const key = await getProviderDefinition("cheaperinference")?.login?.({
			onAuth: () => {},
			onPrompt: async () => "ci_live_pasted-key",
			fetch: async (input, init) => {
				requests.push(`${String(input)} ${new Headers(init?.headers).get("Authorization")}`);
				return Response.json({ data: [] });
			},
		});
		expect(key).toBe("ci_live_pasted-key");
		expect(requests).toEqual(["https://api.cheaperinference.com/v1/models Bearer ci_live_pasted-key"]);
	});

	test("discovers canonical IDs, endpoint-compatible APIs, limits, capabilities, and USD pricing", async () => {
		const { fetch, calls } = listFetch([
			{
				id: "deepseek-v4.1-flash-1214",
				name: "DeepSeek V4.1 Flash",
				type: "text",
				endpoint: "/v1/responses",
				supported_endpoints: ["/v1/chat/completions", "/v1/responses"],
				context_length: 1_000_000,
				max_output_tokens: 64_000,
				capabilities: { vision: true, reasoning: true, streaming: true },
				features: ["tool-use"],
				pricing: {
					input_per_million: "0.15",
					output_per_million: "0.25",
					cache_read_input_per_million: "0.015",
					cache_write_input_per_million: "0.15",
				},
			},
			{
				id: "gpt-5.4",
				type: "text",
				supported_endpoints: ["/v1/chat/completions"],
				capabilities: { streaming: true, reasoning: false, vision: false },
				features: [],
			},
			{
				id: "chat-preferred",
				type: "text",
				endpoint: "/v1/chat/completions",
				supported_endpoints: ["/v1/chat/completions", "/v1/responses"],
				capabilities: { streaming: true },
			},
			{
				id: "claude-opus-4.6",
				type: "text",
				endpoint: "/v1/messages",
				supported_endpoints: ["/v1/messages"],
				capabilities: { streaming: true, reasoning: true },
				features: ["tool-use"],
			},
			{
				id: "not-streaming",
				type: "text",
				supported_endpoints: ["/v1/chat/completions"],
				capabilities: { streaming: false },
			},
			{
				id: "some-embedding",
				type: "embedding",
				supported_endpoints: ["/v1/embeddings"],
				capabilities: { streaming: false },
			},
		]);
		const options = cheaperInferenceModelManagerOptions({ apiKey: "ci_live_test-key", fetch });
		const models = await discoverById(options);

		expect(calls).toMatchObject([
			{
				url: "https://api.cheaperinference.com/v1/models",
				authorization: "Bearer ci_live_test-key",
			},
		]);
		expect(models.get("deepseek-v4.1-flash-1214")).toMatchObject({
			id: "deepseek-v4.1-flash-1214",
			api: "openai-responses",
			provider: "cheaperinference",
			baseUrl: "https://api.cheaperinference.com/v1",
			name: "DeepSeek V4.1 Flash",
			reasoning: true,
			input: ["text", "image"],
			supportsTools: true,
			contextWindow: 1_000_000,
			maxTokens: 64_000,
			cost: { input: 0.15, output: 0.25, cacheRead: 0.015, cacheWrite: 0.15 },
		});
		expect(models.get("gpt-5.4")).toMatchObject({
			api: "openai-completions",
			reasoning: false,
			supportsTools: false,
		});
		expect(models.get("chat-preferred")?.api).toBe("openai-completions");
		expect(models.get("claude-opus-4.6")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: "https://api.cheaperinference.com",
			supportsTools: true,
		});
		expect(models.has("not-streaming")).toBe(false);
		expect(models.has("some-embedding")).toBe(false);
	});
});
