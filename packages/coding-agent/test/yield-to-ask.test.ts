import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createNoOpUIContext } from "../src/extensibility/extensions/noop-ui-context";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import { ExtensionRuntime } from "../src/extensibility/extensions/loader";
import type {
	ExtensionFormDialogResult,
	ExtensionUIDialogOptions,
	ExtensionUIContext,
} from "../src/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { withBuiltinRunner } from "../src/session/agent-session-internal";
import { CostCapError, type CostGateApi } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SKILL_PROMPT_MESSAGE_TYPE, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as yieldToAsk from "@oh-my-pi/pi-coding-agent/session/yield-to-ask";
import {
	buildYieldToAskState,
	classifyYieldToAsk,
	evaluateYieldToAskScores,
	extractYieldAskForm,
	formatYieldAskAnswer,
	parseExtractedAskSpec,
	renderExtractedAskHtml,
	type YieldToAskScores,
} from "@oh-my-pi/pi-coding-agent/session/yield-to-ask";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { parseHtmlForm, spansText } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const sharedAuthStorage = createInMemoryAuthStorage();
sharedAuthStorage.keys.setRuntime("mock", "test-key");
sharedAuthStorage.keys.setRuntime("anthropic", "test-key");

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

const POSITIVE_SCORES: YieldToAskScores = {
	asksGreenlight: 0.98,
	actionKind: "remainder",
	endOfWorkWrapup: 0.01,
	triggerPhrase: 0.99,
	multipleItems: 0.05,
	needsUserPrereq: 0.02,
};

type FormDialogHandler = (
	html: string,
	options?: ExtensionUIDialogOptions,
) => Promise<ExtensionFormDialogResult | undefined>;

async function createYieldAskHarness(
	responses: MockResponse[],
	options?: {
		yieldToAsk?: "auto" | "on" | "off";
		backgroundLifecycle?: "interactive" | "externalHost";
		tuiTranscript?: boolean;
		agentKind?: "main" | "sub";
		includeAskTool?: boolean;
		interactivePrompts?: boolean;
		formDialog?: FormDialogHandler;
	},
) {
	const tempDir = TempDir.createSync("pi-yield-to-ask-");
	const mock = createMockModel({ responses });
	const modelRegistry = new ModelRegistry(sharedAuthStorage, "/nonexistent/yield-to-ask-models.yml");
	const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [...getAvailable(), mock]);
	const modelSelector = `${mock.provider}/${mock.id}`;
	const settings = Settings.isolated({
		"todo.reminders": false,
		"features.unexpectedStopDetection": "none",
		"features.yieldToAsk": options?.yieldToAsk ?? "on",
		"ask.notify": "off",
		"speech.enabled": false,
		modelRoles: { default: modelSelector, smol: modelSelector, judge: modelSelector },
		"retry.fallbackChains": { judge: [] },
	});

	const recordTool: AgentTool = {
		name: "record",
		label: "Record",
		description: "Record value",
		parameters: type({ value: "string" }),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
	const askTool: AgentTool = {
		name: "ask",
		label: "Ask",
		description: "Ask user",
		parameters: type({ html: "string" }),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
	const tools = options?.includeAskTool === false ? [recordTool] : [recordTool, askTool];

	const sessionManager = SessionManager.inMemory(tempDir.path());
	const runtime = new ExtensionRuntime();
	const runner = new ExtensionRunner([], runtime, tempDir.path(), sessionManager, modelRegistry);

	const evalToolSession: ToolSession = {
		cwd: tempDir.path(),
		hasUI: true,
		tuiTranscript: options?.tuiTranscript ?? true,
		backgroundLifecycle: options?.backgroundLifecycle ?? "interactive",
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
	};

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: getBundledModel("anthropic", "claude-sonnet-4-5") ?? mock,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		getToolChoice: () => session.nextToolChoiceDirective(),
		streamFn: mock.stream,
	});
	const session = new AgentSession(
		withBuiltinRunner(
			{
				agent,
				sessionManager,
				settings,
				modelRegistry,
				toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
				evalToolSession,
				agentKind: options?.agentKind,
				interactivePrompts: options?.interactivePrompts,
			},
			runner,
		),
	);

	const uiContext: ExtensionUIContext = {
		...createNoOpUIContext(),
		formDialog: options?.formDialog ?? (async () => undefined),
	};
	await initializeExtensions(session, {
		uiContext,
		mode: "tui",
		reportSendError: () => {},
		reportRuntimeError: () => {},
	});

	const events: AgentSessionEvent[] = [];
	const unsub = session.subscribe(event => {
		events.push(event);
	});
	cleanups.push(async () => {
		unsub();
		await session.dispose();
		tempDir.removeSync();
	});
	return { session, mock, modelRegistry, settings, events };
}

