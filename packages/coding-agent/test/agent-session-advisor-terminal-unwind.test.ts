import { afterEach, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTestRegistry, disposeTestSessions, onDispose } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const SILENT: MockResponse = { content: [], stopReason: "stop" };

function controlledPrimaryStream() {
	const started = Promise.withResolvers<AbortSignal | undefined>();
	const release = Promise.withResolvers<void>();
	const requests: Array<{ context: Context; signal?: AbortSignal }> = [];
	const streamFn: StreamFn = (model, context, options) => {
		const index = requests.length;
		requests.push({ context, signal: options?.signal });
		const stream = new AssistantMessageEventStream();
		const partial: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const finish = (text: string) => {
			const message: AssistantMessage = {
				...partial,
				content: [{ type: "text", text }],
			};
			stream.push({ type: "done", reason: "stop", message });
		};
		queueMicrotask(async () => {
			stream.push({ type: "start", partial });
			if (index === 0) {
				started.resolve(options?.signal);
				if (options?.signal) {
					await Promise.race([
						release.promise,
						new Promise<void>(resolve =>
							options.signal!.addEventListener("abort", () => resolve(), { once: true }),
						),
					]);
				} else {
					await release.promise;
				}
				if (options?.signal?.aborted) {
					stream.push({
						type: "error",
						reason: "aborted",
						error: { ...partial, stopReason: "aborted", errorMessage: "controlled request aborted" },
					});
					return;
				}
				finish("initial answer");
				return;
			}
			finish("corrected answer");
		});
		return stream;
	};
	onDispose(() => release.resolve());
	return { streamFn, started: started.promise, release: () => release.resolve(), requests };
}

/** A provider call that parks until `release()`, then answers `response`; `reached` resolves once it parks. */
function hold(response: MockResponse) {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	onDispose(() => gate.resolve());
	const respond = async (_context: unknown, options?: { signal?: AbortSignal }) => {
		reached.resolve();
		if (options?.signal?.aborted) return { content: [], stopReason: "aborted" as const };
		if (options?.signal) {
			await Promise.race([
				gate.promise,
				new Promise<void>(resolve => options.signal!.addEventListener("abort", () => resolve(), { once: true })),
			]);
		} else {
			await gate.promise;
		}
		if (options?.signal?.aborted) return { content: [], stopReason: "aborted" as const };
		return response;
	};
	return { reached: reached.promise, release: () => gate.resolve(), respond };
}

interface AdvisorSessionOptions {
	primary: MockModelOptions;
	advisor: MockModelOptions;
	settings?: Record<string, unknown>;
	primaryStreamFn?: StreamFn;
	/** Runs once, after the session's own hook, at the first primary turn end that will not continue. */
	onTerminalTurnEnd: () => Promise<unknown>;
}

function advisorSession(options: AdvisorSessionOptions) {
	const primaryMock = createMockModel(options.primary);
	const advisorMock = createMockModel(options.advisor);
	const step = {
		name: "step",
		label: "step",
		description: "step",
		parameters: type({}),
		execute: async () => ({ content: [] }),
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: getBundledModel("openai", "gpt-4o-mini")!,
			systemPrompt: ["terminal unwind regression"],
			tools: [step],
		},
		convertToLlm,
		streamFn: options.primaryStreamFn ?? primaryMock.stream,
	});
	// Wrap before the session installs its hook in the constructor.
	let terminalSeen = false;
	const setOnTurnEnd = agent.setOnTurnEnd.bind(agent);
	agent.setOnTurnEnd = callback =>
		setOnTurnEnd(async (messages, signal, context) => {
			await callback?.(messages, signal, context);
			if (context?.willContinue !== false || terminalSeen) return;
			terminalSeen = true;
			await options.onTerminalTurnEnd();
		});
	const settings = Settings.isolated({ "advisor.syncBacklog": "off", ...options.settings });
	settings.setModelRole("advisor", "openai/gpt-4o-mini");
	const session = new AgentSession({
		agent,
		// Only a subagent can still unwind a terminal answer without waiting for
		// the review. Main's publication gate is covered in advisor-main-review.
		agentKind: "sub",
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: createTestRegistry("openai").modelRegistry,
		advisorStreamFn: advisorMock.stream,
	});
	onDispose(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const advise = session.getAdvisorAgent()!.state.tools.find(tool => tool.name === "advise")!;
	// Capture loop state at the actual AdviseTool call, not at test setup.
	const adviceAccepted = Promise.withResolvers<boolean>();
	onDispose(() => adviceAccepted.resolve(false));
	const execute = advise.execute.bind(advise);
	advise.execute = async (...args) => {
		const result = await execute(...args);
		adviceAccepted.resolve(agent.state.isStreaming);
		return result;
	};
	const contexts = () => primaryMock.calls.map(call => JSON.stringify(call.context.messages));
	return { session, agent, advise, contexts, primaryMock, advisorMock, adviceAccepted: adviceAccepted.promise };
}

