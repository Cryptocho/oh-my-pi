import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import * as preciseStopClassifier from "@oh-my-pi/pi-coding-agent/session/precise-stop-classifier";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	ACTIVE_OPERATOR_REQUEST_START_ENTRY_TYPE,
	COMPACTION_SELF_CHECK_CANCELLED_MESSAGE_TYPE,
	COMPACTION_SELF_CHECK_MESSAGE_TYPE,
	activeOperatorRequestStartedAt,
	convertToLlm,
	extractActiveOperatorRequests,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

type Mode = "none" | "mechanical" | "smart";

const recordToolSchema = type({ value: type("string") });

const cleanups: (() => Promise<void>)[] = [];
const sharedAuthStorage = createInMemoryAuthStorage();
sharedAuthStorage.keys.setRuntime("mock", "test-key");
sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(sharedAuthStorage);

afterAll(() => sharedAuthStorage.close());
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups) await cleanup();
	cleanups.length = 0;
});

const recordCall = (value: string, id: string): MockResponse => ({
	content: [{ type: "toolCall", id, name: "record", arguments: { value } }],
	stopReason: "toolUse",
});
const textStop = (text: string): MockResponse => ({ content: [{ type: "text", text }], stopReason: "stop" });

function createHarness(
	responses: MockResponseSource,
	mode?: Mode,
	options?: {
		featuresPrecise?: boolean;
		stopCheckTimeoutMs?: number;
		onRecord?: () => void;
		seedSession?: (sessionManager: SessionManager) => AgentMessage[];
	},
) {
	const tempDir = TempDir.createSync("pi-unexpected-stop-guard-");
	const mock = createMockModel({ responses });
	const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => (kind === "all" ? [mock] : getAvailable(kind)));
	const modelSelector = `${mock.provider}/${mock.id}`;
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		"features.unexpectedStopDetection": mode ?? "mechanical",
		"features.precise": options?.featuresPrecise ?? false,
		modelRoles: { default: modelSelector, judge: modelSelector },
		"retry.fallbackChains": { judge: [] },
	});
	const recordTool: AgentTool<typeof recordToolSchema, { value: string }> = {
		name: "record",
		label: "Record",
		description: "Record a value",
		parameters: recordToolSchema,
		async execute(_toolCallId, params) {
			options?.onRecord?.();
			return { content: [{ type: "text", text: `recorded:${params.value}` }], details: { value: params.value } };
		},
	};
	const tools = [recordTool as AgentTool];
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const initialMessages = options?.seedSession?.(sessionManager) ?? [];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: getBundledModel("anthropic", "claude-sonnet-4-5") ?? mock,
			systemPrompt: ["Test"],
			tools,
			messages: initialMessages,
		},
		convertToLlm,
		getToolChoice: () => session.nextToolChoiceDirective(),
		streamFn: mock.stream,
	});
	const session: AgentSession = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		sideStreamFn: mock.stream,
		stopCheckTimeoutMs: options?.stopCheckTimeoutMs,
	});
	cleanups.push(async () => {
		await session.dispose();
		tempDir.removeSync();
	});
	return { session, mock };
}

const assistantText = (session: AgentSession) =>
	session.agent.state.messages
		.filter(message => message.role === "assistant")
		.flatMap(message => message.content)
		.filter(content => content.type === "text")
		.map(content => content.text)
		.join("\n");

