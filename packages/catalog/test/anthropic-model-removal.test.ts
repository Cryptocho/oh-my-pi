import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { isExcludedModel, roleDefaultModels } from "@oh-my-pi/pi-catalog/compat/behavior";
import { fingerprintStaticModels } from "@oh-my-pi/pi-catalog/model-manager";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModels, getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import * as path from "node:path";
import { spec, withTempDir } from "./helpers/ucatalog2";

test("excludes Anthropic class models across direct and hosted provider names", () => {
	expect(isExcludedModel("anthropic", "claude-opus-5-5")).toBe(true);
	expect(isExcludedModel("amazon-bedrock", "us.anthropic.claude-opus-5-5")).toBe(true);
	expect(isExcludedModel("github-copilot", "claude-sonnet-5.5")).toBe(true);
	expect(isExcludedModel("gitlab-duo", "duo-chat-opus-4-6")).toBe(true);
	expect(isExcludedModel("nanogpt", "deepclaude")).toBe(true);
	expect(isExcludedModel("openrouter", "openai/gpt-5.6-luna")).toBe(false);
	expect(isExcludedModel("openrouter", "deepseek/deepseek-v4.1-flash")).toBe(false);
});

test("the generated bundle and runtime descriptors contain no direct or hosted Claude models", () => {
	for (const provider of getBundledProviders()) {
		for (const model of getBundledModels(provider)) {
			expect(model.identity.class, `${provider}/${model.id}`).not.toBe("anthropic");
		}
	}
	expect(PROVIDER_DESCRIPTORS.some(descriptor => descriptor.providerId === "anthropic")).toBe(false);
	expect(DEFAULT_MODEL_PER_PROVIDER.anthropic).toBeUndefined();
	for (const [provider, model] of Object.entries(DEFAULT_MODEL_PER_PROVIDER)) {
		expect(isExcludedModel(provider, model), `${provider}/${model}`).toBe(false);
	}
	expect(getBundledModels("gitlab-duo").some(model => /^duo-chat-(?:opus|sonnet|haiku)-/.test(model.id))).toBe(false);
	expect(getBundledModels("nanogpt").some(model => model.id === "deepclaude")).toBe(false);
	expect(
		Object.values(roleDefaultModels())
			.flat()
			.filter(selector => /claude|opus|sonnet|haiku|fable|mythos/i.test(selector)),
	).toEqual([]);
});

test("live hosted discovery drops Claude while retaining non-Claude models", async () => {
	await withTempDir(async dir => {
		const result = await resolveProviderModels(
			{
				providerId: "openrouter",
				cacheDbPath: path.join(dir, "models.db"),
				staticModels: [],
				dynamicModelsAuthoritative: true,
				fetchDynamicModels: async () => [
					spec("openrouter", "openrouter", "anthropic/claude-opus-5.5"),
					spec("openrouter", "openrouter", "openai/gpt-5.6-luna"),
				],
			},
			"online",
		);
		expect(result.models.map(model => model.id)).toEqual(["openai/gpt-5.6-luna"]);
	});
});

test("live discovery excludes GitLab Duo aliases that do not carry Claude in their ids", async () => {
	await withTempDir(async dir => {
		const result = await resolveProviderModels(
			{
				providerId: "gitlab-duo",
				cacheDbPath: path.join(dir, "models.db"),
				staticModels: [],
				dynamicModelsAuthoritative: true,
				fetchDynamicModels: async () => [
					spec("anthropic-messages", "gitlab-duo", "duo-chat-opus-4-6"),
					spec("openai-completions", "gitlab-duo", "duo-chat-gpt-5-1"),
				],
			},
			"online",
		);
		expect(result.models.map(model => model.id)).toEqual(["duo-chat-gpt-5-1"]);
	});
});

test("an offline cached hosted Claude row is not restored into the roster", async () => {
	await withTempDir(async dir => {
		const cacheDbPath = path.join(dir, "models.db");
		const now = Date.now();
		const model = buildModel(spec("openrouter", "openrouter", "anthropic/claude-opus-5.5"));
		writeModelCache("openrouter", now, [model], true, fingerprintStaticModels([]), cacheDbPath, []);
		const result = await resolveProviderModels(
			{ providerId: "openrouter", staticModels: [], cacheDbPath, now: () => now },
			"offline",
		);
		expect(result.models).toEqual([]);
	});
});