type Severity = "nit" | "concern" | "blocker";
const severities: Severity[] = ["nit", "concern", "blocker"];

it.each(severities)("subagent: terminal %s advice steers without aborting a finished request", async severity => {
	const review = hold({
		content: [{ type: "toolCall", id: "late-1", name: "advise", arguments: { note: "LATE", severity } }],
	});
	const { session, agent, primaryMock, contexts, adviceAccepted } = advisorSession({
		primary: {
			responses: [
				{ content: [{ type: "toolCall", id: "step-1", name: "step", arguments: {} }] },
				{ content: ["terminal answer"] },
				{ content: ["corrected answer"] },
			],
			handler: SILENT,
		},
		advisor: { responses: [review.respond], handler: { content: ["advisor quiet"] } },
		// The review completes after the terminal model response, while the loop is unwinding.
		onTerminalTurnEnd: async () => {
			review.release();
			await adviceAccepted;
		},
	});
	let agentStarts = 0;
	session.subscribe(event => {
		if (event.type === "agent_start") agentStarts++;
	});

	const run = session.prompt("run a step then finish");
	expect(await adviceAccepted).toBe(true);
	await run;
	await session.waitForIdle();
	expect(agentStarts).toBe(1);
	const advisorMessages = session.getAdvisorAgent()!.state.messages;
	expect(advisorMessages.map(m => m.role === "toolResult" && m.toolCallId)).toContain("late-1");
	expect(primaryMock.calls).toHaveLength(3);
	expect(contexts()[2]).toContain("LATE");
	expect(agent.state.messages.filter(m => m.role === "custom" && m.customType === "advisor")).toHaveLength(1);
	if (severity === "blocker") expect(primaryMock.calls[1]?.options?.signal?.aborted).toBe(false);
});

it.each(severities)("active %s advice uses the real request steer path", async severity => {
	const primary = controlledPrimaryStream();
	const note = `ACTIVE_${severity}_MARKER`;
	const { session, adviceAccepted } = advisorSession({
		primary: { responses: [], handler: SILENT },
		primaryStreamFn: primary.streamFn,
		advisor: {
			responses: [{ content: [{ type: "toolCall", name: "advise", arguments: { note, severity } }] }],
			handler: SILENT,
		},
		onTerminalTurnEnd: async () => {},
	});
	const run = session.prompt("start the active request").catch(() => {});
	const activeSignal = await primary.started;
	const advisorRun = session.getAdvisorAgent()!.prompt("review the live request");
	await advisorRun;
	expect(await adviceAccepted).toBe(true);
	expect(activeSignal?.aborted).toBe(severity === "blocker");
	if (severity !== "blocker") primary.release();
	await run;
	await session.waitForIdle();

	expect(primary.requests).toHaveLength(2);
	expect(JSON.stringify(primary.requests[1]?.context.messages)).toContain(note);
});