describe("yield-to-ask pure contracts", () => {
	it("gates on asksGreenlight, excludes commit_ship / end-of-work wrap-ups, and respects manual-prereq veto", () => {
		expect(evaluateYieldToAskScores(POSITIVE_SCORES)).toBe(true);
		expect(evaluateYieldToAskScores({ ...POSITIVE_SCORES, asksGreenlight: 0.84 })).toBe(false);
		expect(evaluateYieldToAskScores({ ...POSITIVE_SCORES, actionKind: "none" })).toBe(false);
		expect(evaluateYieldToAskScores({ ...POSITIVE_SCORES, actionKind: "commit_ship" })).toBe(false);
		expect(evaluateYieldToAskScores({ ...POSITIVE_SCORES, endOfWorkWrapup: 0.5 })).toBe(false);
		expect(evaluateYieldToAskScores({ ...POSITIVE_SCORES, needsUserPrereq: 0.6 })).toBe(false);
	});

	it("preserves the closing trigger phrase in tail-biased JudgmentState slicing", () => {
		const opening = `Summary: ${"x".repeat(400)}`;
		const middle = "m".repeat(3200);
		const closing = 'I mapped all 19 slices. Say "launch" and I will start the wave.';
		const state = buildYieldToAskState({
			userRequest: "refactor the modules",
			assistantReply: `${opening}\n${middle}\n${closing}`,
		});
		expect(state.assistant_reply).toContain('Say "launch" and I will start the wave.');
	});

	it("renders structured JSON deterministically into valid ask HTML with zero label drops", () => {
		const raw = [
			"```json",
			JSON.stringify({
				kind: "form",
				fields: [
					{
						name: "commit",
						legend: "Commit `main.ts` <now>?",
						multi: false,
						options: [
							{ value: "commit", label: "Commit `main.ts`", checked: true },
							{ value: "skip", label: "Leave uncommitted", checked: true },
							{ value: "other", label: "Other (specify)" },
						],
					},
					{
						name: "extras",
						legend: "Also run:",
						multi: true,
						options: [
							{ value: "push", label: "Push to `origin`" },
							{ value: "tag", label: "Tag release" },
						],
					},
				],
			}),
			"```",
		].join("\n");

		const spec = parseExtractedAskSpec(raw);
		expect(spec?.kind).toBe("form");
		const rendered = renderExtractedAskHtml(spec!);
		expect(rendered).toBeDefined();
		expect(rendered!.html).toContain("<code>main.ts</code>");
		expect(rendered!.html).toContain("&lt;now&gt;");

		const parsed = parseHtmlForm(rendered!.html);
		expect(parsed.fields).toHaveLength(2);
		const radio = parsed.fields[0]!;
		expect(radio.kind).toBe("choice");
		if (radio.kind === "choice") {
			// Stripped accidental "Other", kept both labels intact, and enforced single checked radio.
			expect(radio.options).toHaveLength(2);
			expect(spansText(radio.options[0]!.label)).toBe("Commit main.ts");
			expect(radio.options[0]!.checked).toBe(true);
			expect(radio.options[1]!.checked).toBe(false);
		}
	});

	it("keeps a single offered action as a named confirmation field", () => {
		const spec = parseExtractedAskSpec(
			JSON.stringify({
				kind: "form",
				fields: [
					{
						name: "launch",
						legend: "Start the wave?",
						multi: false,
						options: [{ value: "launch", label: "Start it", checked: true }],
					},
				],
			}),
		);
		const rendered = spec && renderExtractedAskHtml(spec);
		expect(rendered?.form.cards).toHaveLength(0);
		expect(rendered?.form.fields).toHaveLength(1);
		expect(rendered?.form.fields[0]?.name).toBe("launch");
		expect(rendered?.form.fields[0]?.kind).toBe("choice");
		if (rendered?.form.fields[0]?.kind === "choice") {
			expect(rendered.form.fields[0].options).toHaveLength(1);
			expect(rendered.form.fields[0].options[0]?.checked).toBe(true);
		}
	});

	it("rejects unsupported booldeck extraction and drops kind=none", () => {
		expect(
			parseExtractedAskSpec(
				JSON.stringify({
					kind: "booldeck",
					yes: "Do",
					no: "Skip",
					cards: [{ name: "tests", text: "Run the remaining tests?" }],
				}),
			),
		).toBeUndefined();
		expect(renderExtractedAskHtml({ kind: "none" })).toBeUndefined();
	});

	it("formats submitted answers, option notes, and shifted image markers", () => {
		const rendered = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "ban",
					legend: "Ban 541 accounts?",
					options: [
						{ value: "do", label: "Do" },
						{ value: "skip", label: "Skip" },
					],
				},
				{
					name: "cap",
					legend: "Cap sign-ups at 10/day?",
					options: [
						{ value: "do", label: "Do" },
						{ value: "skip", label: "Skip" },
					],
				},
			],
		})!;
		const formatted = formatYieldAskAnswer(rendered.form, {
			data: { ban: "do", cap: "skip" },
			notes: [
				{
					name: "cap",
					question: "Cap sign-ups at 10/day?",
					option: "Skip",
					value: "skip",
					text: "See [Image #1]",
					images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
				},
			],
		});
		expect(formatted?.text).toContain("- Ban 541 accounts? → Do");
		expect(formatted?.text).toContain("- Cap sign-ups at 10/day? → Skip");
		expect(formatted?.text).toContain("See [Image #1]");
		expect(formatted?.images).toHaveLength(1);

		expect(formatYieldAskAnswer(rendered.form, { data: {} })).toBeUndefined();
	});

	it("preserves an explicitly submitted empty multi-select as a negative answer", () => {
		const rendered = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "add_ons",
					legend: "Enable add-ons?",
					multi: true,
					options: [
						{ value: "one", label: "One" },
						{ value: "two", label: "Two" },
					],
				},
			],
		})!;
		const answer = formatYieldAskAnswer(rendered.form, { data: { add_ons: [] } });
		expect(answer?.text).toBe("Enable add-ons? → None selected");
	});
});

