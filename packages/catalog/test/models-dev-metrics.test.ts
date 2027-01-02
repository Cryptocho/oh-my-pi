import { expect, test } from "bun:test";
import { mapModelsDevToModels } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

test("models.dev metrics survive catalog mapping", () => {
	const payload = { fixture: { models: { "metrics-test": { tool_call: true, int: 63.1, tps: 56.6 } } } };
	const [model] = mapModelsDevToModels(payload, [
		{
			modelsDevKey: "fixture",
			providerId: "fixture-provider",
			api: "openai-completions",
			baseUrl: "https://models.example/v1",
		},
	]);
	expect(model).toMatchObject({ id: "metrics-test", provider: "fixture-provider", int: 63.1, tps: 56.6 });
});
