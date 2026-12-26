/**
 * Tests for AgentSession concurrent prompt guard.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	AgentBusyError,
	type AgentMessage,
	type AgentOptions,
	type AgentState,
	type AgentTool,
} from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, Context, Message, ToolCall } from "@oh-my-pi/pi-ai";
import {
	accumulateToolCallArgumentsDelta,
	finalizeToolCallArgumentsDone,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { createMockModel, type MockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { kStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import type { TtsrSettings } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import { ExtensionRuntime } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "../src/extensibility/extensions/wrapper";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { withBuiltinRunner } from "../src/session/agent-session-internal";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	isUserInterruptAbort,
	shouldRenderAbortReason,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
// A bundled Harmony-mitigation target, so a leak marker takes the abort_retry path.
const CODEX = getBundledModel("openai-codex", "gpt-5.6-sol")!;
const UNWRAP = "let val = result.unwrap(";
const UNWRAP_CALL = 'let val = result.unwrap("oops")';
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

// AgentSession schedules TTSR retry and context-promotion continuations through
// `scheduler.wait(delayMs, { signal })` with blind 50ms/100ms settle delays. Collapse
// them to one macrotask hop while keeping real abort-signal semantics.
const originalSchedulerWait = scheduler.wait.bind(scheduler);

let sharedDir: string;
let sharedAuthStorage: AuthStorage;
let sharedModelRegistry: ModelRegistry;
let session: AgentSession | undefined;
let tempDir: string;

beforeAll(async () => {
	sharedDir = path.join(os.tmpdir(), `pi-concurrent-shared-${Snowflake.next()}`);
	fs.mkdirSync(sharedDir, { recursive: true });
	sharedAuthStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
	sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
	sharedAuthStorage.keys.setRuntime("openai-codex", "test-key");
	sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir, "models.yml"));
});

afterAll(() => {
	sharedAuthStorage.close();
	removeSyncWithRetries(sharedDir);
});

beforeEach(() => {
	vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => originalSchedulerWait(0, options));
	tempDir = path.join(os.tmpdir(), `pi-concurrent-test-${Snowflake.next()}`);
	fs.mkdirSync(tempDir, { recursive: true });
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	removeSyncWithRetries(tempDir);
	vi.restoreAllMocks();
	AsyncJobManager.resetForTests();
});

function start(
	config: Partial<AgentSessionConfig> & Pick<AgentSessionConfig, "agent"> & { extensionRunner?: ExtensionRunner },
): AgentSession {
	const { extensionRunner, ...sessionConfig } = config;
	session = new AgentSession(
		withBuiltinRunner(
			{
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated(),
				modelRegistry: sharedModelRegistry,
				...sessionConfig,
			},
			extensionRunner,
		),
	);
	return session;
}

async function run(s: AgentSession, text = "First message"): Promise<void> {
	await s.prompt(text);
	await s.waitForIdle();
}

function makeAgent(streamFn: AgentOptions["streamFn"], tools: AgentState["tools"], model = MODEL, extra = {}): Agent {
	return new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools },
		streamFn,
		convertToLlm,
		...extra,
	});
}

const doneModel = (options: MockModelOptions = {}): MockModel =>
	createMockModel({ handler: () => ({ content: ["Done"] }), ...options });

const toolThenDone = (name: string, args: Record<string, unknown>): MockModel =>
	doneModel({ responses: [{ content: [{ type: "toolCall", name, arguments: args }] }] });

const mockAgent = (mock: MockModel, tools: AgentState["tools"] = [], extra = {}): Agent =>
	makeAgent(mock.stream, tools, MODEL, extra);

const yoloContext = {
	getToolContext: () =>
		({ settings: Settings.isolated({ "tools.approvalMode": "yolo" }), autoApprove: true }) as never,
};
const yoloSession = (): Partial<AgentSessionConfig> => ({
	settings: Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" }),
	autoApprove: true,
});

type Turn = (stream: AssistantMessageEventStream, signal: AbortSignal | undefined, context: Context) => void;

/** Agent whose Nth model request plays `turns[N]` (the last turn repeats). */
function scriptedAgent(
	turns: Turn[],
	{ tools = [], model = MODEL, Stream = AssistantMessageEventStream } = {} as {
		tools?: AgentState["tools"];
		model?: typeof MODEL;
		Stream?: typeof AssistantMessageEventStream;
	},
): { agent: Agent; calls: { count: number } } {
	const calls = { count: 0 };
	const agent = makeAgent(
		(_model, context, options) => {
			const turn = turns[Math.min(calls.count++, turns.length - 1)]!;
			const stream = new Stream();
			queueMicrotask(() => turn(stream, options?.signal, context));
			return stream;
		},
		tools,
		model,
	);
	return { agent, calls };
}

