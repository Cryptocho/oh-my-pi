import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Judge, JudgmentRequest, UserMessage } from "@oh-my-pi/pi-ai";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import { cfgDisplayAssistantReactions } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import * as operatorFrustration from "@oh-my-pi/pi-coding-agent/modes/interactive/operator-frustration";
import { judgeAssistantReplyReaction } from "@oh-my-pi/pi-coding-agent/modes/assistant-reaction";
import {
	ASSISTANT_REPLY_REACTION_ENTRY_TYPE,
	assistantReplyReactionKey,
	assistantReplyReactionResults,
} from "@oh-my-pi/pi-coding-agent/session/transcript/assistant-reaction";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { useControllerEnv } from "../../helpers/ucodingagen14";
import { assistantMessage } from "../../helpers/tcodingagen17";
import { blockText } from "../../helpers/transcript-text";

useControllerEnv();
afterEach(() => vi.restoreAllMocks());

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

function operatorMessage(text: string, timestamp: number): UserMessage {
	return { role: "user", content: [{ type: "text", text }], attribution: "user", timestamp };
}

function resolvedJudge(choice: string, requests: unknown[] = []): Judge {
	return {
		judge: vi.fn(async request => {
			requests.push(request);
			return { answers: { reaction: { type: "choice", choice } } } as never;
		}),
	} as unknown as Judge;
}

describe("operator-message status reaction lifecycle", () => {
	it("classifies each real Main operator message once and ignores a slower stale result", async () => {
		const ctx = createInteractiveModeContext();
		vi.spyOn(ctx.statusLine, "isFrustrationEnabled").mockReturnValue(true);
		const setStatus = vi.spyOn(ctx.statusLine, "setFrustrationStatus");
		const first = Promise.withResolvers<operatorFrustration.OperatorFrustration>();
		const second = Promise.withResolvers<operatorFrustration.OperatorFrustration>();
		const classify = vi
			.spyOn(operatorFrustration, "classifyOperatorMessage")
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);
		vi.spyOn(judgment, "resolveJudge").mockReturnValue({} as never);
		const controller = new EventController(ctx);
		const firstMessage = operatorMessage("Please fix the test", 100);
		const secondMessage = operatorMessage("The same bug still occurs", 200);

		await controller.handleEvent({ type: "message_end", message: firstMessage });
		await controller.handleEvent({ type: "message_end", message: firstMessage });
		await controller.handleEvent({ type: "message_end", message: secondMessage });
		expect(classify).toHaveBeenCalledTimes(2);
		expect(classify).toHaveBeenNthCalledWith(1, "Please fix the test", expect.anything());
		expect(classify).toHaveBeenNthCalledWith(2, "The same bug still occurs", expect.anything());

		second.resolve({ target: "assistant", level: "neutral", emoji: "😊" });
		await flushMicrotasks();
		first.resolve({ target: "assistant", level: "neutral", emoji: "🤩" });
		await flushMicrotasks();
		expect(setStatus).toHaveBeenLastCalledWith({ target: "assistant", level: "neutral", emoji: "😊" });
		expect(setStatus).not.toHaveBeenCalledWith({ target: "assistant", level: "neutral", emoji: "🤩" });
	});

	it("does not classify non-operator or focused child messages, nor replayed transcript history", async () => {
		const manager = SessionManager.inMemory();
		const mainMessage = operatorMessage("Main prompt", 100);
		manager.appendMessage(mainMessage);
		const assistant = assistantMessage([{ type: "text", text: "A neutral reply." }], { timestamp: 200 });
		manager.appendMessage(assistant);
		const ctx = createInteractiveModeContext({ sessionManager: manager, viewSession: { sessionId: "child" } });
		vi.spyOn(ctx.statusLine, "isFrustrationEnabled").mockReturnValue(true);
		const classify = vi.spyOn(operatorFrustration, "classifyOperatorMessage");
		const controller = new EventController(ctx);

		await controller.handleEvent({
			type: "message_end",
			message: { ...mainMessage, timestamp: 101, attribution: "agent" },
		});
		await controller.handleEvent({ type: "message_end", message: mainMessage });
		new UiHelpers(ctx).renderSessionContext(manager.buildSessionContext({ transcript: true }));

		expect(classify).not.toHaveBeenCalled();
	});

	it("skips the status reaction judge when the independent segment is off", async () => {
		const ctx = createInteractiveModeContext();
		const classify = vi.spyOn(operatorFrustration, "classifyOperatorMessage");
		const setStatus = vi.spyOn(ctx.statusLine, "setFrustrationStatus");
		const controller = new EventController(ctx);
		await controller.handleEvent({
			type: "message_end",
			message: operatorMessage("Please fix this issue", 300),
		});
		expect(classify).not.toHaveBeenCalled();
		expect(setStatus).toHaveBeenCalledWith({ target: "unknown" });
	});

	it("drops a pending frustration result after focus changes to another session", async () => {
		const ctx = createInteractiveModeContext();
		vi.spyOn(ctx.statusLine, "isFrustrationEnabled").mockReturnValue(true);
		const setStatus = vi.spyOn(ctx.statusLine, "setFrustrationStatus");
		const pending = Promise.withResolvers<operatorFrustration.OperatorFrustration>();
		vi.spyOn(operatorFrustration, "classifyOperatorMessage").mockReturnValue(pending.promise);
		vi.spyOn(judgment, "resolveJudge").mockReturnValue({} as never);
		const controller = new EventController(ctx);
		await controller.handleEvent({
			type: "message_end",
			message: operatorMessage("Main request", 400),
		});
		const child = createInteractiveModeContext({ viewSession: { sessionId: "focused-child" } }).viewSession;
		Object.defineProperty(ctx, "viewSession", { configurable: true, value: child });
		controller.retargetView(child, false);
		pending.resolve({ target: "assistant", level: "angry" });
		await flushMicrotasks();
		expect(setStatus).not.toHaveBeenCalledWith({ target: "assistant", level: "angry" });
	});
});