describe("yield-to-ask side-call safety", () => {
	it("charges configured judge and extraction requests through the shared cost gate", async () => {
		const { session, mock, modelRegistry, settings } = await createYieldAskHarness([]);
		const admit = vi.fn(() => {
			throw new CostCapError({ spent: 2, cap: 1, message: "session cost cap" });
		});
		const costGate = { admit } as unknown as CostGateApi;
		const getApiKey = vi.spyOn(modelRegistry, "getApiKey");

		const verdict = await classifyYieldToAsk(
			{ userRequest: "Fix the bug", assistantReply: "Say launch and I will start." },
			{ settings, registry: modelRegistry, sessionId: session.sessionId, model: mock, costGate },
		);
		expect(verdict).toBeUndefined();
		expect(admit).toHaveBeenCalledTimes(1);
		expect(getApiKey).not.toHaveBeenCalled();

		admit.mockClear();
		const extracted = await extractYieldAskForm(
			{ userRequest: "Fix the bug", assistantReply: "Say launch and I will start." },
			{
				settings,
				registry: modelRegistry,
				sessionId: session.sessionId,
				activeProvider: mock.provider,
				costGate,
			},
		);
		expect(extracted).toBeUndefined();
		expect(admit).toHaveBeenCalledTimes(1);
		expect(getApiKey).not.toHaveBeenCalled();
	});

	it("catches credential lookup failures and returns promptly when the lookup is aborted", async () => {
		const { session, mock, modelRegistry, settings } = await createYieldAskHarness([]);
		const getApiKey = vi.spyOn(modelRegistry, "getApiKey");
		getApiKey.mockImplementation(async () => {
			throw new Error("restricted credential");
		});
		const input = { userRequest: "Fix the bug", assistantReply: "Say launch and I will start." };
		await expect(
			extractYieldAskForm(input, {
				settings,
				registry: modelRegistry,
				sessionId: session.sessionId,
				activeProvider: mock.provider,
			}),
		).resolves.toBeUndefined();

		const pendingKey = Promise.withResolvers<string | undefined>();
		getApiKey.mockReturnValue(pendingKey.promise);
		const controller = new AbortController();
		const extraction = extractYieldAskForm(input, {
			settings,
			registry: modelRegistry,
			sessionId: session.sessionId,
			activeProvider: mock.provider,
			signal: controller.signal,
		});
		expect(getApiKey).toHaveBeenCalled();
		controller.abort();
		await expect(extraction).resolves.toBeUndefined();
		pendingKey.resolve("test-key");
	});
});

