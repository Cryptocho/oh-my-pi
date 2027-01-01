import { asGlobalFetch } from "./helpers/fetch-mock";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { type CompactionMethod, resolveSpeculationMethod } from "@oh-my-pi/pi-coding-agent/session/compaction";
import type { CompactionBoundaries } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { COMPACTION_SELF_CHECK_MESSAGE_TYPE, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompactModule from "@oh-my-pi/snapcompact";

import {
	cfgCompaction,
	cfgCompactionAsyncEnabled,
	cfgCompactionKeepRecentTokens,
	cfgCompactionMethodOrder,
	cfgCompactionRemoteEndpoint,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";

const CONTEXT_WINDOW = 100_000;
const THRESHOLD = 50_000;
const SPECULATION_BAND_START = THRESHOLD - 8_192;
const LENGTH_FAILURE = () =>
	new compactionModule.NativeCompactionError(
		new Error("Anthropic compaction response carried no compaction block (stop reason: length)"),
	);

/** Minimal provider-shaped model for this suite; tests own behavior, not catalog availability. */
function buildModel(provider: string, id: string, contextWindow = CONTEXT_WINDOW): Model {
	const base = createMockModel({ provider, id, contextWindow, maxTokens: 64_000, reasoning: true });
	const api =
		provider === "anthropic"
			? "anthropic-messages"
			: provider === "openai"
				? "openai-responses"
				: provider === "fireworks"
					? "openai-completions"
					: "mock";
	return {
		...base,
		api,
		input: provider === "fireworks" ? ["text"] : ["text", "image"],
		compat: (provider === "anthropic" ? { supportsServerCompaction: true } : {}) as Model["compat"],
		remoteCompaction:
			provider === "anthropic"
				? { api: "anthropic-messages", enabled: true }
				: provider === "openai"
					? { api: "openai-responses", enabled: true }
					: undefined,
	} as unknown as Model;
}

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantMessage(text: string, model: Model): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 10_000,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10_100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

function selfCheckMessage(prompt: string, ordinal: number): AgentMessage {
	return {
		role: "custom",
		customType: COMPACTION_SELF_CHECK_MESSAGE_TYPE,
		content: prompt,
		display: false,
		details: { compactionOrdinal: ordinal },
		timestamp: Date.now(),
		attribution: "agent",
	};
}

function persistSelfCheck(agent: Agent, sessionManager: SessionManager, prompt: string, ordinal: number): AgentMessage {
	const message = selfCheckMessage(prompt, ordinal);
	agent.appendMessage(message);
	sessionManager.appendCustomMessageEntry(
		COMPACTION_SELF_CHECK_MESSAGE_TYPE,
		prompt,
		false,
		{ compactionOrdinal: ordinal },
		"agent",
		message.timestamp,
	);
	return message;
}

describe("async speculative compaction", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let defaultModel: Model;
	let sessionManager: SessionManager;
	let maintenance: SessionMaintenance;
	let maintenanceSettings: Settings;
	let agent: Agent;
	let events: string[];

	function appendSummarizableConversation(): void {
		const text = "conversation ".repeat(8_000);
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("response ".repeat(8_000), model));
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("final response", model));
	}

	type HostOptions = {
		asyncEnabled?: boolean;
		methodOrder?: CompactionMethod[];
		experimental?: boolean;
		recoveryTools?: boolean;
		selfCheckInterval?: number;
		thresholdPercent?: number;
	} & Partial<
		Pick<
			SessionMaintenanceHost,
			| "obfuscatePreparationForProvider"
			| "convertToLlmForSideRequest"
			| "persistTurnMessagesForMidRunCompaction"
			| "generateHandoffDocument"
			| "queueCompactionSelfCheck"
			| "promptGeneration"
			| "shake"
			| "isSpotlightCompactionAvailable"
			| "findLastAssistantMessage"
			| "hasSessionBeforeCompactHandlers"
			| "nonMessageTokenSource"
			| "getContextUsage"
		>
	>;

	function createMaintenance({
		asyncEnabled = true,
		methodOrder = ["soft"],
		experimental = false,
		recoveryTools = true,
		selfCheckInterval = 5,
		thresholdPercent = 50,
		...overrides
	}: HostOptions = {}): SessionMaintenance {
		agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		maintenanceSettings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": asyncEnabled,
			"compaction.methodOrder": methodOrder,
			"compaction.thresholdPercent": thresholdPercent,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.experimentalContextManagement": experimental,
			"compaction.longTaskSelfCheckInterval": selfCheckInterval,
		});
		const fields: Record<string, unknown> = {
			agent,
			sessionManager,
			settings: maintenanceSettings,
			modelRegistry,
			sideStreamFn: async () => {
				throw new Error("The compact seam should be used instead of the side stream");
			},
			providerSessionState: new Map(),
			model: () => model,
			promptGeneration: () => 0,
			hasExperimentalContextRolloverTools: () => recoveryTools,
			queueExperimentalContextNotesReminder: () => events.push("notes-reminder"),
			sessionId: () => sessionManager.getSessionId(),
			messages: () => agent.state.messages,
			baseSystemPrompt: () => ["Test"],
			planReferencePath: () => "",
			nonMessageTokenSource: () => ({}),
			emitSessionEvent: async (event: { type: string }) => void events.push(event.type),
			persistTurnMessagesForMidRunCompaction: async () => false,
			buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
			replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
			convertToLlmForSideRequest: (messages: AgentMessage[]) => messages,
			buildLiveProviderContext: async (): Promise<Context> => ({ messages: [] }),
			obfuscateTextForProvider: (text: string | undefined) => text,
			obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
			shake: async () => ({ modified: false, tokensRemoved: 0 }),
			dropImages: async () => ({ removed: 0 }),
			runRecoveryCompactionWithRollback: async () => ({ continuationScheduled: false }),
			...overrides,
		};
		// Every other host callback is a no-op returning undefined.
		const host = new Proxy(fields, {
			get: (target, key) => (typeof key !== "string" || key in target ? target[key as string] : () => undefined),
		}) as unknown as SessionMaintenanceHost;
		return new SessionMaintenance(host);
	}

	/** Spies `compact`; call `n` returns `summary n` plus `extra(n)`, after awaiting `before`. */
	function stubCompact(
		extra: (call: number) => Partial<compactionModule.CompactionResult> = () => ({}),
		before?: () => Promise<void>,
	) {
		let call = 0;
		return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			const n = ++call;
			await before?.();
			return {
				summary: `summary ${n}`,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
				...extra(n),
			};
		});
	}

	function stubSnapcompact() {
		return vi.spyOn(snapcompactModule, "compact").mockImplementation(async preparation => ({
			summary: "snapcompact archive",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
	}

	/** Holds the stubbed summarizer until `release()`. */
	function gate() {
		const started = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		return {
			started: started.promise,
			release: () => released.resolve(),
			hold: async () => {
				started.resolve();
				await released.promise;
			},
		};
	}

	function useModel(provider: string, id: string, methodOrder: CompactionMethod[] = ["remote"]): void {
		model = buildModel(provider, id);
		authStorage.keys.setRuntime(provider, "test-key");
		maintenance = createMaintenance({ methodOrder });
	}

	async function waitForState(state: "idle" | "running" | "armed"): Promise<void> {
		for (let microtask = 0; microtask < 100 && maintenance.speculationState !== state; microtask++) {
			await Promise.resolve();
		}
		if (maintenance.speculationState !== state) throw new Error(`Speculation did not become ${state}`);
	}

	async function arm(): Promise<void> {
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
	}

	const defer = (tokens: number) => maintenance.deferThresholdCompactionToSpeculation(tokens, CONTEXT_WINDOW);
	const runThreshold = (triggerContextTokens = THRESHOLD, pendingContextTokens?: number) =>
		maintenance.runAutoCompaction("threshold", false, { triggerContextTokens, pendingContextTokens });
	const compactions = () => sessionManager.getEntries().filter(entry => entry.type === "compaction");
	const lastCompaction = () => compactions().at(-1);
	const rewindLastReply = () => {
		const branch = sessionManager.getBranch();
		sessionManager.branch(branch[branch.length - 2].id);
	};

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		defaultModel = buildModel("anthropic", "claude-sonnet-4-5");
	});

	beforeEach(() => {
		model = defaultModel;
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model]);
		sessionManager = SessionManager.inMemory();
		events = [];
		appendSummarizableConversation();
		maintenance = createMaintenance();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	it("reminds only near threshold once per experimental window, including the first and reset windows", async () => {
		maintenance = createMaintenance({ experimental: true });
		const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
		const reminders = () => events.filter(event => event === "notes-reminder").length;
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START - 1, CONTEXT_WINDOW);
		expect(reminders()).toBe(0);
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		maintenance.resetForNewPrompt();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 1, CONTEXT_WINDOW);
		expect(reminders()).toBe(1);
		expect(maintenance.speculationState).toBe("idle");

		await runThreshold();
		expect(lastCompaction()?.details).toEqual({ kind: "experimental-context-rollover", version: 1 });
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(reminders()).toBe(2);
		sessionManager.appendResetBoundary();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(reminders()).toBe(3);
		expect(network).not.toHaveBeenCalled();
	});

	it("keeps legacy speculation when experimental recovery tools are unavailable", async () => {
		maintenance = createMaintenance({ experimental: true, recoveryTools: false });
		const compactSpy = stubCompact();
		await arm();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(events).not.toContain("notes-reminder");
	});

	it("does not call the summarizer below the speculative band, then arms inside it", async () => {
		const compactSpy = stubCompact();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START - 1, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await waitForState("armed");
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("waits for the fifth committed threshold compaction by default", async () => {
		const ordinals: number[] = [];
		maintenance = createMaintenance({
			queueCompactionSelfCheck: (_prompt, ordinal) => {
				ordinals.push(ordinal);
				return true;
			},
		});
		stubCompact();

		for (let ordinal = 1; ordinal < 5; ordinal++) {
			await runThreshold();
			expect(lastCompaction()?.autoCompactionReason).toBe("threshold");
			expect(ordinals).toHaveLength(0);
			appendSummarizableConversation();
		}

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(ordinals).toEqual([5]);
		expect(maintenance.speculationState).toBe("idle");
	});

	it("preserves replacement-token text in a missing active request", () => {
		const request = "Preserve $& and $' and $` literally.";
		sessionManager.appendMessage({ ...userMessage(request), attribution: "user" });
		const prompts: string[] = [];
		maintenance = createMaintenance({
			selfCheckInterval: 1,
			queueCompactionSelfCheck: prompt => {
				prompts.push(prompt);
				return true;
			},
		});

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain(request);
	});

	const prepared = { thresholdPercent: 50, speculationPercent: (SPECULATION_BAND_START / CONTEXT_WINDOW) * 100 };
	const blocking = { thresholdPercent: 50, speculationPercent: null };
	it.each<{ when: string; options: HostOptions; textOnly?: boolean; expected: CompactionBoundaries | null }>([
		{ when: "a summary is prepared", options: {}, expected: prepared },
		{ when: "background preparation is off", options: { asyncEnabled: false }, expected: blocking },
		{
			when: "an extension intercepts compaction",
			options: { hasSessionBeforeCompactHandlers: () => true },
			expected: blocking,
		},
		{ when: "rollover needs no method", options: { experimental: true, methodOrder: [] }, expected: blocking },
		{ when: "no method is configured", options: { methodOrder: [] }, expected: null },
		{
			when: "the only method needs images on a text-only model",
			options: { methodOrder: ["snapcompact"] },
			textOnly: true,
			expected: null,
		},
		{
			when: "fixed context overfills the threshold",
			options: { nonMessageTokenSource: () => ({ systemPrompt: ["word ".repeat(CONTEXT_WINDOW)] }) },
			expected: null,
		},
	])("reports the boundaries a threshold pass acts on when $when", async ({ options, textOnly, expected }) => {
		if (textOnly) model = { ...defaultModel, input: ["text"] };
		stubCompact();
		maintenance = createMaintenance(options);
		expect(maintenance.compactionBoundaries).toEqual(expected);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		if (expected) expect(maintenance.speculationState !== "idle").toBe(expected === prepared);
		await runThreshold();
		expect(compactions()).toHaveLength(expected ? 1 : 0);
	});

	it("reports no boundaries when the model's window is unknown", () => {
		model = { ...defaultModel, contextWindow: null };
		maintenance = createMaintenance();
		expect(maintenance.compactionBoundaries).toBeNull();
	});

	it.each(["shake", "spotlight"] as const)("counts a successful threshold %s once", async action => {
		const checks: number[] = [];
		let shakes = 0;
		maintenance = createMaintenance({
			methodOrder: [action],
			selfCheckInterval: 2,
			isSpotlightCompactionAvailable: () => true,
			shake: async () => {
				shakes++;
				return {
					mode: "elide",
					toolResultsDropped: 0,
					blocksDropped: 1,
					tokensFreed: 20_000,
					...(action === "spotlight" ? { usedSpotlight: true } : {}),
				};
			},
			queueCompactionSelfCheck: (_prompt, ordinal) => {
				checks.push(ordinal);
				return true;
			},
		});

		await runThreshold();
		expect(shakes).toBe(1);
		expect(checks).toHaveLength(0);
		await runThreshold();
		expect(checks).toEqual([2]);
		expect(shakes).toBe(1);
	});

	it("counts one fallback summary, not the failed Shake attempt plus the summary", async () => {
		const checks: number[] = [];
		let shakes = 0;
		maintenance = createMaintenance({
			methodOrder: ["shake", "soft"],
			selfCheckInterval: 2,
			shake: async () => {
				shakes++;
				return { mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 };
			},
			queueCompactionSelfCheck: (_prompt, ordinal) => {
				checks.push(ordinal);
				return true;
			},
		});
		stubCompact();

		await runThreshold();
		expect(shakes).toBe(1);
		expect(lastCompaction()?.autoCompactionReason).toBe("threshold");
		await runThreshold();
		expect(checks).toEqual([2]);
		expect(shakes).toBe(1);
	});

	it("keeps an over-threshold failure blocking instead of deferring its follow-up to speculation", async () => {
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));

		const failed = await runThreshold(THRESHOLD + 1);
		expect(failed.automaticContinuationBlocked).toBe(true);
		expect(defer(SPECULATION_BAND_START)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");

		await runThreshold(THRESHOLD + 1);
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(maintenance.speculationState).toBe("idle");
	});

	it("does not retain a failure marker when the post-prune threshold input is below trigger", async () => {
		sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(userMessage("earlier request"));
		sessionManager.appendMessage(assistantMessage("earlier response", model));
		sessionManager.appendMessage(userMessage("retained request"));
		sessionManager.appendMessage(assistantMessage("retained response", model));
		maintenance = createMaintenance();
		let calls = 0;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			calls++;
			if (calls === 1) throw new Error("400 invalid request");
			return {
				summary: "speculative summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});

		const failed = await runThreshold(THRESHOLD - 1);
		expect(failed.automaticContinuationBlocked).not.toBe(true);

		expect(defer(THRESHOLD + 1_000)).toBe(true);
		await waitForState("armed");
		expect(compactSpy).toHaveBeenCalledTimes(2);
		maintenance.cancelSpeculation();
	});

	it("keeps the failed-threshold marker when an idle shake frees too little context", async () => {
		maintenance = createMaintenance({
			getContextUsage: () => ({ tokens: 90_000, contextWindow: CONTEXT_WINDOW, percent: 90 }),
			shake: async () => ({ mode: "elide", toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 5_000 }),
		});
		const repeatedFailure = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("400 invalid request"));
		await runThreshold(THRESHOLD + 1);
		await maintenance.runAutoCompaction("idle", false, {
			methodsOverride: ["shake"],
			triggerContextTokens: 90_000,
		});

		const deferred = defer(SPECULATION_BAND_START);
		if (deferred) maintenance.cancelSpeculation();
		expect(deferred).toBe(false);
		expect(repeatedFailure).toHaveBeenCalledTimes(1);
	});

	it("does not clear the failed-threshold marker for an idle compaction entry without headroom", async () => {
		maintenance = createMaintenance({
			getContextUsage: () => ({ tokens: 90_000, contextWindow: CONTEXT_WINDOW, percent: 90 }),
		});
		let calls = 0;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			calls++;
			if (calls === 1) throw new Error("400 invalid request");
			return {
				summary: "idle summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});

		await runThreshold(THRESHOLD + 1);
		await maintenance.runAutoCompaction("idle", false, {
			methodsOverride: ["soft"],
			triggerContextTokens: 90_000,
		});

		expect(lastCompaction()?.autoCompactionReason).toBe("idle");
		const deferred = defer(SPECULATION_BAND_START);
		if (deferred) maintenance.cancelSpeculation();
		expect(deferred).toBe(false);
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ percent: 50, threshold: 50_000, earlyStart: 41_808 },
		{ percent: 70, threshold: 70_000, earlyStart: 61_250 },
	])(
		"queues the Main checkpoint at the dynamic $percent% pre-threshold start, before speculation",
		async ({ percent, threshold, earlyStart }) => {
			const prompts: string[] = [];
			const ordinals: number[] = [];
			maintenance = createMaintenance({
				selfCheckInterval: 1,
				thresholdPercent: percent,
				queueCompactionSelfCheck: (prompt, ordinal) => {
					prompts.push(prompt);
					ordinals.push(ordinal);
					return true;
				},
			});
			const compactSpy = stubCompact();

			maintenance.maybeStartSpeculativeCompaction(earlyStart - 1, CONTEXT_WINDOW);
			expect(prompts).toHaveLength(0);
			expect(maintenance.speculationState).toBe("idle");

			maintenance.maybeStartSpeculativeCompaction(earlyStart, CONTEXT_WINDOW);
			expect(prompts).toHaveLength(1);
			expect(ordinals).toEqual([1]);
			expect(maintenance.speculationState).toBe("idle");
			expect(compactSpy).not.toHaveBeenCalled();

			// The hard threshold cannot outrun a checkpoint queued at the earlier
			// boundary while the Main has not yet received/responded to it.
			await runThreshold(threshold);
			expect(compactSpy).not.toHaveBeenCalled();
			expect(compactions()).toHaveLength(0);

			persistSelfCheck(agent, sessionManager, prompts[0], ordinals[0]);
			const reply = assistantMessage("Rechecked the request; continuing the remaining work.", model);
			agent.appendMessage(reply);
			sessionManager.appendMessage(reply);

			// Once Main has responded, normal eager speculation resumes for the
			// same cycle and the eventual compaction does not ask twice.
			maintenance.maybeStartSpeculativeCompaction(earlyStart, CONTEXT_WINDOW);
			await waitForState("armed");
			await runThreshold(threshold);
			expect(prompts).toHaveLength(1);
			expect(lastCompaction()?.autoCompactionReason).toBe("threshold");
		},
	);

	it("uses the real threshold before SnapCompact when async speculation is disabled", async () => {
		const prompts: string[] = [];
		const ordinals: number[] = [];
		maintenance = createMaintenance({
			asyncEnabled: false,
			methodOrder: ["snapcompact"],
			selfCheckInterval: 1,
			queueCompactionSelfCheck: (prompt, ordinal) => {
				prompts.push(prompt);
				ordinals.push(ordinal);
				return true;
			},
		});
		const snapcompactSpy = stubSnapcompact();

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(prompts).toHaveLength(0);
		expect(maintenance.speculationState).toBe("idle");
		await runThreshold(THRESHOLD);
		expect(ordinals).toEqual([1]);
		expect(snapcompactSpy).not.toHaveBeenCalled();

		persistSelfCheck(agent, sessionManager, prompts[0], ordinals[0]);
		const reply = assistantMessage("Checkpoint completed before local compaction.", model);
		agent.appendMessage(reply);
		sessionManager.appendMessage(reply);
		await runThreshold(THRESHOLD);
		expect(prompts).toHaveLength(1);
		expect(snapcompactSpy).toHaveBeenCalledTimes(1);
		expect(lastCompaction()?.method).toBe("snapcompact");
	});

	it("does not trigger a threshold checkpoint for a cache bridge below the normal early band", async () => {
		model = buildModel("anthropic", "claude-sonnet-4-5", 200_000);
		const prompts: number[] = [];
		let handoffs = 0;
		const generateHandoffDocument = async () => {
			handoffs++;
			return "## Goal\nKeep working on the current task.\n";
		};
		const lastAssistantAt = (input: number) => {
			const message = assistantMessage("waiting on tool", model);
			message.usage = { ...message.usage, input, totalTokens: input + message.usage.output };
			return message;
		};
		maintenance = createMaintenance({
			methodOrder: ["handoff"],
			selfCheckInterval: 1,
			thresholdPercent: 95,
			generateHandoffDocument,
			findLastAssistantMessage: () => lastAssistantAt(30_000),
			queueCompactionSelfCheck: (_prompt, ordinal) => {
				prompts.push(ordinal);
				return true;
			},
		});
		expect(await maintenance.startBridgeCompaction()).toBe("armed");
		expect(prompts).toHaveLength(0);
		maintenance.cancelSpeculation();

		maintenance = createMaintenance({
			methodOrder: ["handoff"],
			selfCheckInterval: 1,
			thresholdPercent: 95,
			generateHandoffDocument,
			findLastAssistantMessage: () => lastAssistantAt(166_250),
			queueCompactionSelfCheck: (_prompt, ordinal) => {
				prompts.push(ordinal);
				return true;
			},
		});
		expect(await maintenance.startBridgeCompaction()).toBe("failed-unaccepted");
		expect(prompts).toEqual([1]);
		expect(handoffs).toBe(1);
	});

	it("retries an undelivered checkpoint after resume and recognizes a delivered one", async () => {
		maintenance = createMaintenance({
			selfCheckInterval: 2,
		});
		stubCompact();
		await runThreshold();
		expect(lastCompaction()?.autoCompactionReason).toBe("threshold");

		// The next due ordinal survives compaction and session-manager recreation.
		const undeliveredPrompts: string[] = [];
		const undeliveredOrdinals: number[] = [];
		maintenance = createMaintenance({
			selfCheckInterval: 2,
			queueCompactionSelfCheck: (prompt, ordinal) => {
				undeliveredPrompts.push(prompt);
				undeliveredOrdinals.push(ordinal);
				return true;
			},
		});
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(undeliveredPrompts).toHaveLength(1);
		expect(undeliveredOrdinals).toEqual([2]);

		// A queued-but-never-delivered request has no durable marker, so resume retries it.
		const retryPrompts: string[] = [];
		const retryOrdinals: number[] = [];
		maintenance = createMaintenance({
			selfCheckInterval: 2,
			queueCompactionSelfCheck: (prompt, ordinal) => {
				retryPrompts.push(prompt);
				retryOrdinals.push(ordinal);
				return true;
			},
		});
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(retryPrompts).toHaveLength(1);

		persistSelfCheck(agent, sessionManager, retryPrompts[0], retryOrdinals[0]);
		const reply = assistantMessage("Checkpoint completed; continuing the task.", model);
		sessionManager.appendMessage(reply);
		agent.appendMessage(reply);

		// The delivered hidden custom message is the persisted marker; the
		// resumed maintenance instance must not queue a duplicate for ordinal 2.
		const resumedPrompts: string[] = [];
		maintenance = createMaintenance({
			selfCheckInterval: 2,
			queueCompactionSelfCheck: prompt => {
				resumedPrompts.push(prompt);
				return true;
			},
		});
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(resumedPrompts).toHaveLength(0);
		await waitForState("armed");
		maintenance.cancelSpeculation();
	});

	it("retries a canceled queued checkpoint after its prompt generation changes", async () => {
		let generation = 0;
		const prompts: number[] = [];
		maintenance = createMaintenance({
			selfCheckInterval: 1,
			promptGeneration: () => generation,
			queueCompactionSelfCheck: (_prompt, ordinal) => {
				prompts.push(ordinal);
				return true;
			},
		});
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(prompts).toEqual([1]);

		generation++;
		await runThreshold();
		expect(prompts).toEqual([1, 1]);
		expect(compactions()).toHaveLength(0);
	});

	it("retries a persisted checkpoint after the provider returns an error", async () => {
		const prompts: number[] = [];
		maintenance = createMaintenance({
			selfCheckInterval: 1,
			queueCompactionSelfCheck: (_prompt, ordinal) => {
				prompts.push(ordinal);
				return true;
			},
		});
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(prompts).toEqual([1]);

		persistSelfCheck(agent, sessionManager, "Review the active task.", 1);
		const failure = { ...assistantMessage("Provider request failed.", model), stopReason: "error" as const };
		agent.appendMessage(failure);
		sessionManager.appendMessage(failure);

		// Resume through the journal to exercise cleanup of an unanswered failed call.
		maintenance = createMaintenance({
			selfCheckInterval: 1,
			queueCompactionSelfCheck: (_prompt, ordinal) => {
				prompts.push(ordinal);
				return true;
			},
		});
		await runThreshold();
		expect(prompts).toEqual([1, 1]);
		expect(compactions()).toHaveLength(0);
	});

	it("starts a fresh interval after a persisted reset boundary", async () => {
		const prompts: number[] = [];
		maintenance = createMaintenance({
			selfCheckInterval: 2,
			queueCompactionSelfCheck: (_prompt, ordinal) => {
				prompts.push(ordinal);
				return true;
			},
		});
		stubCompact();
		await runThreshold();
		expect(lastCompaction()?.autoCompactionReason).toBe("threshold");
		expect(prompts).toHaveLength(0);

		sessionManager.appendResetBoundary();
		appendSummarizableConversation();
		maintenance = createMaintenance({
			selfCheckInterval: 2,
			queueCompactionSelfCheck: (_prompt, ordinal) => {
				prompts.push(ordinal);
				return true;
			},
		});
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(prompts).toHaveLength(0);
		await waitForState("armed");
		maintenance.cancelSpeculation();
	});

	it("applies an Anthropic snapshot after append-only growth without dropping its tail or new turns", async () => {
		useModel("anthropic", "claude-sonnet-4-6");
		const held = gate();
		const compactSpy = stubCompact(
			() => ({
				preserveData: {
					anthropicCompaction: { provider: "anthropic", content: "summary 1", signature: "snapshot-signature" },
				},
			}),
			held.hold,
		);
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await held.started;
		const snapshotLeafId = sessionManager.getBranch().at(-1)?.id;
		// Growth beyond the recovery band does not change the signed snapshot.
		const added = [
			userMessage(`post-snapshot request ${"growth ".repeat(45_000)}`),
			assistantMessage("post-snapshot reply", model),
		];
		for (const message of added) sessionManager.appendMessage(message);
		held.release();
		await waitForState("armed");

		await runThreshold();
		expect(lastCompaction()?.providerReplayThroughEntryId).toBe(snapshotLeafId);
		expect(compactSpy).toHaveBeenCalledTimes(1);
		const rebuilt = sessionManager.buildSessionContext().messages;
		for (const messages of [agent.state.messages, rebuilt]) {
			expect(messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "user", "assistant"]);
			expect(messages[0]).toMatchObject({ providerPayload: { signature: "snapshot-signature" } });
			expect(messages.slice(-2)).toEqual(added);
		}
	});

	it("invalidates an Anthropic snapshot when its prefix is rewound", async () => {
		useModel("anthropic", "claude-sonnet-4-6");
		const compactSpy = stubCompact(n => ({
			preserveData: {
				anthropicCompaction: { provider: "anthropic", content: `summary ${n}`, signature: `signature ${n}` },
			},
		}));
		await arm();
		rewindLastReply();
		sessionManager.appendMessage(assistantMessage("rewritten prefix", model));
		sessionManager.appendMessage(userMessage("new suffix"));

		await runThreshold();
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(lastCompaction()?.summary).toBe("summary 2");
	});

	it("preserves an in-flight native interval through the next compaction", async () => {
		useModel("openai", "gpt-5");
		const held = gate();
		stubCompact(
			() => ({
				preserveData: {
					openaiRemoteCompaction: {
						version: "v2",
						provider: model.provider,
						replacementHistory: [{ type: "compaction_summary", summary: "snapshot" }],
						usedTokens: 1_000,
					},
				},
			}),
			held.hold,
		);
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await held.started;
		sessionManager.appendMessage(userMessage("post-snapshot request"));
		sessionManager.appendMessage({
			...assistantMessage("", model),
			content: [{ type: "toolCall", id: "call-after-snapshot", name: "read", arguments: { path: "src/index.ts" } }],
			stopReason: "toolUse",
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-after-snapshot",
			toolName: "read",
			content: [{ type: "text", text: "file contents" }],
			isError: false,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(userMessage("post-snapshot follow-up"));
		held.release();
		await waitForState("armed");

		await runThreshold();
		expect(agent.state.messages.map(message => message.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"user",
		]);
		expect(agent.state.messages[1]).toMatchObject({ content: [{ type: "text", text: "post-snapshot request" }] });

		const prepare = () => {
			const preparation = compactionModule.prepareCompaction(
				sessionManager.getBranch(),
				{ ...compactionModule.DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
				model,
				agent.tokenizer,
			);
			if (!preparation) throw new Error("Expected a compactable branch");
			const all = [
				...preparation.messagesToSummarize,
				...preparation.turnPrefixMessages,
				...preparation.recentMessages,
			];
			return { preparation, all };
		};
		const replayedInterval = agent.state.messages.slice(1);
		// The journal still ends at the compaction record, but the payload does
		// not cover the user/tool exchange appended after its snapshot.
		const next = prepare();
		expect(next.all).toEqual(replayedInterval);
		expect(next.preparation.recentMessages.map(message => message.role)).toEqual(["user"]);

		const afterCommit = userMessage("request after native commit");
		sessionManager.appendMessage(afterCommit);
		const later = prepare();
		expect(later.all).toEqual([...replayedInterval, afterCommit]);
		expect(later.preparation.previousPreserveData).toEqual(next.preparation.previousPreserveData);

		sessionManager.appendResetBoundary();
		const fresh = [userMessage("fresh history after clear"), userMessage("fresh retained request")];
		for (const message of fresh) sessionManager.appendMessage(message);
		const cleared = prepare();
		expect(cleared.preparation.previousPreserveData).toBeUndefined();
		expect(cleared.all).toEqual(fresh);
	});

	it("routes speculative compaction through the session secret boundary", async () => {
		model = buildModel("openai", "gpt-5");
		authStorage.keys.setRuntime("openai", "test-key");
		maintenance = createMaintenance({
			methodOrder: ["remote"],
			obfuscatePreparationForProvider: preparation => ({ ...preparation, previousSummary: "MARKED PREVIOUS" }),
			convertToLlmForSideRequest: messages =>
				messages.map(message =>
					"content" in message && typeof message.content === "string"
						? { ...message, content: `MARKED:${message.content}` }
						: message,
				) as never,
		});
		const compactSpy = stubCompact();
		await arm();
		expect(compactSpy).toHaveBeenCalledTimes(1);

		const [capturedPreparation, , , , , capturedOptions] = compactSpy.mock.calls[0] ?? [];
		expect(capturedPreparation?.previousSummary).toBe("MARKED PREVIOUS");
		const converted = capturedOptions?.convertToLlm?.([{ role: "user", content: "probe", timestamp: 1 }]);
		expect(converted?.[0]).toMatchObject({ role: "user", content: "MARKED:probe" });
	});

	it("discards stale remote speculation when visible native replacement history exceeds recovery headroom", async () => {
		useModel("openai", "gpt-5");
		const nativeCompactionItem = { type: "compaction", encrypted_content: "opaque-state" };
		const retainedNativeMessage = {
			role: "user",
			content: [{ type: "input_text", text: "native-history-token ".repeat(45_000) }],
		};
		const compactSpy = stubCompact(n =>
			n === 1
				? {
						preserveData: {
							openaiRemoteCompaction: {
								provider: model.provider,
								replacementHistory: [retainedNativeMessage, nativeCompactionItem],
								compactionItem: nativeCompactionItem,
							},
						},
					}
				: {},
		);
		await arm();
		sessionManager.appendMessage(userMessage("post-snapshot request"));

		await runThreshold(THRESHOLD + 1_000);
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(lastCompaction()?.summary).toBe("summary 2");
	});

	it("keeps a shrinking native compaction even when its opaque ciphertext is large", async () => {
		model = buildModel("openai", "gpt-5");
		authStorage.keys.setRuntime("openai", "test-key");
		maintenance = createMaintenance({ asyncEnabled: false, methodOrder: ["remote"] });
		const nativeCompactionItem = { type: "compaction", encrypted_content: "opaque-native-state ".repeat(50_000) };
		stubCompact(() => ({
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					replacementHistory: [nativeCompactionItem],
					compactionItem: nativeCompactionItem,
				},
			},
		}));

		await runThreshold();
		expect(lastCompaction()?.method).toBe("remote");
		expect(lastCompaction()?.tokensAfter).toBeLessThan(THRESHOLD);
		expect(agent.state.messages[0]).toMatchObject({
			role: "compactionSummary",
			providerPayload: { type: "openaiResponsesHistory", items: [nativeCompactionItem] },
		});
	});

	it("does not use cleared native history to accept an expanding post-clear summary", async () => {
		sessionManager.appendCompaction("old native summary", undefined, "", THRESHOLD, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					replacementHistory: [
						{ role: "user", content: [{ type: "input_text", text: "cleared history ".repeat(40_000) }] },
					],
				},
			},
		});
		sessionManager.appendResetBoundary();
		const freshUser = userMessage("fresh conversation ".repeat(400));
		sessionManager.appendMessage(freshUser);
		sessionManager.appendMessage(assistantMessage("fresh response ".repeat(400), model));
		sessionManager.appendMessage(userMessage("retained request"));
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		stubCompact(() => ({ summary: "expanding summary ".repeat(4_000) }));

		const result = await runThreshold(THRESHOLD + 1);
		expect(result.automaticContinuationBlocked).toBe(true);
		expect(compactions()).toHaveLength(1);
		expect(agent.state.messages[0]).toEqual(freshUser);
	});

	/** A short conversation ending in `last`. */
	function appendShortConversation(last: AssistantMessage): AssistantMessage {
		sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(userMessage("earlier request ".repeat(400)));
		sessionManager.appendMessage(assistantMessage("earlier response ".repeat(400), model));
		sessionManager.appendMessage(userMessage("retained request"));
		sessionManager.appendMessage(last);
		return last;
	}

	it("suppresses speculation at a dead-end cut point and re-arms when the cut point advances", async () => {
		const boundary = assistantMessage("tool boundary", model);
		boundary.usage = { ...boundary.usage, input: THRESHOLD + 1_000, output: 0, totalTokens: THRESHOLD + 1_000 };
		appendShortConversation(boundary);
		maintenance = createMaintenance({
			asyncEnabled: false,
			persistTurnMessagesForMidRunCompaction: async () => true,
		});
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const activeMessages = agent.state.messages;
		const compactSpy = stubCompact(() => ({ summary: "expanding summary ".repeat(20_000) }));
		const context = { message: boundary, toolResults: [], willContinue: true };
		const midRun = async () => {
			await maintenance.maintainContextMidRun(activeMessages, undefined, context);
			await maintenance.speculationCompletion();
		};

		await midRun();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		cfgCompactionAsyncEnabled.override(maintenanceSettings, true);
		await midRun();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(compactions()).toHaveLength(0);

		const nextRequest = userMessage("new request opens a cut point");
		sessionManager.appendMessage(nextRequest);
		activeMessages.push(nextRequest);
		await midRun();
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	/** A short conversation ending in a tool call whose result has not arrived. */
	function appendPendingToolCall(): AssistantMessage {
		return appendShortConversation({
			...assistantMessage("", model),
			content: [{ type: "toolCall", id: "call-1", name: "wait", arguments: {} }],
			stopReason: "toolUse",
		});
	}

	it("bridges a pending tool call from what preceded it and commits at the tool's turn end below the threshold", async () => {
		const pending = appendPendingToolCall();
		let handoffMessages: readonly AgentMessage[] | undefined;
		maintenance = createMaintenance({
			methodOrder: ["handoff"],
			persistTurnMessagesForMidRunCompaction: async () => true,
			generateHandoffDocument: async (_instructions, options) => {
				handoffMessages = options.messages;
				return "## Goal\nFinish once the tool returns.\n";
			},
		});
		// The live loop holds the call while its tool runs.
		agent.replaceMessages([...sessionManager.buildSessionContext().messages, pending]);
		expect(maintenance.bridgeCompactionEstimate(80_000)).toEqual({ summaryTokens: 5_000, keptTokens: 5_001 });

		expect(await maintenance.startBridgeCompaction()).toBe("armed");
		// The call's result has not arrived: the summarized request is the one the cache holds.
		expect(handoffMessages?.map(message => message.role)).toEqual(["user", "assistant", "user"]);

		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "wait",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: Date.now(),
		};
		sessionManager.appendMessage(result);
		agent.state.messages.push(result);
		await maintenance.maintainContextMidRun(agent.state.messages, undefined, {
			message: pending,
			toolResults: [result],
			willContinue: true,
		});

		expect(compactions()).toHaveLength(1);
		const roles = sessionManager.buildSessionContext().messages.map(message => message.role);
		expect(roles[0]).toBe("compactionSummary");
		expect(roles.slice(-2)).toEqual(["assistant", "toolResult"]);
	});

	it("reports whether a failed bridge reached the provider, and offers none without a bridge-capable method", async () => {
		const pending = appendPendingToolCall();
		let billed = false;
		maintenance = createMaintenance({
			methodOrder: ["handoff"],
			generateHandoffDocument: async (_instructions, options) => {
				if (billed) options.onAttempt?.(assistantMessage("", model));
				return undefined;
			},
		});
		agent.replaceMessages([...sessionManager.buildSessionContext().messages, pending]);
		expect(await maintenance.startBridgeCompaction()).toBe("failed-unaccepted");
		billed = true;
		expect(await maintenance.startBridgeCompaction()).toBe("failed-accepted");

		// Soft summaries read nothing from the prompt cache.
		expect(createMaintenance({ methodOrder: ["soft"] }).bridgeCompactionEstimate(80_000)).toBeUndefined();
	});

	it.each([
		[
			"a reset boundary",
			THRESHOLD,
			undefined,
			() => {
				sessionManager.appendResetBoundary();
				appendSummarizableConversation();
			},
		],
		[
			"post-snapshot branch growth prevents recovery headroom",
			THRESHOLD + 40_000,
			undefined,
			() => {
				// Pushes projected tokens above the recovery band (40k).
				sessionManager.appendMessage(assistantMessage("large-tail-token ".repeat(45_000), model));
			},
		],
		[
			"a persisted custom message prevents recovery headroom",
			THRESHOLD + 40_000,
			undefined,
			() => {
				// Custom messages participate in the rebuilt model context like an assistant turn.
				sessionManager.appendCustomMessageEntry(
					"skill-prompt",
					"large-custom-token ".repeat(45_000),
					true,
					undefined,
					"user",
				);
			},
		],
		[
			"a pending prompt exhausts recovery headroom",
			THRESHOLD + 45_000,
			45_000,
			() => {
				sessionManager.appendMessage(userMessage("post-snapshot request"));
			},
		],
	] as const)("discards an armed summary after %s and re-summarizes", async (_label, trigger, pending, change) => {
		const compactSpy = stubCompact();
		await arm();
		change();
		await runThreshold(trigger, pending);
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(lastCompaction()?.summary).toBe("summary 2");
	});

	it.each<[string, HostOptions]>([
		["async compaction is disabled", { asyncEnabled: false }],
		// Snapcompact is local and effectively instant: no summarization latency to hide.
		["snapcompact leads the configured methods", { methodOrder: ["snapcompact", "soft"] }],
	])("neither speculates nor defers when %s", (_label, options) => {
		maintenance = createMaintenance(options);
		const compactSpy = vi.spyOn(compactionModule, "compact");
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(defer(THRESHOLD + 1)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("discards an armed summary when the real pass resolves to snapcompact", async () => {
		const compactSpy = stubCompact();
		const snapSpy = stubSnapcompact();
		await arm();
		// Method order changed after arming: the stale LLM summary must not override the local method.
		cfgCompactionMethodOrder.override(maintenanceSettings, ["snapcompact"]);

		await runThreshold();
		expect(snapSpy).toHaveBeenCalledTimes(1);
		expect(lastCompaction()?.summary).toBe("snapcompact archive");
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("clears an armed speculation when manual compaction starts, re-issuing the agent's effective system prompt", async () => {
		// A per-turn `before_agent_start` override lives only on the agent; provider-native compaction
		// re-issues the live request, so it must carry that prompt to share the cached prefix.
		const compactSpy = stubCompact();
		agent.setSystemPrompt(["per-turn override"]);
		await arm();
		await maintenance.compact();

		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).toHaveBeenCalledTimes(2);
		for (const call of compactSpy.mock.calls) expect(call[5]?.remoteSystemPrompt).toEqual(["per-turn override"]);
	});

	it("defers a threshold pass that jumped past the band, then commits the armed result for free", async () => {
		const compactSpy = stubCompact();
		// One large turn skipped the pre-threshold band: deferral starts the speculation itself.
		expect(defer(THRESHOLD + 1_000)).toBe(true);
		expect(maintenance.speculationState).toBe("running");
		expect(defer(THRESHOLD + 1_500)).toBe(true);
		await waitForState("armed");

		// Armed: deferral ends so the real pass splices the result in immediately.
		expect(defer(THRESHOLD + 2_000)).toBe(false);
		await runThreshold(THRESHOLD + 2_000);
		expect(lastCompaction()?.summary).toBe("summary 1");
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(events).toEqual(expect.arrayContaining(["auto_compaction_start", "auto_compaction_end"]));
	});

	it("stops deferring at the grace cap so the blocking pass reclaims context", () => {
		const compactSpy = vi.spyOn(compactionModule, "compact");
		// Lead floor (8192) bounds the band for a 50K threshold.
		expect(defer(THRESHOLD + 8_192)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("falls back without re-sending a native speculation that failed for good", async () => {
		useModel("anthropic", "claude-sonnet-4-6", ["remote", "snapcompact"]);
		// Ran out of output tokens: the same request fails the same way at every later boundary.
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(LENGTH_FAILURE());
		const snapSpy = stubSnapcompact();

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(1);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("idle");
		expect(defer(THRESHOLD + 1_000)).toBe(false);

		await runThreshold(THRESHOLD + 1_000);
		expect(lastCompaction()?.method).toBe("snapcompact");
		expect(snapSpy).toHaveBeenCalledTimes(1);
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// The committed compaction starts a new cycle with a fresh native attempt.
		appendSummarizableConversation();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it("speculates the next configured method after a native speculation failed for good", async () => {
		useModel("anthropic", "claude-sonnet-4-6", ["remote", "soft"]);
		const compactSpy = stubCompact();
		compactSpy.mockRejectedValueOnce(LENGTH_FAILURE());

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// The failed native method is skipped; soft still runs in the background.
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		expect(defer(THRESHOLD + 1_000)).toBe(true);
		await waitForState("armed");

		await runThreshold(THRESHOLD + 1_000);
		expect(lastCompaction()).toMatchObject({ method: "soft", summary: "summary 1" });
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it.each([
		[
			"keeps speculating natively after a failure a retry can clear",
			() =>
				new compactionModule.NativeCompactionError(
					new AIError.ProviderHttpError("Anthropic compaction failed: Overloaded", 529),
				),
			async () => {},
		],
		[
			"gives a new session a fresh native speculation",
			LENGTH_FAILURE,
			async () => {
				await sessionManager.newSession();
				appendSummarizableConversation();
			},
		],
	])("%s", async (_label, failure, between) => {
		useModel("anthropic", "claude-sonnet-4-6", ["remote", "snapcompact"]);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(failure());
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		await between();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	const REMOTE_ENDPOINT = "https://compaction.example.test/openai/v1/chat/completions";

	/** Remote endpoint answers `status`; returns the endpoint request count and the handoff spy. */
	function useRejectingRemoteEndpoint(status: number) {
		const generateHandoffDocument = vi.fn(async () => "## Goal\nContinue from the handoff.\n");
		maintenance = createMaintenance({ methodOrder: ["remote", "handoff"], generateHandoffDocument });
		cfgCompactionRemoteEndpoint.override(maintenanceSettings, REMOTE_ENDPOINT);
		// End on a turn start: a split turn summarizes its prefix through the side stream, which this host rejects.
		sessionManager.appendMessage(userMessage("Continue the task."));
		// Speculation passes no fetch override, so requestRemoteCompaction uses the global fetch.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(input => {
				if (String(input) !== REMOTE_ENDPOINT) throw new Error(`Unexpected request to ${String(input)}`);
				return Response.json({ error: { message: "rejected" } }, { status });
			}),
		);
		return { endpointCalls: () => fetchSpy.mock.calls.length, generateHandoffDocument };
	}

	it.each([404, 400, 403])(
		"drops the remote method for the cycle after the endpoint rejects it with %d",
		async status => {
			const { endpointCalls, generateHandoffDocument } = useRejectingRemoteEndpoint(status);
			expect(defer(THRESHOLD + 1_000)).toBe(true);
			await maintenance.speculationCompletion();
			const rejected = endpointCalls();
			expect(rejected).toBeGreaterThan(0);
			expect(maintenance.speculationState).toBe("idle");

			// The next deferral speculates the next configured method instead of re-sending the request.
			expect(defer(THRESHOLD + 2_000)).toBe(true);
			await maintenance.speculationCompletion();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(maintenance.speculationState).toBe("armed");

			await runThreshold(THRESHOLD + 2_000);
			expect(lastCompaction()?.summary).toContain("Continue from the handoff.");
			expect(endpointCalls()).toBe(rejected);
		},
	);

	it("keeps the remote method after a retriable endpoint rejection", async () => {
		const { endpointCalls, generateHandoffDocument } = useRejectingRemoteEndpoint(429);
		expect(defer(THRESHOLD + 1_000)).toBe(true);
		await maintenance.speculationCompletion();
		expect(endpointCalls()).toBe(1);

		// A rate limit clears with time, so the next deferral sends the remote request again.
		expect(defer(THRESHOLD + 2_000)).toBe(true);
		await maintenance.speculationCompletion();
		expect(endpointCalls()).toBe(2);
		expect(generateHandoffDocument).not.toHaveBeenCalled();
	});

	describe("handoff speculation", () => {
		let generateHandoffDocument: Mock<() => Promise<string>>;

		beforeEach(() => {
			let call = 0;
			generateHandoffDocument = vi.fn(async () => `handoff plan ${++call}`);
			maintenance = createMaintenance({ methodOrder: ["handoff"], generateHandoffDocument });
		});

		it("discards an armed handoff summary when post-snapshot branch growth prevents recovery headroom", async () => {
			await arm();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			sessionManager.appendMessage(assistantMessage("large-tail-token ".repeat(45_000), model));

			await runThreshold(THRESHOLD + 40_000);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toContain("handoff plan 2");
		});

		it("reuses an armed handoff across a lead band wider than the kept tail budget", async () => {
			const contextWindow = 392_000;
			model = { ...model, contextWindow };
			maintenance = createMaintenance({ methodOrder: ["handoff"], generateHandoffDocument });
			cfgCompactionKeepRecentTokens.override(maintenanceSettings, 20_000);

			maintenance.maybeStartSpeculativeCompaction(172_388, contextWindow);
			await waitForState("armed");
			const addedUser = userMessage(`post-snapshot request ${"growth ".repeat(21_000)}`);
			sessionManager.appendMessage(addedUser);
			sessionManager.appendMessage(assistantMessage("post-snapshot reply", model));
			agent.replaceMessages(sessionManager.buildSessionContext().messages);
			maintenance.maybeStartSpeculativeCompaction(193_613, contextWindow);
			await maintenance.speculationCompletion();

			await runThreshold(196_000);
			// Claimed without paying for another LLM generation.
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toContain("handoff plan 1");
			expect(agent.state.messages).toContainEqual(addedUser);
			expect(lastCompaction()?.tokensAfter).toBe(
				agent.tokenizer.countMessages(convertToLlm(agent.state.messages), { excludeEncryptedReasoning: true }),
			);
		});

		it("re-summarizes a rewritten branch inside the lead band before reaching threshold", async () => {
			await arm();
			rewindLastReply();
			sessionManager.appendMessage(assistantMessage("rewritten reply", model));
			agent.replaceMessages(sessionManager.buildSessionContext().messages);
			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await maintenance.speculationCompletion();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);

			await runThreshold();
			expect(lastCompaction()?.summary).toContain("handoff plan 2");
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);
		});
	});
});

describe("resolveSpeculationMethod", () => {
	it("speculates past snapcompact when the model's wire strips image input", () => {
		const settings = cfgCompaction.get(Settings.isolated({ "compaction.methodOrder": ["snapcompact", "soft"] }));
		// Same declared input; only the second drops images on the wire.
		expect(resolveSpeculationMethod(buildModel("anthropic", "claude-sonnet-4-5"), settings)).toBeUndefined();
		expect(resolveSpeculationMethod(buildModel("fireworks", "deepseek-v4-flash"), settings)).toBe("soft");
	});
});
