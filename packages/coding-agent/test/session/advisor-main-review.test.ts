import { afterEach, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core";
import { createCompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { kCursorExecResolved, setSessionEntryId } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, wrapSteeringForModel } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { AGENT_TRACE_FILENAME, type AgentTraceEntry } from "../../src/session/agent-trace-recorder";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, harnessDir, onDispose } from "../helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const model = getBundledModel("openai", "gpt-4o-mini")!;
const role = `${model.provider}/${model.id}`;
const step: AgentTool = {
	name: "step",
	label: "Step",
	description: "Returns a tool result",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text", text: "STEP_RESULT" }] }),
};
const stepResponse: MockResponse = { content: ["MID_TURN", { type: "toolCall", name: "step", arguments: {} }] };
function concern(note: string): MockResponse {
	return { content: [{ type: "toolCall", name: "advise", arguments: { severity: "concern", note } }] };
}

async function finishTrace(session: AgentSession): Promise<AgentTraceEntry[]> {
	const file = path.join(session.sessionFile!.slice(0, -".jsonl".length), AGENT_TRACE_FILENAME);
	await session.dispose();
	return Bun.JSONL.parse(await Bun.file(file).text()) as AgentTraceEntry[];
}

it("reviews each proposed answer once, releases only the replacement and traces actual feedback delivery", async () => {
	const reviewer = createMockModel({ responses: [concern("核对遗漏的签名验证"), { content: [] }] });
	const { session, agent, mock, sessionManager, authStorage } = createTestSession({
		model,
		responses: [
			{
				content: ["WITHHELD_DRAFT"],
				usage: { input: 12, output: 23, cacheRead: 4, cacheWrite: 5, cost: { total: 0.25 } },
			},
			{ content: ["CORRECTED_RESULT"], usage: { output: 7, cost: { total: 0.5 } } },
		],
		sessionManager: "persisted",
		agent: { convertToLlm },
		config: {
			advisorStreamFn: reviewer.stream,
			advisorConfigs: [{ name: "Supervisor", reviewInterval: 9, syncBacklog: "off", tools: [] }],
		},
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const reported = spyOn(authStorage.usage, "observe").mockImplementation(() => {});
	onDispose(() => reported.mockRestore());
	const exposed: string[] = [];
	session.subscribe(event => {
		exposed.push(JSON.stringify(event));
	});
	await session.prompt("完成验证");
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(2);
	expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("核对遗漏的签名验证");
	expect(reviewer.calls).toHaveLength(2);
	expect(JSON.stringify(reviewer.calls[0]!.context.messages)).toContain("WITHHELD_DRAFT");
	expect(JSON.stringify(reviewer.calls[1]!.context.messages)).toContain("CORRECTED_RESULT");
	expect(
		sessionManager.getEntries().filter(entry => entry.type === "model_usage" && entry.purpose === "main:withheld"),
	).toMatchObject([{ usage: { output: 23 } }]);
	expect(reported.mock.calls.map(([entry]) => entry)).toMatchObject([
		{ usage: { input: 12, output: 23, cacheRead: 4, cacheWrite: 5 }, costUsd: 0.25 },
		{ usage: { output: 7 }, costUsd: 0.5 },
	]);
	expect(session.getSessionStats()).toMatchObject({ tokens: { output: 30, total: 51 }, cost: 0.75 });
	for (const view of [
		exposed.join("\n"),
		JSON.stringify(agent.state.messages),
		JSON.stringify(sessionManager.getBranch()),
	]) {
		expect(view).not.toContain("WITHHELD_DRAFT");
		expect(view).not.toContain("核对遗漏的签名验证");
		expect(view).toContain("CORRECTED_RESULT");
	}
	const entries = await finishTrace(session);
	const delivered = entries.filter(
		entry => entry.event === "delivery.accepted" && entry.details?.boundary === "revision",
	);
	expect(delivered).toHaveLength(1);
	expect(
		entries.filter(entry => entry.event === "publication.published").map(entry => entry.details?.reviewed),
	).toEqual([true]);
	expect(entries.some(entry => entry.event === "decision.scheduled" && entry.traceId === delivered[0]!.traceId)).toBe(
		true,
	);
});

it("refreshes Advisor context after provider preparation without scheduling another review", async () => {
	const reviewer = createMockModel({ responses: [{ content: [] }] });
	const { session } = createTestSession({
		model,
		responses: [{ content: ["FINAL_RESULT"] }],
		sessionManager: "persisted",
		agent: { convertToLlm },
		config: {
			advisorStreamFn: reviewer.stream,
			advisorConfigs: [{ name: "Supervisor", reviewInterval: 9, syncBacklog: "off", tools: [] }],
		},
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);

	let refreshCalls = 0;
	let queued = false;
	const updateContent = "Apply the refreshed WATCHDOG guidance.";
	const update: AgentMessage = {
		role: "custom",
		customType: "context-update",
		content: updateContent,
		display: false,
		details: { key: "watchdog:/repo/WATCHDOG.md", content: "new-state", audience: "advisor" },
		attribution: "agent",
		timestamp: Date.now(),
	};
	session.setAdvisorContextRefresher((_context, _signal, preparedModel) => {
		refreshCalls++;
		if (preparedModel === undefined || queued) return false;
		queued = true;
		session.queueAdvisorContextUpdate(update);
		return true;
	});

	await session.prompt("Review the result.");
	await session.waitForIdle();

	expect(refreshCalls).toBeGreaterThanOrEqual(2);
	expect(reviewer.calls).toHaveLength(1);
	expect(JSON.stringify(reviewer.calls[0]!.context.messages)).toContain(updateContent);
});

it("counts real IRC and tool turns together, deduplicates a copied receipt, and reviews while Main is still busy", async () => {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	onDispose(() => release.resolve());
	const reviewer = createMockModel({ handler: { content: [] } });
	const terminal = createMockModel({ handler: { content: [] } });
	const { session } = createTestSession({
		model,
		responses: [
			stepResponse,
			async () => {
				reached.resolve();
				await release.promise;
				return stepResponse;
			},
			{ content: ["FINAL_REPLY"] },
		],
		tools: [step],
		agent: { convertToLlm },
		config: {
			advisorStreamFn: (reader, context, options) =>
				(reader.id === model.id ? reviewer : terminal).stream(reader, context, options),
			advisorConfigs: [
				{ name: "Live", reviewInterval: 3, syncBacklog: "1" },
				{ name: "Final", model: "openai/gpt-5.4", reviewMode: "agent-end", reviewInterval: 5 },
			],
		},
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const run = session.prompt("核对全部证据");
	await reached.promise;
	try {
		const outbound = {
			role: "custom",
			customType: "irc:outgoing",
			attribution: "agent",
			timestamp: Date.now(),
			display: false,
			content: "SENT_TO_PEER",
			details: { id: "send-1", from: MAIN_AGENT_ID, to: "worker", message: "SENT_TO_PEER" },
		} as const;
		session.observeIrcCommunication(outbound);
		session.observeIrcCommunication({ ...outbound });
		await session.waitForAdvisorCatchup(1_000);
		expect(reviewer.calls).toHaveLength(0);
		await session.deliverIrcMessage({
			id: "received-1",
			from: "worker",
			to: MAIN_AGENT_ID,
			body: "RECEIVED_FROM_PEER",
			ts: Date.now(),
		});
		expect(reviewer.calls).toHaveLength(0);
		expect(terminal.calls).toHaveLength(0);
		release.resolve();
		await run;
		await session.waitForIdle();
		expect(reviewer.calls).toHaveLength(2);
		expect(terminal.calls).toHaveLength(1);
		const earlyEvidence = JSON.stringify(reviewer.calls[0]!.context.messages);
		for (const marker of ["MID_TURN", "STEP_RESULT", "SENT_TO_PEER"]) expect(earlyEvidence).toContain(marker);
		expect(earlyEvidence).not.toContain("RECEIVED_FROM_PEER");
	} finally {
		release.resolve();
		await run;
	}
	expect(reviewer.calls).toHaveLength(2);
	expect(terminal.calls).toHaveLength(1);
	expect(JSON.stringify(reviewer.calls[1]!.context.messages)).toContain("FINAL_REPLY");
	expect(JSON.stringify(terminal.calls[0]!.context.messages)).toContain("SENT_TO_PEER");
	const history = JSON.stringify(reviewer.calls[1]!.context.messages);
	expect(history.split("RECEIVED_FROM_PEER")).toHaveLength(2);
	expect(history).toContain("FINAL_REPLY");
});

it("does not report an already-executed tool prefix as a second broker request for a withheld answer", async () => {
	const reviewer = createMockModel({ responses: [concern("请修正结果"), { content: [] }] });
	const draft = createAssistantMessage("SECRET_FINAL_TEXT");
	const resolved = {
		type: "toolCall" as const,
		name: "step",
		id: "resolved-step",
		arguments: {},
		[kCursorExecResolved]: true as const,
	};
	draft.content.unshift(resolved);
	draft.usage.output = draft.usage.totalTokens = 19;
	draft.usage.premiumRequests = 1;
	const replacement = createAssistantMessage("VISIBLE_REPLACEMENT");
	replacement.usage.output = replacement.usage.totalTokens = 13;
	const replies = [draft, replacement];
	const { session, authStorage } = createTestSession({
		model,
		tools: [step],
		agent: {
			convertToLlm,
			streamFn: () => {
				const message = replies.shift()!;
				const stream = new AssistantMessageEventStream();
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
				return stream;
			},
		},
		config: { advisorStreamFn: reviewer.stream },
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const reports = spyOn(authStorage.usage, "observe").mockImplementation(() => {});
	onDispose(() => reports.mockRestore());
	await session.prompt("检查结果");
	await session.waitForIdle();
	const visible = JSON.stringify(session.agent.state.messages);
	expect(visible).toContain("resolved-step");
	expect(visible).not.toContain("SECRET_FINAL_TEXT");
	expect(visible).toContain("VISIBLE_REPLACEMENT");
	expect(reports.mock.calls.map(([entry]) => entry.usage.output)).toEqual([19, 13]);
	expect(session.getSessionStats()).toMatchObject({ tokens: { total: 32 }, premiumRequests: 1 });
});

it("marks a failed final review as unreviewed without retrying Main or exposing a reviewer error as the answer", async () => {
	const reviewer = createMockModel({ handler: { stopReason: "error", errorMessage: "400 model not supported" } });
	const { session, mock } = createTestSession({
		model,
		sessionManager: "persisted",
		responses: [{ content: ["VISIBLE_ANSWER"] }],
		config: { advisorStreamFn: reviewer.stream },
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);
	await session.prompt("核对情况");
	expect(mock.calls).toHaveLength(1);
	const visible = JSON.stringify(session.agent.state.messages);
	expect(visible).toContain("VISIBLE_ANSWER");
	expect(visible).not.toContain("400 model not supported");
	const entries = await finishTrace(session);
	expect(
		entries.filter(entry => entry.event === "publication.published").map(entry => entry.details?.reviewed),
	).toEqual([false]);
});

it("releases undelivered advice on a steer but suppresses the same objection after actual delivery", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const reviewer = createMockModel({
		responses: [
			async () => {
				started.resolve();
				await release.promise;
				return concern("VERIFY_SIGNATURE");
			},
			concern("VERIFY_SIGNATURE"),
			concern("VERIFY_SIGNATURE"),
		],
	});
	const { session, mock } = createTestSession({
		model,
		sessionManager: "persisted",
		agent: { convertToLlm },
		responses: [{ content: ["SUPERSEDED"] }, { content: ["STILL_MISSING"] }, { content: ["AFTER_CORRECTION"] }],
		config: { advisorStreamFn: reviewer.stream },
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const run = session.prompt("旧目标");
	await started.promise;
	try {
		await session.prompt("修正目标", { streamingBehavior: "steer" });
	} finally {
		release.resolve();
		await run;
	}
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(3);
	expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("修正目标");
	expect(JSON.stringify(mock.calls[1]!.context.messages)).not.toContain("VERIFY_SIGNATURE");
	expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain("VERIFY_SIGNATURE");
	expect(reviewer.calls).toHaveLength(3);
	expect(JSON.stringify(reviewer.calls[1]!.context.messages)).toContain("修正目标");
	const visible = JSON.stringify(session.agent.state.messages);
	expect(visible).not.toContain("SUPERSEDED");
	expect(visible).not.toContain("STILL_MISSING");
	expect(visible).toContain("AFTER_CORRECTION");
	const entries = await finishTrace(session);
	const dropped = entries.filter(entry => entry.event === "delivery.dropped");
	const delivered = entries.filter(entry => entry.event === "delivery.accepted");
	expect(dropped).toHaveLength(1);
	expect(delivered).toHaveLength(1);
	expect(dropped[0]!.details?.deliveryId).not.toBe(delivered[0]!.details?.deliveryId);
});

it("waits for Main's response to mid-run steer and IRC before exposing them to Advisor", async () => {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const newTaskReview = Promise.withResolvers<void>();
	let notifyNextReview: (() => void) | undefined;
	const reviewer = createMockModel({
		handler: () => {
			notifyNextReview?.();
			notifyNextReview = undefined;
			return { content: [] };
		},
	});
	const write: AgentTool = {
		name: "write",
		label: "Write",
		description: "Accept a handoff",
		parameters: type({ path: "string", content: "string" }),
		execute: async () => ({ content: [{ type: "text", text: "handoff accepted" }] }),
	};
	const { session } = createTestSession({
		model,
		agent: { convertToLlm },
		tools: [
			write,
			{
				...step,
				execute: async () => {
					reached.resolve();
					await release.promise;
					return { content: [{ type: "text", text: "NEW_TASK_RESULT" }] };
				},
			},
		],
		responses: [
			{
				content: [
					{ type: "toolCall", name: "write", arguments: { path: "imagine://build", content: "OLD_BUILD" } },
				],
			},
			{ content: ["OLD_DONE"] },
			stepResponse,
			{ content: ["NEW_DONE"] },
		],
		settings: { "advisor.syncBacklog": "1" },
		config: { advisorStreamFn: reviewer.stream },
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);
	await session.prompt("实施前一个任务");
	const previous = reviewer.calls.at(-1)!.context.messages;
	expect(JSON.stringify(previous)).toContain("imagine://build");
	const previousReviewCount = reviewer.calls.length;
	notifyNextReview = () => newTaskReview.resolve();
	const run = session.prompt("NEW_TASK_REVIEW_ONLY");
	await reached.promise;
	try {
		await newTaskReview.promise;
		const beforeCorrection = reviewer.calls.at(-1)!.context.messages;
		const beforeCorrectionText = JSON.stringify(beforeCorrection);
		expect(beforeCorrectionText).toContain("NEW_TASK_REVIEW_ONLY");
		expect(beforeCorrectionText).not.toContain("OPERATOR_CORRECTION");
		expect(beforeCorrectionText).not.toContain("OPINION_FOR_NEW_TASK");
		expect(beforeCorrectionText).not.toContain("NEW_TASK_RESULT");
		expect(reviewer.calls).toHaveLength(previousReviewCount + 1);

		await session.prompt("OPERATOR_CORRECTION", { streamingBehavior: "steer" });
		await session.deliverIrcMessage({
			id: "new-task-receipt",
			from: "worker",
			to: MAIN_AGENT_ID,
			body: "OPINION_FOR_NEW_TASK",
			ts: Date.now(),
		});
		expect(reviewer.calls).toHaveLength(previousReviewCount + 1);
	} finally {
		release.resolve();
		await run;
	}
	expect(reviewer.calls).toHaveLength(previousReviewCount + 2);
	const history = JSON.stringify(reviewer.calls.at(-1)!.context.messages);
	expect(history).toContain("OPINION_FOR_NEW_TASK");
	expect(history).toContain("NEW_TASK_RESULT");
	expect(history.split("NEW_TASK_REVIEW_ONLY")).toHaveLength(2);
	expect(history.split("OPERATOR_CORRECTION")).toHaveLength(2);
});

it("does not release a steer or tool result on the completion of a request dispatched before it", async () => {
	const primaryStarted = Promise.withResolvers<void>();
	const releasePrimary = Promise.withResolvers<void>();
	const toolStarted = Promise.withResolvers<void>();
	const releaseTool = Promise.withResolvers<void>();
	const oldResponseReview = Promise.withResolvers<void>();
	let reviewCount = 0;
	const reviewer = createMockModel({
		handler: () => {
			if (++reviewCount === 1) oldResponseReview.resolve();
			return { content: [] };
		},
	});
	const requestContexts: string[] = [];
	let primaryCall = 0;
	let transformCall = 0;
	const primaryStream: StreamFn = (reader, context) => {
		const call = primaryCall++;
		requestContexts.push(JSON.stringify(context.messages));
		const stream = new AssistantMessageEventStream();
		const partial: AssistantMessage = {
			...createAssistantMessage(""),
			api: reader.api,
			provider: reader.provider,
			model: reader.id,
			content: [],
		};
		queueMicrotask(async () => {
			stream.push({ type: "start", partial });
			if (call === 0) {
				primaryStarted.resolve();
				await releasePrimary.promise;
			}
			const reason: "toolUse" | "stop" = call === 0 ? "toolUse" : "stop";
			const message: AssistantMessage = {
				...partial,
				content:
					call === 0
						? [{ type: "toolCall", id: "delayed-step", name: "step", arguments: {} }]
						: [{ type: "text", text: call === 1 ? "RESPONSE_AFTER_INPUT" : "RESPONSE_AFTER_FOLLOWUP" }],
				stopReason: reason,
				timestamp: Date.now(),
			};
			stream.push({ type: "done", reason, message });
		});
		return stream;
	};
	const delayedStep: AgentTool = {
		...step,
		execute: async () => {
			toolStarted.resolve();
			await releaseTool.promise;
			return { content: [{ type: "text", text: "OLD_TOOL_RESULT" }] };
		},
	};
	const { session } = createTestSession({
		model,
		tools: [delayedStep],
		agent: {
			convertToLlm,
			streamFn: primaryStream,
			transformContext: async messages => {
				const call = transformCall++;
				const source =
					call === 1 ? messages.filter(message => !JSON.stringify(message).includes("MIDSTREAM_STEER")) : messages;
				return wrapSteeringForModel(source);
			},
		},
		config: { advisorStreamFn: reviewer.stream },
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);

	const run = session.prompt("INITIAL_INPUT");
	await primaryStarted.promise;
	await session.prompt("MIDSTREAM_STEER", {
		streamingBehavior: "steer",
		images: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" } satisfies ImageContent],
	});
	await session.deliverIrcMessage({
		id: "midstream-irc",
		from: "worker",
		to: MAIN_AGENT_ID,
		body: "MIDSTREAM_IRC",
		ts: Date.now(),
	});
	releasePrimary.resolve();
	await toolStarted.promise;
	await oldResponseReview.promise;
	expect(reviewer.calls).toHaveLength(1);
	const oldReview = JSON.stringify(reviewer.calls[0]!.context.messages);
	expect(oldReview).toContain("INITIAL_INPUT");
	expect(oldReview).not.toContain("MIDSTREAM_STEER");
	expect(oldReview).not.toContain("MIDSTREAM_IRC");
	expect(oldReview).not.toContain("OLD_TOOL_RESULT");
	expect(requestContexts).toHaveLength(1);
	expect(requestContexts[0]).not.toContain("MIDSTREAM_STEER");
	expect(requestContexts[0]).not.toContain("MIDSTREAM_IRC");
	expect(requestContexts[0]).not.toContain("OLD_TOOL_RESULT");

	releaseTool.resolve();
	await run;
	await session.waitForIdle();
	expect(requestContexts).toHaveLength(2);
	expect(requestContexts[1]).not.toContain("MIDSTREAM_STEER");
	expect(requestContexts[1]).toContain("MIDSTREAM_IRC");
	expect(requestContexts[1]).toContain("OLD_TOOL_RESULT");
	expect(reviewer.calls).toHaveLength(2);
	const reviewed = JSON.stringify(reviewer.calls[1]!.context.messages);
	expect(reviewed).not.toContain("MIDSTREAM_STEER");
	for (const evidence of ["MIDSTREAM_IRC", "OLD_TOOL_RESULT", "RESPONSE_AFTER_INPUT"]) {
		expect(reviewed).toContain(evidence);
		expect(reviewed.split(evidence)).toHaveLength(2);
	}

	expect((await session.shake("images")).imagesDropped).toBe(1);
	await session.prompt("FOLLOW_UP");
	await session.waitForIdle();
	expect(requestContexts).toHaveLength(3);
	expect(requestContexts[2]).toContain("MIDSTREAM_STEER");
	expect(requestContexts[2]).toContain("FOLLOW_UP");
	expect(reviewer.calls).toHaveLength(3);
	const released = JSON.stringify(reviewer.calls[2]!.context.messages);
	expect(released).toContain("MIDSTREAM_STEER");
	expect(released.split("MIDSTREAM_STEER")).toHaveLength(2);
});

it("releases a Main-answered compaction summary without releasing its still-unanswered raw input", async () => {
	const primaryStarted = Promise.withResolvers<void>();
	const releasePrimary = Promise.withResolvers<void>();
	const firstReviewStarted = Promise.withResolvers<void>();
	const finalReviewStarted = Promise.withResolvers<void>();
	const reviewer = createMockModel({
		handler: () => {
			if (reviewer.calls.length === 1) firstReviewStarted.resolve();
			if (reviewer.calls.length === 2) finalReviewStarted.resolve();
			return { content: [] };
		},
	});
	const requestContexts: string[] = [];
	let primaryCall = 0;
	let transformCall = 0;
	const summary: { message?: AgentMessage } = {};
	const primaryStream: StreamFn = (reader, context) => {
		const call = primaryCall++;
		requestContexts.push(JSON.stringify(context.messages));
		const stream = new AssistantMessageEventStream();
		const partial: AssistantMessage = {
			...createAssistantMessage(""),
			api: reader.api,
			provider: reader.provider,
			model: reader.id,
			content: [],
		};
		queueMicrotask(async () => {
			stream.push({ type: "start", partial });
			if (call === 0) {
				primaryStarted.resolve();
				await releasePrimary.promise;
			}
			const reason: "toolUse" | "stop" = call === 0 ? "toolUse" : "stop";
			const message: AssistantMessage = {
				...partial,
				content:
					call === 0
						? [{ type: "toolCall", id: "summary-step", name: "step", arguments: {} }]
						: [{ type: "text", text: "SUMMARY_RESPONSE" }],
				stopReason: reason,
				timestamp: Date.now(),
			};
			stream.push({ type: "done", reason, message });
		});
		return stream;
	};
	const { session } = createTestSession({
		model,
		tools: [step],
		agent: {
			convertToLlm,
			streamFn: primaryStream,
			transformContext: async messages => {
				const call = transformCall++;
				if (call === 1 && summary.message) messages.push(summary.message);
				const source =
					call === 1
						? messages.filter(
								message =>
									message.role !== "user" || !JSON.stringify(message).includes("COMPACTED_USER_SECRET"),
							)
						: messages;
				return wrapSteeringForModel(source);
			},
		},
		config: { advisorStreamFn: reviewer.stream },
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);

	const run = session.prompt("INITIAL_INPUT");
	await primaryStarted.promise;
	await session.prompt("COMPACTED_USER_SECRET", { streamingBehavior: "steer" });
	const summaryEntry = createCompactionSummaryMessage(
		"SUMMARY_ONLY_DETAILS",
		100,
		new Date(Date.now() + 1_000).toISOString(),
	);
	setSessionEntryId(summaryEntry, "answered-summary-entry");
	summary.message = summaryEntry;
	releasePrimary.resolve();
	await firstReviewStarted.promise;
	const earlyReview = JSON.stringify(reviewer.calls[0]!.context.messages);
	expect(earlyReview).toContain("INITIAL_INPUT");
	expect(earlyReview).not.toContain("COMPACTED_USER_SECRET");
	expect(earlyReview).not.toContain("SUMMARY_ONLY_DETAILS");

	await finalReviewStarted.promise;
	await run;
	await session.waitForIdle();
	expect(requestContexts).toHaveLength(2);
	expect(requestContexts[1]).toContain("SUMMARY_ONLY_DETAILS");
	expect(requestContexts[1]).not.toContain("COMPACTED_USER_SECRET");
	expect(reviewer.calls).toHaveLength(2);
	const finalReview = JSON.stringify(reviewer.calls[1]!.context.messages);
	expect(finalReview).toContain("SUMMARY_ONLY_DETAILS");
	expect(finalReview.split("SUMMARY_ONLY_DETAILS")).toHaveLength(2);
	expect(finalReview).not.toContain("COMPACTED_USER_SECRET");
});

it("starts ordinary reviews at each tool decision in a multi-tool chain", async () => {
	const firstToolStarted = Promise.withResolvers<void>();
	const releaseFirstTool = Promise.withResolvers<void>();
	const secondToolStarted = Promise.withResolvers<void>();
	const releaseSecondTool = Promise.withResolvers<void>();
	const firstReviewStarted = Promise.withResolvers<void>();
	const secondReviewStarted = Promise.withResolvers<void>();
	const reviewer = createMockModel({
		handler: () => {
			if (reviewer.calls.length === 1) firstReviewStarted.resolve();
			if (reviewer.calls.length === 2) secondReviewStarted.resolve();
			return { content: [] };
		},
	});
	const firstTool: AgentTool = {
		name: "step-one",
		label: "Step one",
		description: "First delayed step",
		parameters: type({}),
		execute: async () => {
			firstToolStarted.resolve();
			await releaseFirstTool.promise;
			return { content: [{ type: "text", text: "FIRST_TOOL_RESULT" }] };
		},
	};
	const secondTool: AgentTool = {
		name: "step-two",
		label: "Step two",
		description: "Second delayed step",
		parameters: type({}),
		execute: async () => {
			secondToolStarted.resolve();
			await releaseSecondTool.promise;
			return { content: [{ type: "text", text: "SECOND_TOOL_RESULT" }] };
		},
	};
	const requestContexts: string[] = [];
	let primaryCall = 0;
	const primaryStream: StreamFn = (reader, context) => {
		const call = primaryCall++;
		requestContexts.push(JSON.stringify(context.messages));
		const stream = new AssistantMessageEventStream();
		const partial: AssistantMessage = {
			...createAssistantMessage(""),
			api: reader.api,
			provider: reader.provider,
			model: reader.id,
			content: [],
		};
		const reason: "toolUse" | "stop" = call < 2 ? "toolUse" : "stop";
		const message: AssistantMessage = {
			...partial,
			content:
				call === 0
					? [{ type: "toolCall", id: "step-one-call", name: "step-one", arguments: {} }]
					: call === 1
						? [{ type: "toolCall", id: "step-two-call", name: "step-two", arguments: {} }]
						: [{ type: "text", text: "FINAL_CHAIN_RESULT" }],
			stopReason: reason,
			timestamp: Date.now(),
		};
		queueMicrotask(() => {
			stream.push({ type: "start", partial });
			stream.push({ type: "done", reason, message });
		});
		return stream;
	};
	const { session } = createTestSession({
		model,
		tools: [firstTool, secondTool],
		agent: { convertToLlm, streamFn: primaryStream },
		config: { advisorStreamFn: reviewer.stream },
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);

	const run = session.prompt("CHAIN_INPUT");
	await firstToolStarted.promise;
	await firstReviewStarted.promise;
	expect(reviewer.calls).toHaveLength(1);
	expect(JSON.stringify(reviewer.calls[0]!.context.messages)).toContain("CHAIN_INPUT");
	expect(JSON.stringify(reviewer.calls[0]!.context.messages)).not.toContain("FIRST_TOOL_RESULT");

	releaseFirstTool.resolve();
	await secondToolStarted.promise;
	await secondReviewStarted.promise;
	expect(reviewer.calls).toHaveLength(2);
	expect(JSON.stringify(reviewer.calls[1]!.context.messages)).toContain("FIRST_TOOL_RESULT");
	expect(JSON.stringify(reviewer.calls[1]!.context.messages)).not.toContain("SECOND_TOOL_RESULT");

	releaseSecondTool.resolve();
	await run;
	await session.waitForIdle();
	expect(requestContexts).toHaveLength(3);
	expect(requestContexts[1]).toContain("FIRST_TOOL_RESULT");
	expect(requestContexts[2]).toContain("SECOND_TOOL_RESULT");
	expect(reviewer.calls).toHaveLength(3);
	const finalReview = JSON.stringify(reviewer.calls[2]!.context.messages);
	expect(finalReview).toContain("SECOND_TOOL_RESULT");
	expect(finalReview).toContain("FINAL_CHAIN_RESULT");
});

it("counts replied IRC independently during an Advisor continuation", async () => {
	const firstToolStarted = Promise.withResolvers<void>();
	const releaseFirstTool = Promise.withResolvers<void>();
	const ircReviewStarted = Promise.withResolvers<void>();
	let reviewCount = 0;
	let toolCount = 0;
	const reviewer = createMockModel({
		handler: () => {
			const call = ++reviewCount;
			if (call === 1) return concern("Use the follow-up to check the result.");
			if (call === 2) ircReviewStarted.resolve();
			return { content: [] };
		},
	});
	const gatedStep: AgentTool = {
		...step,
		execute: async () => {
			const call = ++toolCount;
			if (call === 1) {
				firstToolStarted.resolve();
				await releaseFirstTool.promise;
			}
			return { content: [{ type: "text", text: `CONTINUATION_TOOL_${call}` }] };
		},
	};
	const { session, mock } = createTestSession({
		model,
		tools: [gatedStep],
		responses: [
			{ content: ["FIRST_CANDIDATE"] },
			stepResponse,
			stepResponse,
			{ content: ["IRC_CONTINUATION_FINAL"] },
		],
		settings: { "advisor.syncBacklog": "1" },
		agent: { convertToLlm },
		config: {
			advisorConfigs: [{ name: "Live", reviewInterval: 1 }],
			advisorStreamFn: reviewer.stream,
		},
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const run = session.prompt("CONTINUATION_INPUT");
	try {
		await firstToolStarted.promise;
		// The final gate's concern starts an Advisor-only continuation with no IRC.
		expect(reviewer.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("Use the follow-up");
		// The continuation's first tool decision must stay suppressed without new IRC.
		await session.waitForAdvisorCatchup(1_000);
		expect(reviewer.calls).toHaveLength(1);

		await session.deliverIrcMessage({
			id: "continuation-irc",
			from: "worker",
			to: MAIN_AGENT_ID,
			body: "IRC_COUNTS_DURING_CONTINUATION",
			ts: Date.now(),
		});
		releaseFirstTool.resolve();
		await ircReviewStarted.promise;
		expect(reviewer.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain("IRC_COUNTS_DURING_CONTINUATION");
		expect(JSON.stringify(reviewer.calls[1]!.context.messages)).toContain("IRC_COUNTS_DURING_CONTINUATION");

		await run;
		await session.waitForIdle();
	} finally {
		releaseFirstTool.resolve();
		await run;
	}
});

it("delivers a tool-loop concern to the very next request and keeps a private note across a rebuild", async () => {
	const reviewer = createMockModel({
		responses: [
			concern("检查下一步前的权限"),
			{
				content: [{ type: "toolCall", name: "advisor_working_note", arguments: { text: "PRIVATE_CONTINUITY" } }],
			},
			{ content: [] },
		],
	});
	const { session, mock } = createTestSession({
		model,
		tools: [step],
		responses: [stepResponse, { content: ["已检查"] }, { content: ["再次完成"] }],
		settings: { "advisor.syncBacklog": "1" },
		agent: { convertToLlm },
		config: { advisorStreamFn: reviewer.stream },
	});
	session.settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);
	await session.prompt("先执行再检查");
	expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("检查下一步前的权限");
	expect(reviewer.calls).toHaveLength(2);
	session.setAdvisorContextPrompt("Rebuild the advisor.");
	await session.prompt("回顾前一项");
	expect(reviewer.calls).toHaveLength(3);
	expect(JSON.stringify(reviewer.calls[2]!.context.messages)).toContain("PRIVATE_CONTINUITY");
	expect(JSON.stringify(mock.calls[2]!.context.messages)).not.toContain("PRIVATE_CONTINUITY");
});

it("leaves Main usable when the enabled roster has no available model or is disabled", async () => {
	const reviewer = createMockModel({ handler: { content: [] } });
	const { session, mock } = createTestSession({
		model,
		mock: { handler: { content: ["正常回答"] } },
		config: {
			advisorStreamFn: reviewer.stream,
			advisorConfigs: [{ name: "Missing", model: "absent-provider/missing-model" }],
		},
	});
	expect(session.setAdvisorEnabled(true)).toBe(false);
	await session.prompt("无法审查");
	session.setAdvisorEnabled(false);
	await session.prompt("已关闭监督");
	expect(mock.calls).toHaveLength(2);
	expect(reviewer.calls).toHaveLength(0);
});

it("shows the effective task roster and its responsibilities without exposing unavailable roles or system prompts", async () => {
	const settings = Settings.isolated({ "compaction.enabled": false, "task.disabledAgents": ["specialist"] });
	const task = TaskTool.withAgents(
		{
			cwd: harnessDir().path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
		},
		[
			{ name: "architect", description: "ARCHITECTURE_ROLE", source: "bundled", systemPrompt: "HIDDEN_ROLE_PROMPT" },
			{ name: "specialist", description: "DISABLED_SPECIALIST", source: "bundled", systemPrompt: "PRIVATE" },
		],
	);
	const reviewer = createMockModel({ handler: { content: [] } });
	const tool = task as unknown as AgentTool;
	const { session } = createTestSession({
		model,
		settings,
		tools: [tool],
		mock: { handler: { content: ["已分配"] } },
		config: { toolRegistry: new Map([["task", tool]]), advisorStreamFn: reviewer.stream },
	});
	settings.setModelRole("advisor", role);
	expect(session.setAdvisorEnabled(true)).toBe(true);
	await session.prompt("谁来评议");
	const evidence = JSON.stringify(reviewer.calls[0]?.context.messages);
	expect(evidence).toContain("ARCHITECTURE_ROLE");
	expect(evidence).not.toContain("DISABLED_SPECIALIST");
	expect(evidence).not.toContain("HIDDEN_ROLE_PROMPT");
	await session.prompt("角色未变");
	expect(JSON.stringify(reviewer.calls[1]!.context.messages).split("ARCHITECTURE_ROLE")).toHaveLength(2);
	session.setAdvisorContextPrompt("Rebuild for the new project.");
	await session.prompt("恢复角色上下文");
	expect(JSON.stringify(reviewer.calls[2]!.context.messages)).toContain("ARCHITECTURE_ROLE");
});

it.each([8192, 128_000])(
	"fits the combined review to a %d-token window without a second per-tool preview",
	async window => {
		const body = `${"Tool evidence\n".repeat(5_000)}MIDDLE_EVIDENCE\n${"Tool evidence\n".repeat(5_000)}`;
		const reviewer = createMockModel({ handler: { content: [] } });
		const { session } = createTestSession({
			model,
			sessionManager: "persisted",
			tools: [{ ...step, execute: async () => ({ content: [{ type: "text", text: body }] }) }],
			responses: [stepResponse, { content: ["LAST_CANDIDATE"] }],
			config: {
				advisorStreamFn: reviewer.stream,
				advisorConfigs: [{ name: "Final", reviewMode: "agent-end" }],
			},
		});
		session.settings.setModelRole("advisor", role);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent()!;
		advisor.setModel({ ...advisor.state.model, contextWindow: window });
		await session.prompt("ORIGINAL_GOAL");
		expect(reviewer.calls).toHaveLength(1);
		const messages = reviewer.calls[0]!.context.messages;
		const evidence = JSON.stringify(messages);
		expect(evidence).toContain("ORIGINAL_GOAL");
		expect(evidence).toContain("LAST_CANDIDATE");
		expect(advisor.tokenizer.countMessages(messages)).toBeLessThan(window);
		const entries = await finishTrace(session);
		const truncated = entries.filter(entry => entry.event === "review.truncated");
		if (window === 8192) {
			expect(truncated).toHaveLength(1);
			expect(evidence).not.toContain("MIDDLE_EVIDENCE");
			expect(evidence).toContain("elided");
		} else {
			expect(truncated).toHaveLength(0);
			expect(evidence).toContain("MIDDLE_EVIDENCE");
		}
	},
);