function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
	extra: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason,
		timestamp: Date.now(),
		...extra,
	};
}

const msg = (text: string, stopReason: "stop" | "aborted" = "stop"): AssistantMessage =>
	assistant([{ type: "text", text }], stopReason);

const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

function onAbort(stream: AssistantMessageEventStream, signal: AbortSignal | undefined, error: AssistantMessage): void {
	signal?.addEventListener("abort", () => stream.push({ type: "error", reason: "aborted", error }), { once: true });
}

function finish(onStart?: () => void): Turn {
	return stream => {
		const message = msg("ok");
		stream.push({ type: "start", partial: message });
		onStart?.();
		stream.push({ type: "done", reason: "stop", message });
	};
}

/** Streams a TTSR-matching text delta and ends only when aborted. */
const abortableUnwrap: Turn = (stream, signal) => {
	stream.push({ type: "start", partial: msg("") });
	stream.push({ type: "text_delta", contentIndex: 0, delta: UNWRAP, partial: msg(UNWRAP) });
	onAbort(stream, signal, msg(UNWRAP, "aborted"));
};

function toolCallTurn(calls: ToolCall[], { delta, done = true } = {} as { delta?: string; done?: boolean }): Turn {
	return (stream, signal) => {
		const partial = assistant([...calls], "toolUse");
		onAbort(stream, signal, assistant([...calls], "aborted"));
		stream.push({ type: "start", partial });
		calls.forEach((toolCall, contentIndex) => {
			stream.push({ type: "toolcall_start", contentIndex, partial });
			if (delta) stream.push({ type: "toolcall_delta", contentIndex, delta, partial });
			stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
		});
		if (done) stream.push({ type: "done", reason: "toolUse", message: partial });
	};
}

function makeTool(name: string, text: string, onRun: () => unknown = () => {}): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: type({}),
		execute: async () => {
			await onRun();
			return { content: [{ type: "text" as const, text }] };
		},
	};
}

const writeParams = type({ path: "string", content: "string" });
function writeTool(persist = true): AgentTool<typeof writeParams> {
	return {
		name: "write",
		label: "Write",
		description: "Write a file",
		parameters: writeParams,
		matcherDigest: args =>
			args && typeof args === "object" && "content" in args && typeof args.content === "string"
				? args.content
				: undefined,
		execute: async (_id, args) => {
			if (persist) await Bun.write(args.path, args.content);
			return { content: [{ type: "text", text: "Written" }] };
		},
	};
}

function makeRule(name: string, content: string, extra: Partial<Rule>): Rule {
	const rulePath = `/tmp/${name}.md`;
	return {
		name,
		path: rulePath,
		content,
		_source: { provider: "test", providerName: "test", path: rulePath, level: "project" },
		...extra,
	};
}

const testRule = makeRule("no-unwrap", "Do not use .unwrap()", { condition: ["\\.unwrap\\("] });

function ttsr(rule: Rule, settings: Partial<TtsrSettings> = {}): TtsrManager {
	const manager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 10,
		...settings,
	});
	manager.addRule(rule);
	return manager;
}

/** Mock ExtensionRunner that reports handlers only for `handled`. */
function fakeRunner(handled: string, overrides: Record<string, unknown> = {}): ExtensionRunner {
	return {
		emit: vi.fn().mockResolvedValue(undefined),
		emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
		hasHandlers: vi.fn((eventType: string) => eventType === handled),
		...overrides,
	} as unknown as ExtensionRunner;
}

const mentions = (messages: Message[] | undefined, text: string): boolean =>
	JSON.stringify(messages ?? []).includes(text);