describe("AgentSession yield-to-ask lifecycle", () => {
	it("never marks the turn complete while classifying or showing the ask, then continues the same run on submit", async () => {
		const dialogOpened = Promise.withResolvers<void>();
		const dialogAnswer = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
		let runActiveDuringDialog = false;
		let agentEndsDuringDialog = -1;
		let dialogTimeout: number | undefined = 999;

		const extracted = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "apply_fix",
					legend: "Apply the fix and run tests?",
					multi: false,
					options: [
						{ value: "apply", label: "Apply fix and test", checked: true },
						{ value: "skip", label: "Leave untouched" },
					],
				},
			],
		})!;

		vi.spyOn(yieldToAsk, "classifyYieldToAsk")
			.mockResolvedValueOnce({ shouldExtract: true, scores: POSITIVE_SCORES })
			.mockResolvedValue({
				shouldExtract: false,
				scores: { ...POSITIVE_SCORES, asksGreenlight: 0.02, actionKind: "none" },
			});
		vi.spyOn(yieldToAsk, "extractYieldAskForm").mockResolvedValueOnce(extracted);

		const { session, events } = await createYieldAskHarness(
			[
				{
					content: ["Found the root cause. Say the word and I will apply the fix and run tests."],
					stopReason: "stop",
				},
				{ content: ["Applied the fix and verified tests pass."], stopReason: "stop" },
			],
			{
				formDialog: async (_html, options) => {
					runActiveDuringDialog = session.isRunActive;
					agentEndsDuringDialog = events.filter(event => event.type === "agent_end").length;
					dialogTimeout = options?.timeout;
					dialogOpened.resolve();
					return await dialogAnswer.promise;
				},
			},
		);

		const promptPromise = session.prompt("fix the bug");
		await dialogOpened.promise;

		expect(runActiveDuringDialog).toBe(true);
		expect(agentEndsDuringDialog).toBe(0);
		expect(dialogTimeout).toBeUndefined();

		dialogAnswer.resolve({ data: { apply_fix: "apply" } });
		await promptPromise;
		await session.waitForRunEnd();

		const agentEnds = events.filter(event => event.type === "agent_end");
		expect(agentEnds).toHaveLength(1);
		expect(session.isRunActive).toBe(false);

		const userTexts = session.messages
			.filter(message => message.role === "user")
			.map(message =>
				typeof message.content === "string"
					? message.content
					: message.content
							.filter(block => block.type === "text")
							.map(block => block.text)
							.join(""),
			);
		expect(userTexts).toContain("Apply the fix and run tests? → Apply fix and test");
	});

	it("lets the turn settle cleanly with no extra turn when the user cancels the extracted ask", async () => {
		const extracted = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "commit",
					legend: "Commit the fix?",
					multi: false,
					options: [
						{ value: "commit", label: "Commit it", checked: true },
						{ value: "hold", label: "Leave uncommitted" },
					],
				},
			],
		})!;

		vi.spyOn(yieldToAsk, "classifyYieldToAsk").mockResolvedValueOnce({
			shouldExtract: true,
			scores: POSITIVE_SCORES,
		});
		vi.spyOn(yieldToAsk, "extractYieldAskForm").mockResolvedValueOnce(extracted);

		const { session, events } = await createYieldAskHarness(
			[
				{ content: ['Say "commit" and I will commit it.'], stopReason: "stop" },
				{ content: ["UNEXPECTED SECOND TURN"], stopReason: "stop" },
			],
			{ formDialog: async () => undefined },
		);

		await session.prompt("fix the bug");
		await session.waitForRunEnd();

		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
		const assistantMessages = session.messages.filter(message => message.role === "assistant");
		expect(assistantMessages).toHaveLength(1);
		expect(assistantMessages[0]!.stopReason).toBe("stop");
	});

	it("aborts the open extracted ask immediately when the user sends a new prompt from the composer", async () => {
		const dialogOpened = Promise.withResolvers<void>();
		let dialogAborted = false;

		const extracted = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "commit",
					legend: "Commit the fix?",
					multi: false,
					options: [
						{ value: "commit", label: "Commit it", checked: true },
						{ value: "hold", label: "Leave uncommitted" },
					],
				},
			],
		})!;

		vi.spyOn(yieldToAsk, "classifyYieldToAsk")
			.mockResolvedValueOnce({ shouldExtract: true, scores: POSITIVE_SCORES })
			.mockResolvedValue({
				shouldExtract: false,
				scores: { ...POSITIVE_SCORES, asksGreenlight: 0.01, actionKind: "none" },
			});
		vi.spyOn(yieldToAsk, "extractYieldAskForm").mockResolvedValueOnce(extracted);

		const { session } = await createYieldAskHarness(
			[
				{ content: ['Say "commit" and I will commit it.'], stopReason: "stop" },
				{ content: ["Skipped commit and fixed Y instead."], stopReason: "stop" },
			],
			{
				formDialog: (_html, options) => {
					dialogOpened.resolve();
					const { promise, resolve } = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
					options?.signal?.addEventListener(
						"abort",
						() => {
							dialogAborted = true;
							resolve(undefined);
						},
						{ once: true },
					);
					return promise;
				},
			},
		);

		const firstPrompt = session.prompt("fix X");
		await dialogOpened.promise;

		await session.prompt("ignore that, fix Y instead");
		await firstPrompt;
		await session.waitForRunEnd();

		expect(dialogAborted).toBe(true);
		const lastAssistant = session.getLastAssistantMessage();
		const lastText = lastAssistant?.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("");
		expect(lastText).toBe("Skipped commit and fixed Y instead.");
	});

	it("aborts the open extracted ask and runs the new turn when steered from the composer", async () => {
		const dialogOpened = Promise.withResolvers<void>();
		let dialogAborted = false;

		const extracted = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "commit",
					legend: "Commit the fix?",
					multi: false,
					options: [
						{ value: "commit", label: "Commit it", checked: true },
						{ value: "hold", label: "Leave uncommitted" },
					],
				},
			],
		})!;

		vi.spyOn(yieldToAsk, "classifyYieldToAsk")
			.mockResolvedValueOnce({ shouldExtract: true, scores: POSITIVE_SCORES })
			.mockResolvedValue({
				shouldExtract: false,
				scores: { ...POSITIVE_SCORES, asksGreenlight: 0.01, actionKind: "none" },
			});
		vi.spyOn(yieldToAsk, "extractYieldAskForm").mockResolvedValueOnce(extracted);

		const { session, events } = await createYieldAskHarness(
			[
				{ content: ['Say "commit" and I will commit it.'], stopReason: "stop" },
				{ content: ["Handled the steered request instead."], stopReason: "stop" },
			],
			{
				formDialog: (_html, options) => {
					dialogOpened.resolve();
					const { promise, resolve } = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
					options?.signal?.addEventListener(
						"abort",
						() => {
							dialogAborted = true;
							resolve(undefined);
						},
						{ once: true },
					);
					return promise;
				},
			},
		);

		const firstPrompt = session.prompt("fix X");
		await dialogOpened.promise;

		// Matches the interactive composer's streaming submission path while `#promptInFlightCount > 0`.
		await session.prompt("skip commit, do Z instead", { streamingBehavior: "steer" });
		await firstPrompt;
		await session.waitForRunEnd();

		expect(dialogAborted).toBe(true);
		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
		const lastAssistant = session.getLastAssistantMessage();
		const lastText = lastAssistant?.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("");
		expect(lastText).toBe("Handled the steered request instead.");
	});

	it("cancels an open extracted ask when a user skill custom message is successfully queued", async () => {
		const dialogOpened = Promise.withResolvers<void>();
		let dialogAborted = false;
		const extracted = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "launch",
					legend: "Launch the workflow?",
					options: [{ value: "launch", label: "Launch", checked: true }],
				},
			],
		})!;
		vi.spyOn(yieldToAsk, "classifyYieldToAsk")
			.mockResolvedValueOnce({ shouldExtract: true, scores: POSITIVE_SCORES })
			.mockResolvedValue({
				shouldExtract: false,
				scores: { ...POSITIVE_SCORES, asksGreenlight: 0.01, actionKind: "none" },
			});
		vi.spyOn(yieldToAsk, "extractYieldAskForm").mockResolvedValueOnce(extracted);

		const { session, events } = await createYieldAskHarness(
			[
				{ content: ["Say launch and I will start the workflow."], stopReason: "stop" },
				{ content: ["Ran the requested skill."], stopReason: "stop" },
			],
			{
				formDialog: (_html, options) => {
					dialogOpened.resolve();
					const { promise, resolve } = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
					options?.signal?.addEventListener(
						"abort",
						() => {
							dialogAborted = true;
							resolve(undefined);
						},
						{ once: true },
					);
					return promise;
				},
			},
		);
		const firstPrompt = session.prompt("prepare the workflow");
		await dialogOpened.promise;

		const queued = await session.promptCustomMessage(
			{
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "Run the registered workflow skill.",
				display: true,
				details: { name: "workflow", path: "/skills/workflow/SKILL.md", lineCount: 1 },
				attribution: "user",
			},
			{ streamingBehavior: "steer" },
		);
		await firstPrompt;
		await session.waitForRunEnd();

		expect(queued).toBe(true);
		expect(dialogAborted).toBe(true);
		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
		expect(session.getLastAssistantMessage()?.content).toContainEqual({
			type: "text",
			text: "Ran the requested skill.",
		});
	});

	it("settles an aborted yield ask without a false agent_pause continuation", async () => {
		const dialogOpened = Promise.withResolvers<void>();
		let dialogAborted = false;
		const extracted = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "launch",
					legend: "Launch the workflow?",
					options: [{ value: "launch", label: "Launch", checked: true }],
				},
			],
		})!;
		vi.spyOn(yieldToAsk, "classifyYieldToAsk").mockResolvedValueOnce({
			shouldExtract: true,
			scores: POSITIVE_SCORES,
		});
		vi.spyOn(yieldToAsk, "extractYieldAskForm").mockResolvedValueOnce(extracted);

		const { session, events } = await createYieldAskHarness(
			[{ content: ["Say launch and I will start the workflow."], stopReason: "stop" }],
			{
				formDialog: (_html, options) => {
					dialogOpened.resolve();
					const { promise, resolve } = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
					options?.signal?.addEventListener(
						"abort",
						() => {
							dialogAborted = true;
							resolve(undefined);
						},
						{ once: true },
					);
					return promise;
				},
			},
		);
		const promptPromise = session.prompt("prepare the workflow");
		await dialogOpened.promise;

		await session.abort({ reason: "test cancellation" });
		await promptPromise;
		await session.waitForRunEnd();

		expect(dialogAborted).toBe(true);
		expect(events.filter(event => event.type === "agent_pause")).toHaveLength(0);
		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
	});

	it("skips classification when ask tool is disabled, in rpc/externalHost modes, in subagents, or when setting is off", async () => {
		const classifySpy = vi.spyOn(yieldToAsk, "classifyYieldToAsk").mockResolvedValue({
			shouldExtract: true,
			scores: POSITIVE_SCORES,
		});

		const cases = [
			{ label: "ask tool disabled", options: { includeAskTool: false } },
			{
				label: "rpc-ui / externalHost",
				options: { backgroundLifecycle: "externalHost" as const, tuiTranscript: false },
			},
			{ label: "subagent", options: { agentKind: "sub" as const } },
			{ label: "auto without native judge", options: { yieldToAsk: "auto" as const } },
			{ label: "setting off", options: { yieldToAsk: "off" as const } },
		];

		for (const testCase of cases) {
			const { session } = await createYieldAskHarness(
				[{ content: ['Say "commit" and I will add it.'], stopReason: "stop" }],
				testCase.options,
			);
			await session.prompt(`test ${testCase.label}`);
			await session.waitForRunEnd();
		}

		// Also verify runtime deactivation of `ask` disables yield-to-ask.
		const { session: runtimeDisabled } = await createYieldAskHarness([
			{ content: ['Say "commit" and I will add it.'], stopReason: "stop" },
		]);
		runtimeDisabled.setActiveToolsByName(["record"]);
		await runtimeDisabled.prompt("test runtime disable");
		await runtimeDisabled.waitForRunEnd();

		expect(classifySpy).not.toHaveBeenCalled();
	});
});
