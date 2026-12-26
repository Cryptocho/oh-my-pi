import { describe, expect, it } from "bun:test";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage } from "./helpers";

describe("live model synchronization before provider dispatch", () => {
	it("rebuilds model-specific context and dispatch options when preparation changes the active model", async () => {
		const modelA = createMockModel({ id: "preparation-a", provider: "openai", reasoning: true }).model;
		const modelB = createMockModel({ id: "preparation-b", provider: "openai", reasoning: true }).model;
		const hooks: { updateModelDuringPreparation?: () => void } = {};
		const preparedModels: string[] = [];
		const requests: Array<{ model: Model; options: SimpleStreamOptions | undefined }> = [];
		const agent = new Agent({
			initialState: {
				model: modelA,
				systemPrompt: ["Test"],
				thinkingLevel: ThinkingLevel.Low,
				tools: [],
				messages: [],
			},
			serviceTierResolver: model => (model.id === modelB.id ? "priority" : "flex"),
			transformProviderContext: (context, model) => {
				preparedModels.push(model.id);
				return context;
			},
			syncContextBeforeModelCall: (_context, _signal, preparedModel) => {
				if (preparedModel?.id === modelA.id) hooks.updateModelDuringPreparation?.();
			},
			streamFn: (model, _context, options) => {
				requests.push({ model, options });
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const message = createAssistantMessage([{ type: "text", text: "ok" }]);
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				});
				return stream;
			},
		});
		hooks.updateModelDuringPreparation = () => {
			agent.setModel(modelB);
			agent.setThinkingLevel(ThinkingLevel.High);
		};

		await agent.prompt("reprepare");

		expect(preparedModels).toEqual([modelA.id, modelB.id]);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.model.id).toBe(modelB.id);
		expect(requests[0]?.options?.reasoning).toBe(Effort.High);
		expect(requests[0]?.options?.serviceTier).toBe("priority");
	});
});