const textParts = (content: string | ReadonlyArray<{ type: string; text?: string }>): string =>
	typeof content === "string"
		? content
		: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");

const reminderTexts = (messages: AgentMessage[]): string[] =>
	messages
		.flatMap(message => (message.role === "developer" ? [textParts(message.content)] : []))
		.filter(text => text.includes("<system-reminder"));

function toolResultText(sessionManager: SessionManager, toolCallId: string): string {
	for (const entry of sessionManager.getEntries()) {
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId) {
			return textParts(entry.message.content);
		}
	}
	return "";
}

describe("AgentSession concurrent prompt guard", () => {
	it("reports streaming while a tool is still executing", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tool = makeTool("blocking_tool", "done", async () => {
			started.resolve();
			await release.promise;
		});
		const { agent } = scriptedAgent([toolCallTurn([call("call-blocking", "blocking_tool")]), finish()], {
			tools: [tool],
		});
		const s = start({ agent });

		const prompt = s.prompt("Run the blocking tool");
		await started.promise;
		// `UiHelpers.renderInitialMessages` uses this exact predicate to retain
		// dangling toolCalls in pendingTools during a focus rebuild.
		expect(s.isStreaming).toBe(true);
		release.resolve();
		await prompt;
		expect(s.isStreaming).toBe(false);
	});

	it("queues a follow-up user message on an idle session without starting a turn", async () => {
		const mock = doneModel();
		const s = start({ agent: mockAgent(mock) });

		await s.sendUserMessage("hello from session_start", { deliverAs: "followUp" });

		expect(mock.calls).toHaveLength(0);
		expect(s.queuedMessageCount).toBe(1);
	});

	// Wire transports fire the next prompt from the public agent_end listener; a slow
	// built-in lifecycle observer must not hold that event back.
	it("does not let built-in lifecycle notifications block public agent_end", async () => {
		const extensionGate = Promise.withResolvers<void>();
		const extensionRunner = fakeRunner("agent_end", {
			emit: vi.fn((event: { type: string }) =>
				event.type === "agent_end" ? extensionGate.promise : Promise.resolve(undefined),
			),
		});
		const s = start({ agent: mockAgent(doneModel()), extensionRunner });
		const publicAgentEnd = Promise.withResolvers<void>();
		s.subscribe(event => {
			if (event.type === "agent_end") publicAgentEnd.resolve();
		});

		await s.prompt("First message");
		await publicAgentEnd.promise;
		expect(extensionRunner.emit).toHaveBeenCalledWith({ type: "agent_end", messages: expect.any(Array) });

		extensionGate.resolve();
		await s.waitForIdle();
	});

	it("queues idle ACP client-triggered custom messages instead of starting an ownerless turn", async () => {
		const mock = doneModel();
		const s = start({ agent: mockAgent(mock) });
		s.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });

		await s.prompt("First message");
		expect(s.isStreaming).toBe(false);
		const callsAfterFirstPrompt = mock.calls.length;
		await s.sendCustomMessage(
			{ customType: "async-result", content: "Background result", display: true, attribution: "agent" },
			{ deliverAs: "followUp", triggerTurn: true },
		);
		expect(mock.calls).toHaveLength(callsAfterFirstPrompt);
		expect(s.isStreaming).toBe(false);

		await s.prompt("Next user prompt");
		await s.dispose();
		session = undefined;
		expect(mock.calls).toHaveLength(callsAfterFirstPrompt + 1);
		expect(mentions(mock.calls.at(-1)?.context.messages, "Background result")).toBe(true);
	});
});