describe("AgentSession unexpected stop self-check", () => {
	it.each<Mode>(["none", "mechanical"])("preserves %s without self-check calls", async mode => {
		const { session, mock } = createHarness(
			[recordCall("alpha", "call-record-disabled"), textStop("I finished the requested work.")],
			mode,
		);
		await session.prompt("Record alpha and finish the requested work.");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(assistantText(session)).toContain("I finished the requested work.");
	});

	it("silently accepts a complete task and does not run the precise judge too", async () => {
		const preciseJudge = vi.spyOn(preciseStopClassifier, "classifyPreciseStop");
		const harness = createHarness(
			[
				recordCall("alpha", "call-record-complete"),
				textStop("The requested record is in place."),
				textStop("COMPLETE"),
			],
			"smart",
			{
				featuresPrecise: true,
				onRecord: () => {
					const updatedAt = Date.now();
					session.setGoalModeState({
						enabled: true,
						mode: "exiting",
						reason: "completed",
						goal: {
							id: "goal-complete",
							objective: "Record alpha, then verify the requested operation was completed.",
							status: "complete",
							tokensUsed: 12,
							timeUsedSeconds: 1,
							createdAt: updatedAt,
							updatedAt,
						},
					});
				},
			},
		);
		const session = harness.session;
		const { mock } = harness;
		await session.prompt("Record alpha, then verify that the requested operation was completed.");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(3);
		expect(assistantText(session)).toContain("The requested record is in place.");
		expect(assistantText(session)).not.toContain("COMPLETE");
		expect(preciseJudge).not.toHaveBeenCalled();
		const stopCheck = JSON.stringify(mock.calls[2]!.context.messages);
		expect(stopCheck).toContain("Record alpha, then verify that the requested operation was completed.");
		expect(stopCheck).toContain("Have you fully met the user's original request");
		expect(stopCheck).toContain("status");
		expect(stopCheck).toContain("complete");
	});

	it("continues concrete missing work with the same executor and its tools", async () => {
		const { session, mock } = createHarness(
			[
				recordCall("alpha", "call-record-first"),
				textStop("The requested work is done."),
				textStop("INCOMPLETE\n- Verify the second required value by recording beta."),
				recordCall("beta", "call-record-second"),
				textStop("I verified the second required value."),
				textStop("COMPLETE"),
			],
			"smart",
		);
		await session.prompt("Record alpha and beta, then verify both requested values.");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(6);
		expect(assistantText(session)).toContain("I verified the second required value.");
		expect(JSON.stringify(mock.calls[3]!.context.messages)).toContain("recording beta");
	});

	it("checks a no-tool stop and continues when the executor names requested work", async () => {
		const { session, mock } = createHarness(
			[
				textStop("我现在就修。"),
				textStop("INCOMPLETE\n- Apply the requested fix with the available tool."),
				recordCall("fixed", "call-record-fix"),
				textStop("The requested fix is applied."),
				textStop("COMPLETE"),
			],
			"smart",
		);
		await session.prompt("Fix the failing test.");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(5);
		expect(assistantText(session)).toContain("The requested fix is applied.");
		expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain("Apply the requested fix");
	});

	it("starts a queued user follow-up as a new active request boundary", async () => {
		const { session, mock } = createHarness(
			[textStop("Task A is done."), textStop("COMPLETE"), textStop("Task B is done."), textStop("COMPLETE")],
			"smart",
		);
		await session.prompt("Old task A request that may be compacted away.");
		await session.followUp("New task B request.");
		await session.waitForIdle();

		const branch = session.sessionManager.getBranchView();
		const resetStart = session.sessionManager.getResetStartIndex();
		const active = extractActiveOperatorRequests(
			branch,
			resetStart,
			activeOperatorRequestStartedAt(branch, resetStart),
		);
		expect(active?.requests).toEqual(["New task B request."]);
		expect(mock.calls).toHaveLength(4);
	});

	it("restores the original request boundary when a persisted task is continued", async () => {
		const originalRequest = "Fix the parser and run its focused test.";
		const startedAt = Date.now() - 1_000;
		const { session, mock } = createHarness(
			[textStop("The resumed task is complete."), textStop("COMPLETE")],
			"smart",
			{
				seedSession: manager => {
					const request: Message = {
						role: "user",
						content: originalRequest,
						attribution: "user",
						timestamp: startedAt,
					};
					const call = {
						role: "assistant",
						content: [
							{ type: "toolCall", id: "call-before-resume", name: "record", arguments: { value: "before" } },
						],
						stopReason: "toolUse",
						timestamp: startedAt + 1,
					} as unknown as Message;
					const result: Message = {
						role: "toolResult",
						toolCallId: "call-before-resume",
						toolName: "record",
						content: [{ type: "text", text: "recorded:before" }],
						isError: false,
						timestamp: startedAt + 2,
					};
					manager.appendMessage(request);
					manager.appendCustomEntry(ACTIVE_OPERATOR_REQUEST_START_ENTRY_TYPE, { startedAt });
					manager.appendMessage(call);
					manager.appendMessage(result);
					return [request, call, result];
				},
			},
		);
		await session.agent.continue();
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain(originalRequest);
	});

	it("filters a cancelled checkpoint from a resumed active branch", async () => {
		const checkpointId = "checkpoint-resume-aborted";
		const checkpointPrompt = "This checkpoint was cancelled before it could be answered.";
		const marker: AgentMessage = {
			role: "custom",
			customType: COMPACTION_SELF_CHECK_MESSAGE_TYPE,
			content: checkpointPrompt,
			display: false,
			details: { compactionOrdinal: 1, checkpointId },
			attribution: "agent",
			timestamp: Date.now() - 2,
		};
		const { session, mock } = createHarness([textStop("The resumed task is complete.")], "mechanical", {
			seedSession: manager => {
				const request: AgentMessage = {
					role: "user",
					content: "Continue the task after an interruption.",
					attribution: "user",
					timestamp: marker.timestamp - 1,
				};
				manager.appendMessage(request);
				manager.appendMessage(marker);
				manager.appendCustomEntry(COMPACTION_SELF_CHECK_CANCELLED_MESSAGE_TYPE, {
					compactionOrdinal: 1,
					checkpointId,
					markerTimestamp: marker.timestamp,
				});
				return [request, marker];
			},
		});

		await session.prompt("Start a new task after resume.");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).not.toContain(checkpointPrompt);
	});

	it("accepts a requested read-only stop without forcing a write", async () => {
		const { session, mock } = createHarness(
			[textStop("I compared the options and did not change any files."), textStop("COMPLETE")],
			"smart",
		);
		await session.prompt("Compare the approaches, but do not change anything yet.");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(assistantText(session)).toContain("did not change any files");
	});

	it("accepts a disclosed external blocker without trying an unauthorized action", async () => {
		const { session, mock } = createHarness(
			[
				textStop("The deployment change needs production approval, so I stopped without applying it."),
				textStop("BLOCKED\nProduction approval is not available in this session."),
			],
			"smart",
		);
		await session.prompt("Deploy the change to production.");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(assistantText(session)).toContain("needs production approval");
	});

	it("does not add a self-check call in mechanical mode for plain conversation", async () => {
		const { session, mock } = createHarness([textStop("A warm cup is a lovely idea.")], "mechanical");
		await session.prompt("I might make tea; what do you think?");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
	});

	it("caps repeated incomplete self-checks rather than looping", async () => {
		const { session, mock } = createHarness(
			[
				recordCall("alpha", "call-record-loop"),
				textStop("Starting the requested task."),
				textStop("INCOMPLETE\n- Verify the first result."),
				recordCall("beta", "call-record-loop-beta"),
				textStop("Checking the first result."),
				textStop("INCOMPLETE\n- Verify the second result."),
				recordCall("gamma", "call-record-loop-gamma"),
				textStop("Checking the second result."),
				textStop("INCOMPLETE\n- One verification remains."),
				recordCall("delta", "call-record-loop-delta"),
				textStop("Final bounded attempt."),
			],
			"smart",
		);
		await session.prompt("Record alpha and verify the requested result.");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(11);
		expect(assistantText(session)).toContain("Final bounded attempt.");
	});

	it("aborts an in-flight self-check without scheduling a continuation", async () => {
		const { session, mock } = createHarness(
			[recordCall("alpha", "call-record-abort"), textStop("I completed the requested operation.")],
			"smart",
		);
		let sideSignal: AbortSignal | undefined;
		const started = Promise.withResolvers<void>();
		const pendingSideTurn = Promise.withResolvers<Awaited<ReturnType<AgentSession["runEphemeralTurn"]>>>();
		vi.spyOn(session, "runEphemeralTurn").mockImplementation(args => {
			sideSignal = args.signal;
			started.resolve();
			const rejectAborted = () => pendingSideTurn.reject(new DOMException("aborted", "AbortError"));
			if (args.signal?.aborted) rejectAborted();
			else args.signal?.addEventListener("abort", rejectAborted, { once: true });
			return pendingSideTurn.promise;
		});
		const pending = session.prompt("Record alpha and verify the requested operation.");
		try {
			await started.promise;
			await session.abort();
			await pending;
			await session.waitForIdle();
		} finally {
			if (!sideSignal?.aborted) await session.abort();
		}

		expect(sideSignal?.aborted).toBe(true);
		expect(mock.calls).toHaveLength(2);
		expect(assistantText(session)).not.toContain("COMPLETE");
	});

	it("removes an aborted delivered checkpoint before the next model request", async () => {
		const checkpointPrompt = "Review the original task before the upcoming context compaction.";
		const checkpointId = "checkpoint-abort-test";
		const marker: AgentMessage = {
			role: "custom",
			customType: COMPACTION_SELF_CHECK_MESSAGE_TYPE,
			content: checkpointPrompt,
			display: false,
			details: { compactionOrdinal: 1, checkpointId },
			attribution: "agent",
			timestamp: Date.now(),
		};
		const checkpointCallStarted = Promise.withResolvers<void>();
		const responses = (async function* (): AsyncGenerator<MockResponse> {
			yield recordCall("alpha", "call-record-before-delivered-checkpoint-abort");
			checkpointCallStarted.resolve();
			yield { content: ["This checkpoint answer will be aborted."], delayMs: 60_000 };
			yield textStop("The unrelated next task is complete.");
		})();
		const harness = createHarness(responses, "mechanical", {
			onRecord: () => session.agent.steer(marker),
		});
		const session = harness.session;
		const { mock } = harness;
		const pending = session.prompt("Finish the original task before compaction.");
		try {
			await checkpointCallStarted.promise;
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain(checkpointPrompt);

			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await pending;
			await session.waitForIdle();
			const retryPrompt = "A later retry for this same threshold ordinal.";
			const retryMarker: AgentMessage = {
				...marker,
				content: retryPrompt,
				details: { compactionOrdinal: 1, checkpointId: "checkpoint-retry-test" },
				timestamp: marker.timestamp + 1,
			};
			session.agent.appendMessage(retryMarker);
			session.sessionManager.appendMessage(retryMarker);
			await session.prompt("Start an unrelated next task.");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(3);
			expect(JSON.stringify(mock.calls[2]!.context.messages)).not.toContain(checkpointPrompt);
			expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain(retryPrompt);
			expect(
				session.sessionManager
					.getBranchView()
					.some(
						entry =>
							entry.type === "custom" &&
							entry.customType === COMPACTION_SELF_CHECK_CANCELLED_MESSAGE_TYPE &&
							typeof entry.data === "object" &&
							entry.data !== null &&
							"checkpointId" in entry.data &&
							entry.data.checkpointId === checkpointId,
					),
			).toBe(true);
		} finally {
			if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
		}
	});

	it("drops a dequeued but undelivered checkpoint before a user abort can requeue it", async () => {
		const marker: AgentMessage = {
			role: "custom",
			customType: COMPACTION_SELF_CHECK_MESSAGE_TYPE,
			content: "Review the original request before the next compaction.",
			display: false,
			details: { compactionOrdinal: 1 },
			attribution: "agent",
			timestamp: Date.now(),
		};
		const harness = createHarness(
			[recordCall("alpha", "call-record-before-abort"), textStop("The requested task is done.")],
			"mechanical",
			{ onRecord: () => session.agent.steer(marker) },
		);
		const session = harness.session;
		const { mock } = harness;
		const isMarker = (message: AgentMessage) =>
			message.role === "custom" && message.customType === COMPACTION_SELF_CHECK_MESSAGE_TYPE;
		const delivered = Promise.withResolvers<void>();
		const unsubscribe = session.agent.onQueueChange(() => {
			if (
				session.agent.peekUndeliveredQueuedMessages().some(isMarker) &&
				!session.agent.peekSteeringQueue().some(isMarker)
			) {
				delivered.resolve();
			}
		});
		const run = session.prompt("Finish the requested task.");
		try {
			await delivered.promise;
			expect(session.agent.peekUndeliveredQueuedMessages().some(isMarker)).toBe(true);
			expect(session.agent.peekSteeringQueue().some(isMarker)).toBe(false);
			const callsAtAbort = mock.calls.length;
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await run;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(callsAtAbort);
			expect(session.agent.peekSteeringQueue().some(isMarker)).toBe(false);
			expect(session.agent.peekUndeliveredQueuedMessages().some(isMarker)).toBe(false);
			expect(session.isStreaming).toBe(false);
			const markerWasRecorded = session.agent.state.messages.some(isMarker);
			if (markerWasRecorded) {
				expect(
					session.sessionManager
						.getBranchView()
						.some(
							entry =>
								entry.type === "custom" &&
								entry.customType === COMPACTION_SELF_CHECK_CANCELLED_MESSAGE_TYPE &&
								typeof entry.data === "object" &&
								entry.data !== null &&
								"compactionOrdinal" in entry.data &&
								entry.data.compactionOrdinal === 1,
						),
				).toBe(true);
			}
		} finally {
			unsubscribe();
			if (session.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
		}
	});
});
