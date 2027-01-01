import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type {
	AgentContext,
	AgentEvent,
	AgentFinalReview,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	StreamFn,
} from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, Context, EventStream, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage, createUserMessage } from "./helpers";

function toLlm(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(message): message is Message =>
			message.role === "assistant" ||
			message.role === "user" ||
			message.role === "developer" ||
			message.role === "toolResult",
	);
}

function responseStream(message: AssistantMessage, streamText = false): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		if (streamText && message.content.length === 1 && message.content[0]?.type === "text") {
			const text = message.content[0].text;
			const partial = createAssistantMessage([{ type: "text", text: "" }]);
			stream.push({ type: "start", partial });
			stream.push({ type: "text_start", contentIndex: 0, partial });
			const block = partial.content[0];
			if (block?.type === "text") {
				for (const char of text) {
					block.text += char;
					stream.push({ type: "text_delta", contentIndex: 0, delta: char, partial });
				}
				stream.push({ type: "text_end", contentIndex: 0, content: text, partial });
			}
		} else {
			stream.push({ type: "start", partial: message });
		}
		stream.push({
			type: "done",
			reason: message.stopReason === "toolUse" || message.stopReason === "length" ? message.stopReason : "stop",
			message,
		});
	});
	return stream;
}

async function yieldToEventConsumer(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

function cursorResolvedStream(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const call = message.content.find(block => block.type === "toolCall");
	const callIndex = message.content.findIndex(block => block.type === "toolCall");
	const afterTool = message.content.find((block, index) => index > callIndex && block.type === "text");
	if (call?.type !== "toolCall" || afterTool?.type !== "text")
		throw new Error("Cursor fixture needs a tool call and final text");
	const cursorCall = call as Extract<AssistantMessage["content"][number], { type: "toolCall" }> & {
		[kCursorExecResolved]?: true;
	};
	cursorCall[kCursorExecResolved] = true;
	queueMicrotask(() => {
		void (async () => {
			const partial = createAssistantMessage([]);
			const emit = async (event: Parameters<AssistantMessageEventStream["push"]>[0]) => {
				stream.push(event);
				await yieldToEventConsumer();
			};
			const beforeTool = { type: "text" as const, text: "interim before cursor" };
			await emit({ type: "start", partial });
			partial.content.push(beforeTool);
			await emit({ type: "text_start", contentIndex: 0, partial });
			await emit({ type: "text_delta", contentIndex: 0, delta: beforeTool.text, partial });
			await emit({ type: "text_end", contentIndex: 0, content: beforeTool.text, partial });
			const contentIndex = partial.content.length;
			partial.content.push(call);
			await emit({ type: "toolcall_start", contentIndex, partial });
			await emit({ type: "toolcall_end", contentIndex, toolCall: call, partial });
			const finalIndex = partial.content.length;
			partial.content.push(afterTool);
			await emit({ type: "text_start", contentIndex: finalIndex, partial });
			await emit({ type: "text_delta", contentIndex: finalIndex, delta: afterTool.text, partial });
			await emit({ type: "text_end", contentIndex: finalIndex, content: afterTool.text, partial });
			stream.push({
				type: "done",
				reason: message.stopReason === "toolUse" || message.stopReason === "length" ? message.stopReason : "stop",
				message,
			});
		})();
	});
	return stream;
}

function multiCursorResolvedStream(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const calls = message.content.filter(
		(block): block is Extract<AssistantMessage["content"][number], { type: "toolCall" }> => block.type === "toolCall",
	);
	if (calls.length !== 2) throw new Error("Cursor fixture needs two tool calls");
	for (const call of calls) {
		(call as typeof call & { [kCursorExecResolved]?: true })[kCursorExecResolved] = true;
	}
	queueMicrotask(() => {
		void (async () => {
			const partial = createAssistantMessage([]);
			const emit = async (event: Parameters<AssistantMessageEventStream["push"]>[0]) => {
				stream.push(event);
				await yieldToEventConsumer();
			};
			const addText = async (text: string) => {
				const contentIndex = partial.content.length;
				const block = { type: "text" as const, text };
				partial.content.push(block);
				await emit({ type: "text_start", contentIndex, partial });
				await emit({ type: "text_delta", contentIndex, delta: text, partial });
				await emit({ type: "text_end", contentIndex, content: text, partial });
			};
			const addCall = async (call: (typeof calls)[number]) => {
				const contentIndex = partial.content.length;
				partial.content.push(call);
				await emit({ type: "toolcall_start", contentIndex, partial });
				await emit({ type: "toolcall_end", contentIndex, toolCall: call, partial });
			};
			await emit({ type: "start", partial });
			await addText("before first tool");
			await addCall(calls[0]!);
			await addText("between tools");
			const image = { type: "image" as const, data: "AQID", mimeType: "image/png" };
			const imageIndex = partial.content.length;
			partial.content.push(image);
			await emit({ type: "image_end", contentIndex: imageIndex, content: image, partial });
			await addCall(calls[1]!);
			await addText("after second tool");
			stream.push({ type: "done", reason: "stop", message });
		})();
	});
	return stream;
}

function resultOnlyStream(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	stream.end(message);
	return stream;
}

function scriptedProvider(
	responses: AssistantMessage[],
	contexts: Context[] = [],
	streamText = false,
	endWithResult = false,
): StreamFn {
	let index = 0;
	return (_model, context) => {
		contexts.push(context);
		const message = responses[index++];
		if (!message) throw new Error(`Unexpected provider call ${index}`);
		return endWithResult ? resultOnlyStream(message) : responseStream(message, streamText && index === 1);
	};
}

function makeLoop(
	responses: AssistantMessage[],
	finalReview: AgentFinalReview,
	options: {
		signal?: AbortSignal;
		tools?: AgentTool[];
		streamText?: boolean;
		endWithResult?: boolean;
		onTurnEnd?: (messages: AgentMessage[]) => void;
		getBoundaryMessages?: AgentLoopConfig["getBoundaryMessages"];
		steering?: AgentMessage[];
	} = {},
) {
	const model = createMockModel({ responses: [] }).model;
	const contexts: Context[] = [];
	const steering = options.steering ?? [];
	const context: AgentContext = { systemPrompt: ["system"], messages: [], tools: options.tools };
	const config: AgentLoopConfig = {
		model,
		convertToLlm: toLlm,
		finalReview,
		getSteeringMessages: async () => steering.splice(0),
		...(options.getBoundaryMessages ? { getBoundaryMessages: options.getBoundaryMessages } : {}),
		...(options.onTurnEnd ? { onTurnEnd: messages => options.onTurnEnd?.(messages) } : {}),
	};
	const stream = agentLoop(
		[createUserMessage("answer")],
		context,
		config,
		options.signal,
		scriptedProvider(responses, contexts, options.streamText, options.endWithResult),
	);
	return { stream, contexts };
}

type PublicAgentStream = EventStream<AgentEvent, AgentMessage[]>;

async function collectEvents(stream: PublicAgentStream): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function assistantText(message: AgentMessage): string {
	if (message.role !== "assistant" || !Array.isArray(message.content)) return "";
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

describe("final candidate publication review", () => {
	it("keeps ordinary streaming unchanged while final review is disabled", async () => {
		const text = "stream this answer";
		const finalReview: AgentFinalReview = {
			enabled: () => false,
			async review() {
				throw new Error("disabled review must not run");
			},
		};
		const loop = makeLoop([createAssistantMessage([{ type: "text", text }])], finalReview, { streamText: true });
		const events = await collectEvents(loop.stream);
		const deltas = events.flatMap(event =>
			event.type === "message_update" && event.assistantMessageEvent.type === "text_delta"
				? [event.assistantMessageEvent.delta]
				: [],
		);
		expect(deltas).toEqual([...text]);
	});

	it("withholds rejected streamed text and retries through ordinary steering", async () => {
		const correction = { ...createUserMessage("advisor correction"), attribution: "agent" as const };
		const candidates: AssistantMessage[] = [];
		const reviewContexts: AgentMessage[][] = [];
		const discarded: AssistantMessage[] = [];
		const turnEnds: AgentMessage[][] = [];
		const steering: AgentMessage[] = [];
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review(messages, candidate) {
				candidates.push(candidate);
				reviewContexts.push(messages);
				if (candidates.length === 1) steering.push(correction);
			},
			onDiscard: candidate => discarded.push(candidate),
		};
		const responses = [
			createAssistantMessage([{ type: "text", text: "draft secret" }]),
			createAssistantMessage([{ type: "text", text: "approved answer" }]),
		];
		const loop = makeLoop(responses, finalReview, {
			streamText: true,
			onTurnEnd: messages => turnEnds.push(messages),
			steering,
		});
		const eventsPromise = collectEvents(loop.stream);
		const events = await eventsPromise;
		const result = await loop.stream.result();

		expect(JSON.stringify(events)).not.toContain("draft secret");
		expect(result.map(assistantText).filter(Boolean)).toEqual(["approved answer"]);
		expect(
			events.some(
				event =>
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "text_delta" &&
					event.assistantMessageEvent.delta === "approved answer",
			),
		).toBe(true);
		expect(candidates.map(assistantText)).toEqual(["draft secret", "approved answer"]);
		expect(discarded).toEqual([candidates[0]]);
		expect(loop.contexts).toHaveLength(2);
		expect(loop.contexts[1]?.messages.at(-1)).toMatchObject({ role: "user", content: "advisor correction" });
		expect(reviewContexts[1]?.some(message => assistantText(message).includes("draft secret"))).toBe(false);
		expect(
			reviewContexts[1]?.some(message => message.role === "user" && message.content === "advisor correction"),
		).toBe(true);
		expect(turnEnds).toHaveLength(1);
		expect(turnEnds[0]?.some(message => assistantText(message).includes("draft secret"))).toBe(false);
	});

	it("polls stop-boundary messages before publishing a reviewed candidate", async () => {
		const correction = { ...createUserMessage("boundary correction"), attribution: "agent" as const };
		const candidates: AssistantMessage[] = [];
		const discarded: AssistantMessage[] = [];
		let correctionReady = false;
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review(_messages, candidate) {
				candidates.push(candidate);
				if (candidates.length === 1) correctionReady = true;
			},
			onDiscard: candidate => discarded.push(candidate),
		};
		const phases: string[] = [];
		const loop = makeLoop(
			[
				createAssistantMessage([{ type: "text", text: "stale boundary candidate" }]),
				createAssistantMessage([{ type: "text", text: "accepted after boundary steer" }]),
			],
			finalReview,
			{
				getBoundaryMessages: async phase => {
					phases.push(phase);
					if (phase !== "stop" || !correctionReady) return [];
					correctionReady = false;
					return [correction];
				},
			},
		);
		const events = await collectEvents(loop.stream);

		expect(phases).toContain("stop");
		expect(JSON.stringify(events)).not.toContain("stale boundary candidate");
		expect(discarded).toEqual([candidates[0]]);
		expect(loop.contexts[1]?.messages.at(-1)).toMatchObject({ role: "user", content: "boundary correction" });
		expect(candidates.map(assistantText)).toEqual(["stale boundary candidate", "accepted after boundary steer"]);
	});

	it("includes provider-accepted live steering in review evidence without changing provider context", async () => {
		const accepted = createUserMessage("new user instruction");
		const steering: AgentMessage[] = [];
		const reviewMessages: AgentMessage[][] = [];
		const providerContexts: Context[] = [];
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review(messages) {
				reviewMessages.push([...messages]);
			},
		};
		const model = createMockModel({ responses: [] }).model;
		const config: AgentLoopConfig = {
			model,
			convertToLlm: toLlm,
			finalReview,
			getSteeringMessages: async () => steering.splice(0),
			waitForSteeringMessages: async () => {},
		};
		let calls = 0;
		const stream = agentLoop(
			[createUserMessage("existing conversation")],
			{ systemPrompt: ["system"], messages: [] },
			config,
			undefined,
			async (_requestedModel, context, options) => {
				providerContexts.push(context);
				if (calls++ === 0) {
					steering.push(accepted);
					const claim = await options?.liveSteering?.claim(new AbortController().signal);
					claim?.accept();
				}
				return responseStream(createAssistantMessage([{ type: "text", text: `answer ${calls}` }]));
			},
		);
		await collectEvents(stream);

		const hasAccepted = (messages: readonly AgentMessage[]) =>
			messages.filter(message => message.role === "user" && message.content === "new user instruction").length;
		expect({ calls, reviewCount: reviewMessages.length }).toEqual({ calls: 2, reviewCount: 2 });
		expect(reviewMessages.map(hasAccepted)).toEqual([1, 1]);
		expect(hasAccepted(providerContexts[0]!.messages)).toBe(0);
		expect(hasAccepted(providerContexts[1]!.messages)).toBe(1);
	});

	it("records an ordinary steering correction once across later tool rounds", async () => {
		const schema = type({});
		let toolExecutions = 0;
		const work: AgentTool<typeof schema> = {
			name: "work",
			label: "work",
			description: "run the correction step",
			parameters: schema,
			async execute() {
				toolExecutions++;
				return { content: [{ type: "text", text: "tool result" }] };
			},
		};
		let reviewed = 0;
		const steering: AgentMessage[] = [];
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review() {
				reviewed++;
				if (reviewed === 1) steering.push({ ...createUserMessage("one-shot correction"), attribution: "agent" });
			},
		};
		const loop = makeLoop(
			[
				createAssistantMessage([{ type: "text", text: "first draft" }]),
				createAssistantMessage([{ type: "toolCall", id: "work-1", name: "work", arguments: {} }], "toolUse"),
				createAssistantMessage([{ type: "text", text: "corrected after tool" }]),
			],
			finalReview,
			{ tools: [work], steering },
		);
		const events = await collectEvents(loop.stream);

		expect(toolExecutions).toBe(1);
		expect(loop.contexts).toHaveLength(3);
		expect(
			loop.contexts[1]?.messages.some(
				message => message.role === "user" && message.content === "one-shot correction",
			),
		).toBe(true);
		expect(
			loop.contexts[2]?.messages.some(
				message => message.role === "user" && message.content === "one-shot correction",
			),
		).toBe(true);
		expect(
			loop.contexts[2]?.messages.filter(
				message => message.role === "user" && message.content === "one-shot correction",
			),
		).toHaveLength(1);
		expect(JSON.stringify(events)).not.toContain("first draft");
	});

	it("keeps tool-turn interim output visible and executes tools before reviewing the final answer", async () => {
		const schema = type({});
		let toolExecutions = 0;
		const work: AgentTool<typeof schema> = {
			name: "work",
			label: "work",
			description: "run work",
			parameters: schema,
			async execute() {
				toolExecutions++;
				return { content: [{ type: "text", text: "tool done" }] };
			},
		};
		const reviewTexts: string[] = [];
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review(_messages, candidate) {
				reviewTexts.push(assistantText(candidate));
				expect(toolExecutions).toBe(1);
				return undefined;
			},
		};
		const toolTurn = createAssistantMessage(
			[
				{ type: "text", text: "interim before tool" },
				{ type: "toolCall", id: "work-1", name: "work", arguments: {} },
			],
			"toolUse",
		);
		const loop = makeLoop(
			[toolTurn, createAssistantMessage([{ type: "text", text: "final after tool" }])],
			finalReview,
			{ tools: [work] },
		);
		const events = await collectEvents(loop.stream);

		expect(toolExecutions).toBe(1);
		expect(reviewTexts).toEqual(["final after tool"]);
		expect(
			events.some(
				event => event.type === "message_end" && assistantText(event.message).includes("interim before tool"),
			),
		).toBe(true);
		expect(
			events.some(
				event =>
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "text_delta" &&
					event.assistantMessageEvent.delta === "interim before tool",
			),
		).toBe(true);
	});

	it("gates provider end(result) candidates without leaking or duplicating them", async () => {
		const reviewed: AssistantMessage[] = [];
		const discarded: AssistantMessage[] = [];
		const steering: AgentMessage[] = [];
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review(_messages, candidate) {
				reviewed.push(candidate);
				if (reviewed.length === 1) steering.push(createUserMessage("rewrite"));
			},
			onDiscard: candidate => discarded.push(candidate),
		};
		const loop = makeLoop(
			[
				createAssistantMessage([{ type: "text", text: "end-result secret" }]),
				createAssistantMessage([{ type: "text", text: "end-result accepted" }]),
			],
			finalReview,
			{ endWithResult: true, steering },
		);
		const events = await collectEvents(loop.stream);

		expect(JSON.stringify(events)).not.toContain("end-result secret");
		expect(reviewed.map(assistantText)).toEqual(["end-result secret", "end-result accepted"]);
		expect(discarded).toEqual([reviewed[0]]);
		expect(
			events.filter(event => event.type === "message_end" && assistantText(event.message) === "end-result accepted"),
		).toHaveLength(1);
	});

	it("holds Cursor final text after resolved tool events until review accepts it", async () => {
		const candidate = createAssistantMessage(
			[
				{ type: "text", text: "interim before cursor" },
				{ type: "toolCall", id: "cursor-1", name: "cursorExec", arguments: {} },
				{ type: "text", text: "CURSOR-FINAL-SECRET" },
			],
			"stop",
		);
		const reviewStarted = Promise.withResolvers<void>();
		const releaseReview = Promise.withResolvers<void>();
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review(_messages, reviewedCandidate) {
				expect(assistantText(reviewedCandidate)).toContain("CURSOR-FINAL-SECRET");
				reviewStarted.resolve();
				await releaseReview.promise;
				return undefined;
			},
		};
		const model = createMockModel({ responses: [] }).model;
		const stream = agentLoop(
			[createUserMessage("run cursor work")],
			{ systemPrompt: ["system"], messages: [] },
			{ model, convertToLlm: toLlm, finalReview },
			undefined,
			() => cursorResolvedStream(candidate),
		);
		const events: AgentEvent[] = [];
		const eventsPromise = (async () => {
			for await (const event of stream) events.push(event);
		})();
		await reviewStarted.promise;
		await Promise.resolve();
		expect(JSON.stringify(events)).not.toContain("CURSOR-FINAL-SECRET");
		expect(
			events.some(event => event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_end"),
		).toBe(true);
		expect(
			events.some(
				event =>
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "text_delta" &&
					event.assistantMessageEvent.delta === "interim before cursor",
			),
		).toBe(true);
		releaseReview.resolve();
		await eventsPromise;
		expect(
			events.some(
				event =>
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "text_delta" &&
					event.assistantMessageEvent.delta === "CURSOR-FINAL-SECRET",
			),
		).toBe(true);
	});

	it("streams a two-tool Cursor prefix once and does not duplicate an image before the second tool", async () => {
		const candidate = createAssistantMessage(
			[
				{ type: "text", text: "before first tool" },
				{ type: "toolCall", id: "cursor-1", name: "cursorExec", arguments: {} },
				{ type: "text", text: "between tools" },
				{ type: "image", data: "AQID", mimeType: "image/png" },
				{ type: "toolCall", id: "cursor-2", name: "cursorExec", arguments: {} },
				{ type: "text", text: "after second tool" },
			],
			"stop",
		);
		const reviewStarted = Promise.withResolvers<void>();
		const releaseReview = Promise.withResolvers<void>();
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review() {
				reviewStarted.resolve();
				await releaseReview.promise;
				return undefined;
			},
		};
		const model = createMockModel({ responses: [] }).model;
		const stream = agentLoop(
			[createUserMessage("run cursor work")],
			{ systemPrompt: ["system"], messages: [] },
			{ model, convertToLlm: toLlm, finalReview },
			undefined,
			() => multiCursorResolvedStream(candidate),
		);
		const events: AgentEvent[] = [];
		const eventsPromise = (async () => {
			for await (const event of stream) events.push(event);
		})();
		await reviewStarted.promise;
		await Promise.resolve();
		const interimDeltas = events.flatMap(event =>
			event.type === "message_update" && event.assistantMessageEvent.type === "text_delta"
				? [event.assistantMessageEvent.delta]
				: [],
		);
		expect(interimDeltas).toEqual(["before first tool", "between tools"]);
		expect(events.filter(event => event.type === "message_start" && event.message.role === "assistant")).toHaveLength(
			1,
		);
		expect(
			events.filter(event => event.type === "message_update" && event.assistantMessageEvent.type === "image_end"),
		).toHaveLength(1);
		expect(JSON.stringify(events)).not.toContain("after second tool");

		releaseReview.resolve();
		await eventsPromise;
		const finalDeltas = events.flatMap(event =>
			event.type === "message_update" && event.assistantMessageEvent.type === "text_delta"
				? [event.assistantMessageEvent.delta]
				: [],
		);
		expect(finalDeltas).toEqual(["before first tool", "between tools", "after second tool"]);
		expect(events.filter(event => event.type === "message_start" && event.message.role === "assistant")).toHaveLength(
			1,
		);
		expect(
			events.filter(event => event.type === "message_update" && event.assistantMessageEvent.type === "image_end"),
		).toHaveLength(1);
	});

	it("publishes accepted images through image_end after review", async () => {
		const imageMessage = createAssistantMessage([{ type: "image", data: "AQID", mimeType: "image/png" }]);
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review() {
				return undefined;
			},
		};
		const loop = makeLoop([imageMessage], finalReview);
		const events = await collectEvents(loop.stream);

		expect(
			events.filter(event => event.type === "message_update" && event.assistantMessageEvent.type === "image_end"),
		).toHaveLength(1);
	});

	it("ends approved narration thinking with the ACP-visible narration event", async () => {
		const narration = createAssistantMessage([{ type: "thinking", thinking: "Narrated answer", narration: true }]);
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review() {
				return undefined;
			},
		};
		const loop = makeLoop([narration], finalReview);
		const events = await collectEvents(loop.stream);

		expect(
			events.some(
				event =>
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "thinking_end" &&
					event.assistantMessageEvent.content === "Narrated answer",
			),
		).toBe(true);
	});

	it("discards a candidate when the provider deferred a live image correction", async () => {
		const acceptedLive = createUserMessage("accepted live correction");
		const deferredImage: AgentMessage = {
			role: "user",
			content: [{ type: "image", data: "AQID", mimeType: "image/png" }],
			timestamp: Date.now(),
		};
		const discarded: AssistantMessage[] = [];
		const reviewed: AssistantMessage[] = [];
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review(_messages, candidate) {
				reviewed.push(candidate);
				return undefined;
			},
			onDiscard: candidate => discarded.push(candidate),
		};
		const model = createMockModel({ responses: [] }).model;
		const contexts: Context[] = [];
		let dequeueCalls = 0;
		let providerCalls = 0;
		const config: AgentLoopConfig = {
			model,
			convertToLlm: toLlm,
			finalReview,
			async getSteeringMessages() {
				dequeueCalls++;
				if (dequeueCalls === 2) return [acceptedLive];
				if (dequeueCalls === 3) return [deferredImage];
				return [];
			},
			async waitForSteeringMessages() {},
		};
		const streamFn: StreamFn = async (_requestedModel, context, options) => {
			contexts.push(context);
			if (providerCalls++ === 0) {
				const signal = options?.signal ?? new AbortController().signal;
				const accepted = await options?.liveSteering?.claim(signal);
				accepted?.accept();
				const deferred = await options?.liveSteering?.claim(signal);
				expect(deferred).toBeUndefined();
				return responseStream(createAssistantMessage([{ type: "text", text: "stale live answer" }]));
			}
			return responseStream(createAssistantMessage([{ type: "text", text: "fresh live answer" }]));
		};
		const stream = agentLoop(
			[createUserMessage("answer")],
			{ systemPrompt: ["system"], messages: [] },
			config,
			undefined,
			streamFn,
		);
		const events = await collectEvents(stream);

		expect(JSON.stringify(events)).not.toContain("stale live answer");
		expect(reviewed.map(assistantText)).toEqual(["fresh live answer"]);
		expect(discarded).toHaveLength(1);
		const liveInputs = contexts[1]?.messages.filter(message => message.role === "user").slice(-2) ?? [];
		expect(liveInputs[0]?.content).toBe("accepted live correction");
		expect(liveInputs[1]?.content).toEqual(deferredImage.content);
	});

	it("drops a reviewed candidate when fresh steering arrives before publication", async () => {
		let queued = false;
		const guidance = { ...createUserMessage("new guidance"), synthetic: true, attribution: "agent" as const };
		const discarded: AssistantMessage[] = [];
		const reviewed: AssistantMessage[] = [];
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review(_messages, candidate) {
				reviewed.push(candidate);
				if (reviewed.length === 1) queued = true;
				return undefined;
			},
			onDiscard: candidate => discarded.push(candidate),
		};
		const model = createMockModel({ responses: [] }).model;
		const contexts: Context[] = [];
		const messages: AssistantMessage[] = [
			createAssistantMessage([{ type: "text", text: "stale candidate" }]),
			createAssistantMessage([{ type: "text", text: "fresh candidate" }]),
		];
		let responseIndex = 0;
		const config: AgentLoopConfig = {
			model,
			convertToLlm: toLlm,
			finalReview,
			async getSteeringMessages() {
				if (!queued) return [];
				queued = false;
				return [guidance];
			},
		};
		const stream = agentLoop(
			[createUserMessage("answer")],
			{ systemPrompt: ["system"], messages: [] },
			config,
			undefined,
			(_requestedModel, context) => {
				contexts.push(context);
				const answer = messages[responseIndex++];
				if (!answer) throw new Error("Unexpected provider call");
				return responseStream(answer);
			},
		);
		const events = await collectEvents(stream);

		expect(JSON.stringify(events)).not.toContain("stale candidate");
		expect(discarded).toEqual([reviewed[0]]);
		expect(contexts[1]?.messages.some(message => message.role === "user" && message.content === "new guidance")).toBe(
			true,
		);
		expect(
			events.some(event => event.type === "message_end" && assistantText(event.message) === "fresh candidate"),
		).toBe(true);
	});

	it("does not publish a candidate interrupted while review is pending", async () => {
		const controller = new AbortController();
		const reviewStarted = Promise.withResolvers<void>();
		const discarded: AssistantMessage[] = [];
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review(_messages, candidate, signal) {
				reviewStarted.resolve();
				const { promise, resolve } = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => resolve(), { once: true });
				await promise;
				return undefined;
			},
			onDiscard: candidate => discarded.push(candidate),
		};
		const loop = makeLoop(
			[
				createAssistantMessage([{ type: "text", text: "interrupted secret" }]),
				createAssistantMessage([{ type: "text", text: "unused after interrupt" }]),
			],
			finalReview,
			{ signal: controller.signal },
		);
		const eventsPromise = collectEvents(loop.stream);
		await reviewStarted.promise;
		controller.abort(new Error("user interrupt"));
		const events = await eventsPromise;

		expect(JSON.stringify(events)).not.toContain("interrupted secret");
		expect(discarded).toHaveLength(1);
		expect(
			events.some(
				event =>
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.stopReason === "aborted",
			),
		).toBe(true);
	});

	it("publishes the reviewed candidate when the gate does not steer", async () => {
		const discarded: AssistantMessage[] = [];
		let reviews = 0;
		const finalReview: AgentFinalReview = {
			enabled: () => true,
			async review() {
				reviews++;
			},
			onDiscard: candidate => discarded.push(candidate),
		};
		const loop = makeLoop(
			[createAssistantMessage([{ type: "text", text: "approved without correction" }])],
			finalReview,
		);
		const events = await collectEvents(loop.stream);

		expect(reviews).toBe(1);
		expect(discarded).toEqual([]);
		expect(
			events.some(
				event => event.type === "message_end" && assistantText(event.message) === "approved without correction",
			),
		).toBe(true);
	});
});