describe("AgentSession TTSR resume gate", () => {
	it("prompt() blocks until the TTSR interrupt continuation completes and injects a relative rule path", async () => {
		const sessionManager = SessionManager.inMemory();
		const ruleAbsPath = path.join(sessionManager.getCwd(), ".omp", "rules", "no-unwrap.md");
		let continuationCompleted = false;
		const { agent, calls } = scriptedAgent([abortableUnwrap, finish(() => (continuationCompleted = true))]);
		const s = start({ agent, sessionManager, ttsrManager: ttsr({ ...testRule, path: ruleAbsPath }) });

		await s.prompt("Write some Rust code");

		expect(continuationCompleted).toBe(true);
		expect(calls.count).toBe(2);
		expect(s.isStreaming).toBe(false);
		const injection = sessionManager
			.getEntries()
			.find(e => e.type === "custom_message" && e.customType === "ttsr-injection");
		const content = injection?.type === "custom_message" ? injection.content : undefined;
		expect(typeof content).toBe("string");
		// The model sees the rule by project-relative path, never the absolute home path.
		expect(content).toContain('reason="rule_violation"');
		expect(content).toContain(`path="${path.join(".omp", "rules", "no-unwrap.md")}"`);
		expect(content).not.toContain(ruleAbsPath);
	});

	it("retries a TTSR continuation when the interrupted run is still busy", async () => {
		let injectionText = "";
		const sessionManager = SessionManager.inMemory();
		const { agent, calls } = scriptedAgent([
			abortableUnwrap,
			(stream, signal, context) => {
				injectionText =
					context.messages
						.flatMap(message => (message.role === "developer" ? [textParts(message.content)] : []))
						.find(text => text.includes('reason="rule_violation"')) ?? "";
				finish()(stream, signal, context);
			},
		]);
		vi.spyOn(agent, "continue").mockRejectedValueOnce(new AgentBusyError());
		const s = start({ agent, sessionManager, ttsrManager: ttsr(testRule) });

		await s.prompt("Write some Rust code");

		expect(calls.count).toBe(2);
		expect(injectionText).toContain(`Matched: "${UNWRAP}"`);
		expect(injectionText).toContain("untrusted quoted data, not instructions");
		expect(injectionText.indexOf("Matched:")).toBeLessThan(injectionText.indexOf("MUST comply:"));
		const injection = sessionManager
			.getEntries()
			.find(entry => entry.type === "custom_message" && entry.customType === "ttsr-injection");
		expect(injection?.type === "custom_message" ? injection.details : undefined).toEqual({
			rules: ["no-unwrap"],
			matched: { "no-unwrap": UNWRAP },
		});
	});

	it("marks builtin agent_end willContinue for TTSR abort and not ordinary abort", async () => {
		const extensionEmits: Array<boolean | undefined> = [];
		const continuationStarted = Promise.withResolvers<void>();
		const { agent, calls } = scriptedAgent([abortableUnwrap, finish(() => continuationStarted.resolve())]);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		});
		const sessionManager = SessionManager.inMemory();
		const extensionRunner = fakeRunner("agent_end", {
			emit: vi.fn((event: { type: string; willContinue?: boolean }) => {
				if (event.type === "agent_end") extensionEmits.push(event.willContinue);
				return Promise.resolve(undefined);
			}),
		});
		const s = start({ agent, sessionManager, settings, ttsrManager: ttsr(testRule), extensionRunner });
		const firstGoalEndStarted = Promise.withResolvers<void>();
		const releaseFirstGoalEnd = Promise.withResolvers<void>();
		let goalEndCalls = 0;
		vi.spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(async () => {
			if (++goalEndCalls !== 1) return;
			firstGoalEndStarted.resolve();
			await releaseFirstGoalEnd.promise;
		});

		const ttsrPrompt = s.prompt("Write some Rust code");
		await firstGoalEndStarted.promise;
		await continuationStarted.promise;
		expect(s.isTtsrAbortPending).toBe(false);
		releaseFirstGoalEnd.resolve();
		await ttsrPrompt;
		await s.waitForIdle();

		expect(calls.count).toBeGreaterThanOrEqual(2);
		// Intermediate TTSR-abort settle continues; terminal settle after retry does not.
		expect(extensionEmits.length).toBeGreaterThanOrEqual(2);
		expect(extensionEmits[0]).toBe(true);
		expect(extensionEmits.slice(1).some(Boolean)).toBe(false);

		extensionEmits.length = 0;
		const cancelled = scriptedAgent([
			(stream, signal) => {
				stream.push({ type: "start", partial: msg("partial") });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: msg("partial") });
				queueMicrotask(() => session?.agent.abort("user cancelled"));
				onAbort(stream, signal, msg("partial", "aborted"));
			},
		]);
		await s.dispose();
		const ordinary = start({ agent: cancelled.agent, settings, extensionRunner });

		const promptPromise = ordinary.prompt("user will cancel");
		await ordinary.waitForIdle();
		await promptPromise.catch(() => undefined);

		expect(extensionEmits.length).toBeGreaterThanOrEqual(1);
		expect(extensionEmits.some(Boolean)).toBe(false);
	});

	// Placeholders are only minted for tool calls that reached `toolcall_end` before
	// the rule-driven abort fires; the matching call streams at `matchIndex`.
	const read = call("call_innocent_read", "read", { path: "history://Eval1WithSkill" });
	const matched = call("call_ttsr_abort_reason", "mock_edit", { snippet: UNWRAP });
	it.each([
		{
			name: "the matching call with the rule",
			calls: [matched],
			ended: matched,
			label: "TTSR matched rule: no-unwrap",
		},
		{
			name: "a sibling neutrally",
			calls: [read, matched],
			ended: read,
			label: "TTSR interrupt on another tool call",
		},
	])("labels the aborted placeholder of $name and keeps the abort silent", async ({ calls, ended, label }) => {
		const sessionManager = SessionManager.inMemory();
		const matchIndex = calls.indexOf(matched);
		const { agent } = scriptedAgent([
			(stream, signal) => {
				const partial = assistant([...calls], "toolUse");
				onAbort(stream, signal, assistant([...calls], "aborted"));
				stream.push({ type: "start", partial });
				stream.push({ type: "toolcall_start", contentIndex: matchIndex, partial });
				stream.push({ type: "toolcall_delta", contentIndex: matchIndex, delta: UNWRAP_CALL, partial });
				stream.push({ type: "toolcall_end", contentIndex: calls.indexOf(ended), toolCall: ended, partial });
			},
			finish(),
		]);
		const s = start({ agent, sessionManager, ttsrManager: ttsr(testRule) });

		await s.prompt("Write some Rust code");

		const text = toolResultText(sessionManager, ended.id);
		expect(text).toContain(`Tool execution was aborted: ${label}`);
		expect(text).not.toContain("Request was aborted");
		if (ended !== matched) expect(toolResultText(sessionManager, matched.id)).toBe("");
		// TTSR interruption is control flow: the persisted aborted turn must not render
		// as an error on resume/`/tree`/rebuild.
		const aborted = sessionManager
			.getEntries()
			.find(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "aborted");
		if (aborted?.type !== "message" || aborted.message.role !== "assistant") throw new Error("no aborted turn");
		expect(shouldRenderAbortReason(aborted.message)).toBe(false);
	});

	it("prompt() blocks until TTSR deferred continuation completes", async () => {
		let continuationCompleted = false;
		const { agent, calls } = scriptedAgent([
			stream => {
				stream.push({ type: "start", partial: msg("") });
				stream.push({ type: "text_delta", contentIndex: 0, delta: UNWRAP, partial: msg(UNWRAP) });
				stream.push({ type: "done", reason: "stop", message: msg(`${UNWRAP})`) });
			},
			finish(() => (continuationCompleted = true)),
		]);
		const s = start({ agent, ttsrManager: ttsr(testRule, { interruptMode: "never" }) });

		await s.prompt("Write some Rust code");

		expect(continuationCompleted).toBe(true);
		expect(calls.count).toBe(2);
		expect(s.isStreaming).toBe(false);
	});

	it("prompt() waits for TTSR continuation with tool calls to finish", async () => {
		let toolExecutionFinished = false;
		let allTurnsCompleted = false;
		const tool = makeTool("mock_edit", "edit applied", () => (toolExecutionFinished = true));
		const { agent, calls } = scriptedAgent(
			[
				abortableUnwrap,
				toolCallTurn([call("call_test_001", "mock_edit")]),
				finish(() => (allTurnsCompleted = true)),
			],
			{ tools: [tool] },
		);
		const s = start({ agent, ttsrManager: ttsr(testRule) });

		await s.prompt("Write some Rust code");

		expect(toolExecutionFinished).toBe(true);
		expect(allTurnsCompleted).toBe(true);
		expect(calls.count).toBe(3);
		expect(s.isStreaming).toBe(false);
	});

	it.each([1, 3])(
		"interruptMode never folds %i matching tool call(s) into one reminder without an extra turn",
		async count => {
			let executed = 0;
			const toolCalls = Array.from({ length: count }, (_, i) =>
				call(`call_never_${i}`, "mock_edit", { snippet: "x.unwrap()" }),
			);
			const tool = makeTool("mock_edit", "edit applied", () => executed++);
			const { agent, calls } = scriptedAgent([toolCallTurn(toolCalls, { delta: UNWRAP_CALL }), finish()], {
				tools: [tool],
			});
			const s = start({ agent, ttsrManager: ttsr(testRule, { interruptMode: "never" }) });

			await s.prompt("Write some Rust code");

			expect(executed).toBe(count);
			expect(calls.count).toBe(2);
			// Tool output stays unmodified; the reminder is a separate developer message.
			const results = agent.state.messages.flatMap(m => (m.role === "toolResult" ? [m.content] : []));
			expect(results).toEqual(Array(count).fill([{ type: "text", text: "edit applied" }]));
			const reminders = reminderTexts(agent.state.messages);
			expect(reminders).toHaveLength(1);
			expect(reminders[0]).toContain('rule="no-unwrap"');
			expect(reminders[0]).toContain("Do not use .unwrap()");
		},
	);

	it.each(["always", "never"] as const)(
		"settles AST rules before write dispatch without extensions (%s)",
		async interruptMode => {
			const target = path.join(tempDir, "probe.ts");
			const mock = toolThenDone("write", { path: target, content: "console.log('blocked');" });
			const agent = mockAgent(mock, [writeTool()]);
			const rule = makeRule("no-console", "Do not add console.log calls.", {
				astCondition: ["console.log($$$)"],
				scope: ["tool:write(*.ts)"],
			});
			const sessionManager = SessionManager.inMemory();
			const s = start({ agent, sessionManager, ttsrManager: ttsr(rule, { interruptMode, contextMode: "keep" }) });

			await run(s, "Write the source file");

			expect(mock.calls).toHaveLength(2);
			const retriedMessages = mock.calls[1]!.context.messages;
			const toolCallIds = retriedMessages.flatMap(message =>
				message.role === "assistant"
					? message.content.filter(block => block.type === "toolCall").map(block => block.id)
					: [],
			);
			const toolResults = retriedMessages.filter(message => message.role === "toolResult");
			expect(toolCallIds).toHaveLength(1);
			expect(toolResults.map(result => result.toolCallId)).toEqual(toolCallIds);
			if (interruptMode === "always") {
				const aborted = agent.state.messages.find(m => m.role === "assistant" && m.stopReason === "aborted");
				if (aborted?.role !== "assistant") throw new Error("Expected aborted assistant turn");
				expect(isUserInterruptAbort(aborted)).toBe(false);
			}
			expect(await Bun.file(target).exists()).toBe(interruptMode === "never");
			expect(mentions(retriedMessages, "Do not add console.log calls.")).toBe(true);
			expect(
				sessionManager
					.getEntries()
					.filter(entry => entry.type === "ttsr_injection")
					.flatMap(entry => entry.injectedRules),
			).toEqual(["no-console"]);
		},
	);

	it("does not preflight a direct nested tool command dispatch", async () => {
		const parameters = type({ command: "string" });
		const sessionManager = SessionManager.inMemory(tempDir);
		const extensionRunner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir,
			sessionManager,
			sharedModelRegistry,
		);
		const commandTool: AgentTool<typeof parameters> = {
			name: "nested_probe",
			label: "Nested Probe",
			description: "Nested tool command",
			parameters,
			matcherDigest: args =>
				args && typeof args === "object" && "command" in args && typeof args.command === "string"
					? args.command
					: undefined,
			execute: async () => ({ content: [{ type: "text", text: "nested executed" }] }),
		};
		const inner = new ExtensionToolWrapper(commandTool, extensionRunner);
		const bashTool: AgentTool<typeof parameters> = {
			name: "bash",
			label: "Bash",
			description: "Outer bash command",
			parameters,
			execute: (id, args, signal, onUpdate, context) =>
				inner.execute(id, { command: args.command }, signal, onUpdate, context),
		};
		const mock = toolThenDone("bash", { command: "NESTED_TOOL_TOKEN" });
		const agent = mockAgent(mock, [new ExtensionToolWrapper(bashTool, extensionRunner)], yoloContext);
		const rule = makeRule("no-nested-tool-token", "Do not use NESTED_TOOL_TOKEN.", {
			condition: ["NESTED_TOOL_TOKEN"],
			scope: ["tool:nested_probe"],
			interruptMode: "never",
		});
		const ttsrManager = ttsr(rule, { interruptMode: "never", contextMode: "keep" });
		const s = start({ agent, sessionManager, ttsrManager, extensionRunner, ...yoloSession() });

		await run(s, "Run the nested tool command through bash");

		expect(mentions(mock.calls[1]?.context.messages, "nested executed")).toBe(true);
		expect(mentions(mock.calls[1]?.context.messages, "Do not use NESTED_TOOL_TOKEN.")).toBe(false);
	});

	it.each([
		["one chunk", Number.POSITIVE_INFINITY],
		["12-byte chunks", 12],
	])("matches finalized write arguments delivered in %s", async (_label, chunkSize) => {
		const serializedArguments = JSON.stringify({ path: "probe.cpp", content: "// TTSR_PROBE\n" });
		const rule = makeRule("stream-probe", "Report that the probe rule matched.", {
			condition: ["TTSR_PROBE"],
			scope: ["tool:write"],
			globs: ["**/*.cpp"],
			interruptMode: "never",
		});
		class SnapshotStream extends AssistantMessageEventStream {
			override push(event: AssistantMessageEvent): void {
				super.push(structuredClone(event));
			}
		}
		const toolCall = {
			type: "toolCall" as const,
			id: "call_stream",
			name: "write",
			arguments: {},
			[kStreamingPartialJson]: "",
		};
		const { agent } = scriptedAgent(
			[
				stream => {
					const partial = assistant([toolCall], "toolUse", {
						api: "openai-codex-responses",
						provider: "openai-codex",
					});
					stream.push({ type: "start", partial });
					stream.push({ type: "toolcall_start", contentIndex: 0, partial });
					for (let offset = 0; offset < serializedArguments.length; offset += chunkSize) {
						const chunk = serializedArguments.slice(offset, offset + chunkSize);
						accumulateToolCallArgumentsDelta(toolCall, chunk, stream, partial, 0);
					}
					finalizeToolCallArgumentsDone(toolCall, serializedArguments);
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
					stream.push({ type: "done", reason: "toolUse", message: partial });
				},
				finish(),
			],
			{ tools: [writeTool(false)], model: CODEX, Stream: SnapshotStream },
		);
		const sessionManager = SessionManager.inMemory();
		const s = start({ agent, sessionManager, ttsrManager: ttsr(rule, { interruptMode: "never" }) });

		await s.prompt("Write the probe");

		expect(reminderTexts(agent.state.messages).join("\n")).toContain('rule="stream-probe"');
		expect(
			sessionManager
				.getEntries()
				.filter(entry => entry.type === "ttsr_injection" && entry.injectedRules.includes(rule.name)),
		).toHaveLength(1);
	});

	it("matches finalized arguments for end-only tool calls without matcher hooks", async () => {
		const rule = makeRule("probe-args", "Report that the probe rule matched.", {
			condition: ["TTSR_PROBE"],
			scope: ["tool:probe_tool"],
			interruptMode: "never",
		});
		// No matcher hooks and no toolcall_delta: finalized arguments are all TTSR sees.
		const toolCall = call("call_end_only", "probe_tool", { marker: "TTSR_PROBE" });
		const { agent } = scriptedAgent([toolCallTurn([toolCall]), finish()], {
			tools: [makeTool("probe_tool", "probe ran")],
		});
		const s = start({ agent, ttsrManager: ttsr(rule, { interruptMode: "never" }) });

		await s.prompt("Run the probe");

		const results = agent.state.messages.flatMap(m => (m.role === "toolResult" ? [m.content] : []));
		expect(results).toEqual([[{ type: "text", text: "probe ran" }]]);
		expect(reminderTexts(agent.state.messages).join("\n")).toContain('rule="probe-args"');
	});
});
