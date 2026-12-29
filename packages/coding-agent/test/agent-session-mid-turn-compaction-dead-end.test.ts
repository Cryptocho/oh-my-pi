import { describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
	compactionResult,
	inlineExtensionRunner,
	toolCallResponse,
	useSessionHarness,
	stubTool,
} from "./helpers/agent-session-8";

const DEAD_END_WARNING = "Compaction freed too little context to make progress";

/** Threshold-tripping tool-call turns, then a final answer. */
function toolLoop(...ids: string[]): MockResponse[] {
	const turns = ids.map((id): MockResponse => ({ ...toolCallResponse("noop", {}, id), usage: { input: 190_000 } }));
	return [...turns, { content: ["done"] }];
}

describe("AgentSession mid-turn compaction dead-end", () => {
	const harness = useSessionHarness();

	/**
	 * A `session_before_compact` hook answers, so viable compactions make no LLM call; an async `message_end` hook
	 * keeps each turn off the branch until its persistence settles.
	 */
	async function createSession(
		options: MockModelOptions & {
			thresholdTokens?: number;
			selfCheckInterval?: number;
			onCompact?: () => void;
		},
	) {
		const { thresholdTokens, selfCheckInterval = 5, onCompact, ...modelOptions } = options;
		harness.authStorage.keys.setRuntime("mock", "test-key");
		const mock = createMockModel(modelOptions);
		const sessionManager = SessionManager.inMemory(harness.cwd);
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			onCompact?.();
			return compactionResult(preparation);
		});
		const builtinRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
			pi.on("message_end", async () => {
				await Promise.resolve();
			});
		});
		const { session } = harness.create({
			mock,
			model: mock,
			sessionManager,
			tools: [stubTool("noop")],
			agent: { convertToLlm },
			builtinRunner,
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": thresholdTokens ?? 100_000,
				"compaction.longTaskSelfCheckInterval": selfCheckInterval,
				"compaction.midTurnEnabled": true,
				"compaction.autoContinue": false,
				"todo.enabled": false,
			},
		});
		const state = {
			session,
			sessionManager,
			mock,
			notices: [] as string[],
			compactionStarts: 0,
			compactionResults: 0,
		};
		session.subscribe(event => {
			if (event.type === "notice") state.notices.push(event.message);
			else if (event.type === "auto_compaction_start") state.compactionStarts++;
			else if (event.type === "auto_compaction_end" && event.result) state.compactionResults++;
		});
		return state;
	}

	it("compacts older reasoning before continuing a long turn with the full output allowance", async () => {
		const olderThinking = `older-step ${"r".repeat(87_382)}`;
		const latestThinking = `latest-step ${"r".repeat(67_448)}`;
		const thinkingTurn = (thinking: string, id: string, input: number, output: number): MockResponse => ({
			content: [
				{ type: "thinking", thinking },
				{ type: "toolCall", id, name: "noop", arguments: {} },
			],
			usage: { input, output },
		});
		const state = await createSession({
			contextWindow: 117_120,
			maxTokens: 55_000,
			thresholdTokens: 45_000,
			responses: [
				thinkingTurn(olderThinking, "first", 44_654, 22_608),
				thinkingTurn(latestThinking, "second", 44_806, 18_840),
				{ content: ["done"] },
			],
		});

		await state.session.prompt("Continue the review");
		const continued = state.mock.calls[2]!;
		const continuedThinking = continued.context.messages.flatMap(message =>
			message.role === "assistant"
				? message.content.filter(block => block.type === "thinking").map(block => block.thinking)
				: [],
		);
		expect(continuedThinking).not.toContain(olderThinking);
		expect(continuedThinking).toContain(latestThinking);
		expect(continued.options?.maxTokens ?? state.session.model?.maxTokens).toBe(55_000);
		expect(state.compactionResults).toBe(2);
		expect(state.notices.filter(message => message.includes(DEAD_END_WARNING))).toEqual([]);
	});

	it("steers the checkpoint into the next provider call before the next threshold compaction", async () => {
		const order: string[] = [];
		let checkpointVisible = false;
		let currentRequestDuplicated = false;
		let unrelatedPreviousTaskIncluded = false;
		const state = await createSession({
			contextWindow: 117_120,
			maxTokens: 55_000,
			thresholdTokens: 45_000,
			selfCheckInterval: 1,
			onCompact: () => order.push("compact"),
			responses: [
				{ content: ["Prior unrelated task complete."], usage: { input: 1_000 } },
				() => {
					order.push("tool-call");
					return { ...toolCallResponse("noop", {}, "checkpoint-tool"), usage: { input: 40_000 } };
				},
				context => {
					order.push("checkpoint-turn");
					const checkpoint = context.messages.find(message =>
						JSON.stringify(message.content).includes("Before the upcoming context compaction"),
					);
					const checkpointText = JSON.stringify(checkpoint?.content);
					const serializedContext = JSON.stringify(context.messages);
					checkpointVisible =
						serializedContext.includes("Before the upcoming context compaction") &&
						serializedContext.includes("Run the long task and keep going");
					currentRequestDuplicated = checkpointText.includes("Run the long task and keep going");
					unrelatedPreviousTaskIncluded = checkpointText.includes("Prior unrelated task");
					return { ...toolCallResponse("noop", {}, "checkpoint-follow-up"), usage: { input: 110_000 } };
				},
				{ content: ["Checkpoint reviewed; continue."], usage: { input: 1_000 } },
			],
		});

		await state.session.prompt("Prior unrelated task");
		await state.session.prompt("Run the long task and keep going");

		expect(checkpointVisible).toBe(true);
		expect(currentRequestDuplicated).toBe(false);
		expect(unrelatedPreviousTaskIncluded).toBe(false);
		expect(order.indexOf("checkpoint-turn")).toBeGreaterThanOrEqual(0);
		expect(order.indexOf("checkpoint-turn")).toBeLessThan(order.indexOf("compact"));
		expect(state.compactionStarts).toBe(1);
		expect(
			state.sessionManager
				.getBranch()
				.some(
					entry =>
						entry.type === "custom_message" &&
						entry.customType === "compaction-self-check" &&
						entry.display === false &&
						entry.attribution === "agent",
				),
		).toBe(true);
	});

	it("attempts and warns once per oversized tool-loop turn when no cut point ever appears", async () => {
		// No cut point ever exists (the oversized region is the latest turn): rescue and warning fire once per turn,
		// then re-arm for the next user turn.
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
		const state = await createSession({
			responses: [...toolLoop("noop-1", "noop-2"), ...toolLoop("noop-3", "noop-4")],
		});
		const warning = expect.stringContaining(DEAD_END_WARNING);

		await state.session.prompt("Run both tools before answering");
		expect(state.notices).toEqual([warning]);
		expect(state.compactionStarts).toBe(1);

		await state.session.prompt("Run two more tools before answering");
		expect(state.notices).toEqual([warning, warning]);
		expect(state.compactionStarts).toBe(2);
	});

	it("re-attempts after the new tool boundary finishes persisting (#7153)", async () => {
		// message_end persistence is fire-and-forget: the re-arm probe must wait for the persistence barrier, or it
		// sees the old no-cut-point branch and sends another over-threshold request.
		let cutPointSeen = false;
		vi.spyOn(compactionModule, "prepareCompaction").mockImplementation(entries => {
			const secondBoundaryPersisted = entries.some(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.content.some(block => block.type === "toolCall" && block.id === "noop-2"),
			);
			const firstKeptEntryId = entries.at(-1)?.id;
			if (!secondBoundaryPersisted || !firstKeptEntryId) return undefined;
			cutPointSeen = true;
			return {
				firstKeptEntryId,
				messagesToSummarize: [{ role: "user", content: "old", timestamp: Date.now() }],
				turnPrefixMessages: [],
				recentMessages: [],
				isSplitTurn: false,
				tokensBefore: 190_000,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: cfgCompaction.get(state.session.settings),
			};
		});
		const state = await createSession({ responses: toolLoop("noop-1", "noop-2") });
		vi.spyOn(state.session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 0,
			blocksDropped: 0,
			tokensFreed: 0,
		});
		vi.spyOn(state.session, "getContextUsage").mockImplementation(() =>
			cutPointSeen
				? { tokens: 1_000, contextWindow: 200_000, percent: 0.5 }
				: { tokens: 190_000, contextWindow: 200_000, percent: 95 },
		);

		await state.session.prompt("Run two tools before answering");

		expect(state.notices.filter(message => message.includes(DEAD_END_WARNING))).toHaveLength(1);
		expect(state.compactionStarts).toBe(2);
		expect(state.compactionResults).toBe(1);
	});
});
