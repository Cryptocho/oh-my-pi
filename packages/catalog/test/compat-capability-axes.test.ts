import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { requiresNativeTools, requiresToolFreeHistoryForToolOptOut } from "@oh-my-pi/pi-catalog/compat/tools";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { fixtureModel } from "./helpers/ucatalog1";

const fixture = (api: Api, provider: string) => buildModel(fixtureModel("fixture-model", api, provider));

test("transports that cannot encode output limits are omitted", () => {
	expect(supportsOutputTokenLimit(fixture("openai-codex-responses", "openai-codex"))).toBe(false);
	expect(supportsOutputTokenLimit(fixture("cursor-agent", "cursor"))).toBe(false);
	expect(supportsOutputTokenLimit(fixture("gitlab-duo-agent", "gitlab-duo-agent"))).toBe(false);
	// Model-level omitMaxOutputTokens still vetoes through the same helper.
	expect(
		supportsOutputTokenLimit(
			buildModel(fixtureModel("fixture-model", "openai-completions", "ollama-cloud", { omitMaxOutputTokens: true })),
		),
	).toBe(false);
	// Providers riding encoding-capable apis are unaffected.
	expect(supportsOutputTokenLimit(fixture("anthropic-messages", "gitlab-duo"))).toBe(true);
	expect(supportsOutputTokenLimit(fixture("anthropic-messages", "anthropic"))).toBe(true);
});

test("requiresNativeTools marks only cursor-agent transports", () => {
	expect(requiresNativeTools(fixture("cursor-agent", "cursor"))).toBe(true);
	expect(requiresNativeTools(fixture("anthropic-messages", "gitlab-duo"))).toBe(false);
});

test("requiresToolFreeHistoryForToolOptOut marks only bedrock-converse-stream", () => {
	expect(requiresToolFreeHistoryForToolOptOut(fixture("bedrock-converse-stream", "amazon-bedrock"))).toBe(true);
	expect(requiresToolFreeHistoryForToolOptOut(fixture("anthropic-messages", "anthropic"))).toBe(false);
});
