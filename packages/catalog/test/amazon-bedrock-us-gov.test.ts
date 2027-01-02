import { expect, test } from "bun:test";
import { MODELS_DEV_PROVIDER_DESCRIPTORS, mapModelsDevToModels } from "@oh-my-pi/pi-catalog/provider-models";

// Claude rows are excluded by the fork catalog; Nova remains selectable as its documented US profile.
test("keeps Claude out while mapping the Bedrock Nova foundation to its US profile", () => {
	const claude = "anthropic.claude-sonnet-4-5-20250929-v1:0";
	const nova = "amazon.nova-pro-v1:0";
	const source = {
		"amazon-bedrock": {
			models: {
				[claude]: { name: "Claude Sonnet 4.5", tool_call: true, reasoning: true },
				[nova]: { name: "Nova Pro", tool_call: true, reasoning: false },
			},
		},
	};
	const models = mapModelsDevToModels(source, MODELS_DEV_PROVIDER_DESCRIPTORS).filter(
		model => model.provider === "amazon-bedrock",
	);
	const ids = models.map(model => model.id);
	expect(ids).not.toContain(`eu.${claude}`);
	expect(ids).not.toContain(`us-gov.${claude}`);
	expect(ids).toContain(`us.${nova}`);
	expect(ids.some(id => id.startsWith("us-gov."))).toBe(false);
});

// Geo profile names normalize upstream spelling while retaining the provider's model identity.
test("names every geo inference profile with one suffix convention", () => {
	const source = {
		"amazon-bedrock": {
			models: {
				"au.amazon.nova-pro-v1:0": { name: "AU Amazon Nova Pro", tool_call: true },
				"ca.amazon.nova-lite-v1:0": { name: "Nova Lite (CA)", tool_call: true },
				"eu.mistral.pixtral-large-2502-v1:0": { name: "Pixtral Large (25.02) (EU)", tool_call: true },
				"global.amazon.nova-2-lite-v1:0": { name: "Nova 2 Lite", tool_call: true },
			},
		},
	};
	const names = Object.fromEntries(
		mapModelsDevToModels(source, MODELS_DEV_PROVIDER_DESCRIPTORS)
			.filter(model => model.provider === "amazon-bedrock")
			.map(model => [model.id, model.name]),
	);
	expect(names).toEqual({
		"au.amazon.nova-pro-v1:0": "Nova Pro (AU)",
		"ca.amazon.nova-lite-v1:0": "Nova Lite (Canada)",
		"eu.mistral.pixtral-large-2502-v1:0": "Pixtral Large (25.02) (EU)",
		"global.amazon.nova-2-lite-v1:0": "Nova 2 Lite (Global)",
	});
});
