import { describe, expect, it, vi } from "bun:test";
import { Effort, streamSimple, type Context, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { ComposerPredictionController } from "../src/modes/controllers/composer-prediction-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import { assistantMessage, messageTexts, useSessionHarness, userMessage } from "./helpers/agent-session-8";
import { captureFetch, createCodexTestToken, createCompletedCodexSse, sseResponse } from "../../ai/test/helpers/tai5";

const harness = useSessionHarness();

function controller(session: AgentSession): ComposerPredictionController {
	return new ComposerPredictionController({
		settings: session.settings,
		viewSession: session,
		focusedAgentId: undefined,
		composer: { text: () => "" } as unknown as InteractiveModeContext["composer"],
	});
}

function declinedPrediction(): EphemeralTurnResult {
	const message = assistantMessage("NO_PREDICTION");
	return { replyText: "NO_PREDICTION", assistantMessage: message, messages: [message] };
}

function lowEffortModel(model: Model): Model {
	return { ...model, thinking: { mode: "effort", efforts: [Effort.Low], defaultLevel: Effort.Low } };
}

function availableModels(session: AgentSession, models: Model[]): void {
	vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue(models);
}

function trackEphemeralRuns(session: AgentSession, count: number) {
	const settled = Array.from({ length: count }, () => Promise.withResolvers<void>());
	const originalRun = session.runEphemeralTurn.bind(session);
	let runIndex = 0;
	const run = vi.spyOn(session, "runEphemeralTurn").mockImplementation(async args => {
		const current = runIndex++;
		try {
			return await originalRun(args);
		} finally {
			settled[current]!.resolve();
		}
	});
	return { run, settled };
}

describe("composer prediction model role", () => {
	it("leaves an unset role on the existing active-model request path", () => {
		const { session } = harness.create({ settings: { "composer.predictions": true } });
		const run = vi.spyOn(session, "runEphemeralTurn").mockResolvedValue(declinedPrediction());

		controller(session).request();

		expect(run).toHaveBeenCalledTimes(1);
		const options = run.mock.calls[0]![0];
		expect(options).not.toHaveProperty("model");
		expect(options).not.toHaveProperty("reasoning");
		expect(options.minimizeEffort).toBe(true);
	});

	it("skips an unavailable configured role instead of falling back to the active model", () => {
		const { session } = harness.create({
			settings: {
				"composer.predictions": true,
				modelRoles: { prediction: "anthropic/not-available:low" },
			},
		});
		availableModels(session, [session.model!]);
		const run = vi.spyOn(session, "runEphemeralTurn");

		controller(session).request();

		expect(run).not.toHaveBeenCalled();
	});

	it("supports an explicit off effort on a configured model", () => {
		const prediction = createMockModel({ provider: "anthropic", id: "prediction-small", reasoning: true });
		const model = lowEffortModel(prediction.model);
		const { session } = harness.create({
			settings: {
				"composer.predictions": true,
				modelRoles: { prediction: "anthropic/prediction-small:off" },
			},
		});
		availableModels(session, [model]);
		const run = vi.spyOn(session, "runEphemeralTurn").mockResolvedValue(declinedPrediction());

		controller(session).request();

		expect(run).toHaveBeenCalledTimes(1);
		const options = run.mock.calls[0]![0];
		expect(options.model).toBe(model);
		expect(options.disableReasoning).toBe(true);
		expect(options).not.toHaveProperty("reasoning");
		expect(options).not.toHaveProperty("minimizeEffort");
	});

	it("skips a role whose explicit effort the selected model cannot honor", () => {
		const prediction = createMockModel({ provider: "anthropic", id: "prediction-no-reasoning" });
		const { session } = harness.create({
			settings: {
				"composer.predictions": true,
				modelRoles: { prediction: "anthropic/prediction-no-reasoning:low" },
			},
		});
		availableModels(session, [prediction.model]);
		const run = vi.spyOn(session, "runEphemeralTurn");

		controller(session).request();

		expect(run).not.toHaveBeenCalled();
	});

	it("does not retry a configured-model failure on the active model", async () => {
		const prediction = createMockModel({ provider: "anthropic", id: "prediction-small", reasoning: true });
		const model = lowEffortModel(prediction.model);
		const { session } = harness.create({
			settings: {
				"composer.predictions": true,
				modelRoles: { prediction: "anthropic/prediction-small:low" },
			},
		});
		availableModels(session, [model]);
		const run = vi
			.spyOn(session, "runEphemeralTurn")
			.mockRejectedValue(new Error("prediction model context overflow"));

		controller(session).request();
		await Bun.sleep(0);

		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0]![0].model).toBe(model);
	});

	it("uses the selected model's default effort without inheriting the active session's reasoning-off state", async () => {
		const prediction = createMockModel({
			provider: "anthropic",
			id: "prediction-small",
			reasoning: true,
			responses: [{ content: ["NO_PREDICTION"] }],
		});
		const model = lowEffortModel(prediction.model);
		const requests: Array<{ model: Model; options?: SimpleStreamOptions }> = [];
		const { session } = harness.create({
			settings: {
				"composer.predictions": true,
				modelRoles: { prediction: "anthropic/prediction-small" },
			},
			config: {
				sideStreamFn: (requestModel, context, options) => {
					requests.push({ model: requestModel, options });
					return prediction.stream(requestModel, context, options);
				},
			},
		});
		availableModels(session, [model]);
		session.agent.setDisableReasoning(true);
		const { settled } = trackEphemeralRuns(session, 1);

		controller(session).request();
		await settled[0]!.promise;

		expect(requests).toHaveLength(1);
		expect(requests[0]!.model).toBe(model);
		expect(requests[0]!.options?.reasoning).toBe(Effort.Low);
		expect(requests[0]!.options?.disableReasoning).toBe(false);
		expect(requests[0]!.options?.minimizeEffort).toBe(false);
	});

	it("sends the configured model and effort through composer prediction to the mocked Codex wire", async () => {
		const bundled = getBundledModel("openai-codex", "gpt-6-luna");
		if (!bundled) throw new Error("Expected bundled openai-codex/gpt-6-luna");
		const model = { ...bundled, preferWebsockets: false };
		const fetch = captureFetch(() => sseResponse(createCompletedCodexSse("NO_PREDICTION")));
		const contexts: Context[] = [];
		const initialMessages = [userMessage("Original question"), assistantMessage("Original answer")];
		const { session } = harness.create({
			settings: {
				"composer.predictions": true,
				modelRoles: { prediction: "openai-codex/gpt-6-luna:low" },
			},
			messages: initialMessages,
			config: {
				sideStreamFn: (requestModel, context, options) => {
					contexts.push(context);
					return streamSimple(requestModel, context, {
						...options,
						apiKey: createCodexTestToken(),
						fetch,
					});
				},
			},
		});
		availableModels(session, [model]);
		session.agent.setDisableReasoning(true);
		const activeModel = session.model;
		const originalHistory = session.messages;
		const { run, settled } = trackEphemeralRuns(session, 2);
		const predictions = controller(session);

		predictions.request();
		await settled[0]!.promise;
		await Bun.sleep(0);
		expect(session.messages).toEqual(originalHistory);
		session.agent.appendMessage(userMessage("A later request"));
		const nextHistory = session.messages;
		predictions.request();
		await settled[1]!.promise;
		await Bun.sleep(0);

		expect(fetch.requests).toHaveLength(2);
		for (const request of fetch.requests) {
			expect(request.body.model).toBe(model.requestModelId ?? model.id);
			expect(request.body.reasoning).toMatchObject({ effort: "low" });
		}
		const cacheKey = fetch.requests[0]!.body.prompt_cache_key;
		expect(typeof cacheKey).toBe("string");
		expect(cacheKey).not.toBe("");
		expect(cacheKey).toBe(fetch.requests[1]!.body.prompt_cache_key);
		expect(messageTexts(contexts[0]!.messages)).toContain("Original question");
		expect(messageTexts(contexts[0]!.messages)).toContain("Original answer");
		expect(contexts[1]!.systemPrompt).toEqual(contexts[0]!.systemPrompt);
		expect(contexts[1]!.messages.slice(0, 2)).toEqual(contexts[0]!.messages.slice(0, 2));
		expect(messageTexts(contexts[1]!.messages)).toContain("A later request");
		expect(session.messages).toEqual(nextHistory);
		expect(session.model).toBe(activeModel);
		expect(run).toHaveBeenCalledTimes(2);
		for (const [options] of run.mock.calls) {
			expect(options.model).toBe(model);
			expect(options.reasoning).toBe(Effort.Low);
			expect(options.disableReasoning).toBe(false);
			expect(options.maxTokens).toBeUndefined();
			expect(options.minimizeEffort).toBeUndefined();
		}
	});
});
