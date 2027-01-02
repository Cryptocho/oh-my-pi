import { expect, test } from "bun:test";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { MODELS_DEV_PROVIDER_DESCRIPTORS, mapModelsDevToModels } from "@oh-my-pi/pi-catalog/provider-models";
import { filterModelsDevCatalogRows } from "@oh-my-pi/pi-catalog/provider-models/models-dev-policies";
import { fixtureModel } from "./helpers/ucatalog1";

const bedrock = "amazon-bedrock";
function bedrockSpec(id: string, provider = bedrock) {
	return fixtureModel(id, "bedrock-converse-stream", provider, {
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	});
}

test("maps supported Bedrock profiles without exposing excluded Claude or tool-less rows", () => {
	const claude = "anthropic.claude-opus-5";
	const nova = "amazon.nova-pro-v1:0";
	const models = {
		[claude]: { name: "Claude Opus 5", tool_call: true, reasoning: true },
		[nova]: { name: "Nova Pro", tool_call: true, reasoning: false },
		[`${nova}-no-tools`]: { name: "Nova Pro without tools", tool_call: false, reasoning: false },
	};
	const mapped = mapModelsDevToModels({ [bedrock]: { models } }, MODELS_DEV_PROVIDER_DESCRIPTORS);
	expect(mapped.map(model => model.id)).toEqual([`us.${nova}`]);
});

test("filters only the unsupported provider/id pair", () => {
	const unsupported = "openai.gpt-5.4";
	const valid = "mistral.pixtral-large-2502-v1:0";
	const rows = [bedrockSpec(unsupported), bedrockSpec(valid), bedrockSpec(unsupported, "other-provider")];
	expect(filterModelsDevCatalogRows(rows)).toEqual([rows[1], rows[2]]);
});

test.each(["global.anthropic.claude-opus-5", "us-gov.anthropic.claude-opus-5"])(
	"resolves AWS cache, thinking, and stream policy for isolated %s specs",
	id => {
		expect(resolveModelPolicy(bedrockSpec(id)).compat).toMatchObject({
			promptCacheMode: "explicit",
			supportsLongPromptCacheRetention: true,
			promptCacheMinimumTokens: 512,
			promptCacheMaximumCheckpoints: 4,
			supportsForcedToolChoice: true,
			streamIdleTimeoutMs: 900_000,
			streamRevision: "possible",
			supportsSamplingParams: false,
			supportsThinkingBindingControls: true,
		});
	},
);

test.each(["5-5", "4-8"])("gates Opus %s prefix binding on both Bedrock and Anthropic", revision => {
	const claude = `claude-opus-${revision}`;
	for (const spec of [
		bedrockSpec(`global.anthropic.${claude}`),
		fixtureModel(claude, "anthropic-messages", "anthropic"),
	]) {
		expect(resolveModelPolicy(spec).thinking?.prefixBinding === true).toBe(revision === "5-5");
	}
});