describe("assistant reply reactions", () => {
	it("passes context and target prose and offers only expressive face choices", async () => {
		const requests: JudgmentRequest[] = [];
		const result = await judgeAssistantReplyReaction(
			"Please help",
			"I am glad to help.",
			resolvedJudge("happy", requests),
		);
		expect(result).toBe("😊");
		expect(requests[0]).toMatchObject({
			state: { context: "Please help", target_text: "I am glad to help." },
		});
		const reactionQuestion = requests[0].questions.reaction;
		expect(reactionQuestion.type).toBe("choice");
		if (reactionQuestion.type !== "choice") throw new Error("reaction prompt must be a choice question");
		expect(Object.keys(reactionQuestion.criteria)).toEqual([
			"none",
			"happy",
			"laughing",
			"excited",
			"cool",
			"smirking",
			"thinking",
			"curious",
			"surprised",
			"embarrassed",
			"nervous_laugh",
			"silly",
			"overwhelmed",
			"pleading",
			"sad",
			"frustrated",
			"loving",
			"touched",
			"playful",
			"shy",
		]);
		expect(await judgeAssistantReplyReaction("Question", "Nothing emotional.", resolvedJudge("none"))).toBeNull();
		expect(await judgeAssistantReplyReaction("Question", "Let me think.", resolvedJudge("thinking"))).toBe("🤔");
		expect(await judgeAssistantReplyReaction("Question", "I love this!", resolvedJudge("loving"))).toBe("🥰");
		expect(
			await judgeAssistantReplyReaction("Question", "The summary is ready.", resolvedJudge("report")),
		).toBeNull();
		expect(await judgeAssistantReplyReaction("Question", "The tests are fixed.", resolvedJudge("tests"))).toBeNull();
		expect(await judgeAssistantReplyReaction("Question", "Reply", resolvedJudge("approval"))).toBeNull();
		expect(
			await judgeAssistantReplyReaction("Question", "Reply", {
				label: "malformed",
				judge: async () => ({ answers: { reaction: { type: "choice", choice: 42 } } }) as never,
			}),
		).toBeNull();
		expect(
			await judgeAssistantReplyReaction("Question", "Reply", {
				label: "failed",
				judge: async () => {
					throw new Error("provider unavailable");
				},
			}),
		).toBeNull();
	});

	it("reacts to tool-boundary prose live and replays the badge on the matching text segment", async () => {
		const manager = SessionManager.inMemory();
		const ctx = createInteractiveModeContext({ sessionManager: manager });
		const controller = new EventController(ctx);
		const prompt = operatorMessage("Please verify the tests.", 1_000);
		manager.appendMessage(prompt);
		await controller.handleEvent({ type: "message_end", message: prompt });

		const reply = assistantMessage(
			[
				{ type: "text", text: "I will inspect the test run." },
				{ type: "toolCall", id: "call-tests", name: "bash", arguments: { command: "true" } },
				{ type: "text", text: "The tests now cover replay." },
			],
			{ timestamp: 2_000, responseId: "tool-boundary-reply", stopReason: "toolUse" },
		);
		manager.appendMessage(reply);
		const requests: unknown[] = [];
		vi.spyOn(judgment, "resolveJudge").mockReturnValue(resolvedJudge("happy", requests) as never);
		await controller.handleEvent({ type: "message_start", message: reply });
		await controller.handleEvent({ type: "message_end", message: reply });
		await flushMicrotasks();

		expect(requests[0]).toMatchObject({
			state: {
				context: "Please verify the tests.",
				target_text: "I will inspect the test run.\n\nThe tests now cover replay.",
			},
		});
		const liveText = ctx.shell.transcript
			.blocks()
			.map(block => blockText(block, 40))
			.join("\n");
		expect(liveText).toContain("[😊]");
		expect(liveText.indexOf("The tests now cover replay.") < liveText.indexOf("[😊]")).toBe(true);

		const key = assistantReplyReactionKey(reply)!;
		expect(assistantReplyReactionResults(manager.getEntriesView()).get(key)).toBe("😊");
		const replayed = createInteractiveModeContext({ sessionManager: manager });
		new UiHelpers(replayed).renderSessionContext(manager.buildSessionContext({ transcript: true }));
		const replayText = replayed.shell.transcript
			.blocks()
			.map(block => blockText(block, 40))
			.join("\n");
		expect(replayText).toContain("[😊]");
		expect(replayText.indexOf("The tests now cover replay.") < replayText.indexOf("[😊]")).toBe(true);
	});

	it("renders a separate lower-right emoji, persists none/results, and restores without rejudging", async () => {
		const manager = SessionManager.inMemory();
		const ctx = createInteractiveModeContext({ sessionManager: manager });
		const controller = new EventController(ctx);
		const prompt = operatorMessage("Can you investigate this?", 1_000);
		manager.appendMessage(prompt);
		await controller.handleEvent({ type: "message_end", message: prompt });

		const reply = assistantMessage([{ type: "text", text: "I am delighted to have found the cause." }], {
			timestamp: 2_000,
			responseId: "reaction-reply",
			stopReason: "stop",
		});
		const replyId = manager.appendMessage(reply);
		const requests: unknown[] = [];
		const judge = resolvedJudge("happy", requests);
		const release = Promise.withResolvers<void>();
		const pendingJudge: Pick<Judge, "judge"> = {
			judge: async (...args) => {
				await release.promise;
				return judge.judge(...args);
			},
		};
		const resolve = vi.spyOn(judgment, "resolveJudge").mockReturnValue(pendingJudge as never);
		await controller.handleEvent({ type: "message_start", message: reply });
		const liveView = ctx.streaming!;
		await controller.handleEvent({ type: "message_end", message: reply });
		expect(manager.getLeafId()).toBe(replyId);
		expect(manager.getChildren(replyId)).toHaveLength(0);
		expect(liveView.judgedReaction.peek()).toBeNull();
		release.resolve();
		await flushMicrotasks();

		const key = assistantReplyReactionKey(reply)!;
		expect(liveView.judgedReaction.peek()).toBe("😊");
		expect(liveView.message.peek()?.content).toEqual(reply.content);
		expect(manager.getLeafId()).toBe(replyId);
		expect(manager.getChildren(replyId)).toEqual([
			expect.objectContaining({ customType: ASSISTANT_REPLY_REACTION_ENTRY_TYPE, activeLeafId: replyId }),
		]);
		expect(manager.buildSessionContext().messages).toEqual([prompt, reply]);
		expect(assistantReplyReactionResults(manager.getEntriesView()).get(key)).toBe("😊");
		const rendered = blockText(liveView.block, 40);
		const rows = rendered.split("\n");
		const reactionRow = rows.findLast(row => row.trim() === "[😊]");
		expect(reactionRow, rendered).toBeDefined();
		expect(reactionRow?.startsWith(" ")).toBe(true);
		expect(rendered.indexOf("I am delighted") < rendered.indexOf("[😊]")).toBe(true);

		const replayed = createInteractiveModeContext({ sessionManager: manager });
		new UiHelpers(replayed).renderSessionContext(manager.buildSessionContext({ transcript: true }));
		const replayMessage = manager
			.buildSessionContext({ transcript: true })
			.messages.find(
				(candidate): candidate is Extract<AgentMessage, { role: "assistant" }> =>
					candidate.role === "assistant" && assistantReplyReactionKey(candidate) === key,
			);
		const replayBlock = replayMessage && replayed.transcriptBlocks.get(replayMessage);
		expect(replayBlock).toBeDefined();
		expect(
			blockText(replayBlock!, 40)
				.split("\n")
				.findLast(row => row.trim() === "[😊]"),
		).toBeDefined();
		expect(resolve).toHaveBeenCalledTimes(1);
		expect(requests).toHaveLength(1);
	});

	it("stores a durable no-emoji result and the off setting skips the judge", async () => {
		const manager = SessionManager.inMemory();
		const ctx = createInteractiveModeContext({ sessionManager: manager });
		const controller = new EventController(ctx);
		const prompt = operatorMessage("Summarize this", 3_000);
		manager.appendMessage(prompt);
		await controller.handleEvent({ type: "message_end", message: prompt });
		const noEmoji = assistantMessage([{ type: "text", text: "The summary is ready." }], {
			timestamp: 4_000,
			responseId: "no-emoji-reply",
			stopReason: "stop",
		});
		manager.appendMessage(noEmoji);
		const resolve = vi.spyOn(judgment, "resolveJudge").mockReturnValue(resolvedJudge("none") as never);
		await controller.handleEvent({ type: "message_start", message: noEmoji });
		const noEmojiView = ctx.streaming!;
		await controller.handleEvent({ type: "message_end", message: noEmoji });
		await flushMicrotasks();
		const noEmojiKey = assistantReplyReactionKey(noEmoji)!;
		expect(assistantReplyReactionResults(manager.getEntriesView()).get(noEmojiKey)).toBeNull();
		expect(noEmojiView.judgedReaction.peek()).toBeUndefined();

		cfgDisplayAssistantReactions.set(ctx.settings, false);
		const disabled = assistantMessage([{ type: "text", text: "Another ordinary reply." }], {
			timestamp: 5_000,
			responseId: "disabled-reply",
			stopReason: "stop",
		});
		manager.appendMessage(disabled);
		await controller.handleEvent({ type: "message_start", message: disabled });
		await controller.handleEvent({ type: "message_end", message: disabled });
		await flushMicrotasks();
		expect(resolve).toHaveBeenCalledTimes(1);
		expect(assistantReplyReactionResults(manager.getEntriesView()).has(assistantReplyReactionKey(disabled)!)).toBe(
			false,
		);
	});

	it("judges tool-call prose but not tool-only, aborted, or error assistant messages", async () => {
		const manager = SessionManager.inMemory();
		const ctx = createInteractiveModeContext({ sessionManager: manager });
		const controller = new EventController(ctx);
		const prompt = operatorMessage("Please check this", 6_000);
		manager.appendMessage(prompt);
		await controller.handleEvent({ type: "message_end", message: prompt });
		const toolCall = assistantMessage(
			[
				{ type: "text", text: "I will check that now." },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "true" } },
			],
			{ timestamp: 7_000, responseId: "tool-call", stopReason: "toolUse" },
		);
		const aborted = assistantMessage([{ type: "text", text: "Partial answer." }], {
			timestamp: 8_000,
			responseId: "aborted",
			stopReason: "aborted",
		});
		const error = assistantMessage([{ type: "text", text: "Failed request." }], {
			timestamp: 9_000,
			responseId: "error",
			stopReason: "error",
			errorMessage: "Request failed",
		});
		const resolve = vi.spyOn(judgment, "resolveJudge").mockReturnValue(resolvedJudge("happy") as never);
		const toolOnly = assistantMessage(
			[{ type: "toolCall", id: "call-only", name: "bash", arguments: { command: "true" } }],
			{ timestamp: 6_500, responseId: "tool-only", stopReason: "toolUse" },
		);

		for (const message of [toolCall, toolOnly, aborted, error]) {
			manager.appendMessage(message);
			await controller.handleEvent({ type: "message_start", message });
			await controller.handleEvent({ type: "message_end", message });
		}

		await flushMicrotasks();
		expect(resolve).toHaveBeenCalledTimes(1);
		const reactionKey = assistantReplyReactionKey(toolCall)!;
		expect(assistantReplyReactionResults(manager.getEntriesView()).get(reactionKey)).toBe("😊");
		for (const message of [toolOnly, aborted, error]) {
			expect(assistantReplyReactionResults(manager.getEntriesView()).has(assistantReplyReactionKey(message)!)).toBe(
				false,
			);
		}
	});
});
