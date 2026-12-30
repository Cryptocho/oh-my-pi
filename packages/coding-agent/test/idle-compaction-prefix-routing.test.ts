import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { convertMessageToLlm } from "@oh-my-pi/pi-agent-core/compaction";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	DEFAULT_IDLE_COMPACTION_METHOD_ORDER,
	resolveIdleCompactionPlan,
} from "@oh-my-pi/pi-coding-agent/session/compaction";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { IdleMaintenance } from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SHAKE_DELTA_TYPE } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import {
	IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
	isIdleCompactionMarkerInfo,
} from "@oh-my-pi/pi-coding-agent/session/compaction/labels";
import { SpotlightJudgeRanker } from "@oh-my-pi/pi-coding-agent/spotlight/judge";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { appendTrimmableTurn, sonnet, useSessionHarness } from "./helpers/agent-session-8";

const IDLE_TIMEOUT_MS = 60_000;
function flushSettlingCheck(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

describe("prefix-aware idle compaction routing", () => {
	const harness = useSessionHarness();
	afterEach(() => {
		harness.modelRegistry.authStorage.keys.removeRuntime("openai");
		vi.useRealTimers();
	});

	it("partitions idleMethodOrder into idle-timer (warm-prefix) vs cold-resumption (prefix-free) plans", () => {
		const sonnetModel = sonnet();

		// Default: spotlight -> shake (both prefix-free -> no idle timer, runs on cold resumption).
		const defaultSettings = cfgCompaction.get(Settings.isolated({}));
		const defaultPlan = resolveIdleCompactionPlan(sonnetModel, defaultSettings);
		expect(defaultPlan.usable).toEqual(DEFAULT_IDLE_COMPACTION_METHOD_ORDER);
		expect(defaultPlan.armsIdleTimer).toBe(false);
		expect(defaultPlan.warmPrefixMethods).toEqual([]);
		expect(defaultPlan.coldResumeMethods).toEqual(["spotlight", "shake"]);

		// Warm-prefix primary + prefix-free fallback: arms idle timer for warm-prefix, keeps prefix-free for cold resume.
		const mixedSettings = cfgCompaction.get(
			Settings.isolated({ "compaction.idleMethodOrder": ["handoff", "spotlight", "smolscan"] }),
		);
		const mixedPlan = resolveIdleCompactionPlan(sonnetModel, mixedSettings);
		expect(mixedPlan.armsIdleTimer).toBe(true);
		expect(mixedPlan.warmPrefixMethods).toEqual(["handoff"]);
		expect(mixedPlan.coldResumeMethods).toEqual(["spotlight", "smolscan"]);
	});

	it("does NOT arm the idle timer for prefix-free default idleMethodOrder (spotlight -> shake), but DOES arm it for warm-prefix methods", async () => {
		const { session: prefixFreeSession } = harness.create({
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": IDLE_TIMEOUT_MS / 1000,
			},
		});
		vi.spyOn(prefixFreeSession, "getContextUsage").mockReturnValue({
			tokens: 250_000,
			contextWindow: 400_000,
			percent: 62,
		});
		const runIdleDefault = vi.spyOn(prefixFreeSession, "runIdleCompaction").mockResolvedValue();
		const m1 = new IdleMaintenance(prefixFreeSession, {});

		const { session: warmPrefixSession } = harness.create({
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["soft"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": IDLE_TIMEOUT_MS / 1000,
			},
		});
		vi.spyOn(warmPrefixSession, "getContextUsage").mockReturnValue({
			tokens: 250_000,
			contextWindow: 400_000,
			percent: 62,
		});
		const runIdleWarm = vi.spyOn(warmPrefixSession, "runIdleCompaction").mockResolvedValue();
		const m2 = new IdleMaintenance(warmPrefixSession, {});

		try {
			vi.useFakeTimers();
			prefixFreeSession.agent.emitExternalEvent({ type: "agent_end", messages: [] });
			warmPrefixSession.agent.emitExternalEvent({ type: "agent_end", messages: [] });
			await flushSettlingCheck();

			vi.advanceTimersByTime(IDLE_TIMEOUT_MS * 2);
			expect(runIdleDefault).not.toHaveBeenCalled();
			expect(runIdleWarm).toHaveBeenCalledTimes(1);
			expect(runIdleWarm).toHaveBeenCalledWith({ methods: ["soft"], trigger: "idle-timer" });
		} finally {
			m1.dispose();
			m2.dispose();
		}
	});

	it("defers a cross-provider switch until the next user submission and cancels a switch back before submission", async () => {
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager);
		const { session } = harness.create({
			sessionManager,
			settings: {
				"spotlight.experiment.enabled": true,
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["soft", "spotlight"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": 3600,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		harness.modelRegistry.authStorage.keys.setRuntime("openai", "test-key");
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const shake = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 100,
			usedSpotlight: true,
		});
		const original = session.model!;
		const other = getBundledModel("openai", "gpt-4o-mini")!;
		await session.setModel(other);
		await session.setModel(original);
		await session.prompt("still on the original model");
		expect(shake).not.toHaveBeenCalled();

		await session.setModel(other);
		await session.promptCustomMessage({ customType: "agent-notice", content: "system update", display: false });
		await session.prompt("delegated continuation", { attribution: "agent" });
		expect(shake).not.toHaveBeenCalled();
		await session.prompt("new model followup");
		expect(shake).toHaveBeenCalledTimes(1);
		expect(shake).toHaveBeenCalledWith(
			"elide",
			expect.objectContaining({ useSpotlight: true, query: "new model followup" }),
		);
		await session.setModel(other);
		await session.prompt("same model again");
		expect(shake).toHaveBeenCalledTimes(1);
	});

	it("exposes and cancels pending cold-resume and model-switch compaction before submission", async () => {
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager);
		const { session } = harness.create({
			sessionManager,
			settings: {
				"spotlight.experiment.enabled": true,
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "shake"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": 3600,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		harness.modelRegistry.authStorage.keys.setRuntime("openai", "test-key");
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const shake = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 100,
			usedSpotlight: true,
		});

		const original = session.model!;
		const other = getBundledModel("openai", "gpt-4o-mini")!;
		expect(session.getPendingColdCompaction()).toBeUndefined();
		expect(session.cancelPendingColdCompaction()).toBe(false);

		// Switching to another model exposes spotlight with the configured target.
		await session.setModel(other);
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "spotlight",
			methods: ["spotlight", "shake"],
			reason: "model-switch",
			targetTokens: 200,
		});

		// Switching back to the original model clears the pending preview.
		await session.setModel(original);
		expect(session.getPendingColdCompaction()).toBeUndefined();

		// Cancelling clears the pending preview and prevents the next user turn from compacting.
		expect(session.cancelPendingColdCompaction()).toBe(true);
		expect(session.getPendingColdCompaction()).toBeUndefined();
		expect(session.cancelPendingColdCompaction()).toBe(false);
		await session.prompt("send without shaking");
		expect(shake).not.toHaveBeenCalled();

		// A fresh switch afterwards arms a new preview again.
		await session.setModel(other);
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "spotlight",
			methods: ["spotlight", "shake"],
			reason: "model-switch",
			targetTokens: 200,
		});
	});

	describe("a submission queued after a model switch", () => {
		const other = getBundledModel("openai", "gpt-4o-mini")!;
		const switchShake = expect.objectContaining({
			idleMarker: expect.objectContaining({ method: "shake", trigger: "model-switch" }),
		});

		/** A session whose next submission after a switch owes the model-switch shake the composer previews. */
		function startSession(responses: MockResponse[]) {
			const sessionManager = SessionManager.inMemory(harness.cwd);
			appendTrimmableTurn(sessionManager);
			const created = harness.create({
				sessionManager,
				mock: { responses },
				settings: {
					"compaction.idleEnabled": true,
					"compaction.idleMethodOrder": ["shake"],
					"compaction.idleThresholdTokens": 1,
					"compaction.idleTimeoutSeconds": 3600,
					"compaction.spotlightTargetTokens": 200,
				},
			});
			created.session.agent.replaceMessages(created.session.buildDisplaySessionContext().messages);
			harness.modelRegistry.authStorage.keys.setRuntime("openai", "test-key");
			const shake = vi.spyOn(created.session, "shake").mockResolvedValue({
				mode: "elide",
				toolResultsDropped: 1,
				blocksDropped: 0,
				tokensFreed: 100,
			});
			return { ...created, shake };
		}

		const sentText = (messages: readonly AgentMessage[]) => JSON.stringify(messages);

		it("runs the model-switch pass before the queue drains it", async () => {
			const { session, mock, shake } = startSession([{ content: ["answered"] }]);
			const ended = Promise.withResolvers<void>();
			session.subscribe(event => {
				if (event.type === "agent_end") ended.resolve();
			});
			await session.setModel(other);
			expect(session.getPendingColdCompaction()?.method).toBe("shake");

			await session.steer("queued after the switch");
			await withTimeout(ended.promise, 2_000, "the queued submission never ran");
			await session.waitForIdle();

			expect(shake).toHaveBeenCalledTimes(1);
			expect(shake).toHaveBeenCalledWith("elide", switchShake);
			expect(mock.calls).toHaveLength(1);
			expect(sentText(mock.calls[0]!.context.messages)).toContain("queued after the switch");
			expect(session.getPendingColdCompaction()).toBeUndefined();
		});

		it("runs the model-switch pass before a running turn delivers a steer", async () => {
			const { session, mock, shake } = startSession([
				{ content: [{ type: "toolCall", id: "pause", name: "pause", arguments: {} }] },
				{ content: ["answered"] },
			]);
			const started = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const schema = type({});
			const tool: AgentTool<typeof schema> = {
				name: "pause",
				label: "Pause",
				description: "Wait for release",
				parameters: schema,
				async execute() {
					started.resolve();
					await released.promise;
					return { content: [{ type: "text", text: "released" }], details: {} };
				},
			};
			session.agent.setTools([tool]);

			const run = session.prompt("start");
			await withTimeout(started.promise, 2_000, "tool did not start");
			await session.setModel(other);
			await session.steer("steered after the switch");
			expect(shake).not.toHaveBeenCalled();
			released.resolve();
			await run;
			await session.waitForIdle();

			expect(shake).toHaveBeenCalledTimes(1);
			expect(shake).toHaveBeenCalledWith("elide", switchShake);
			expect(mock.calls).toHaveLength(2);
			expect(sentText(mock.calls[1]!.context.messages)).toContain("steered after the switch");
		});
	});

	it("surfaces and cancels pending cold-resume compaction on a resumed old session without any model switch", async () => {
		const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60_000;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager, tenDaysAgo);
		const { session } = harness.create({
			sessionManager,
			settings: {
				"spotlight.experiment.enabled": true,
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "shake"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": 300,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const shake = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 100,
			usedSpotlight: true,
		});

		// Immediately pending on the resumed old session before switching models.
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "spotlight",
			methods: ["spotlight", "shake"],
			reason: "idle-timeout",
			targetTokens: 200,
		});

		// Cancelling suppresses the cold-resume pass on the next user turn.
		expect(session.cancelPendingColdCompaction()).toBe(true);
		expect(session.getPendingColdCompaction()).toBeUndefined();
		await session.prompt("continue without compacting");
		expect(shake).not.toHaveBeenCalled();
	});

	it("runs prefix-free idle compaction on cold resumption (passing followup query) and skips when cache is warm", async () => {
		const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager, twoHoursAgo);

		const { session } = harness.create({
			sessionManager,
			settings: {
				"spotlight.experiment.enabled": true,
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "shake"],
				"compaction.idleThresholdTokens": 500,
				"compaction.spotlightTargetTokens": 200,
				"compaction.idleTimeoutSeconds": 300,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		session.modelRegistry.authStorage.keys.setRuntime(session.model!.provider, "test-key");
		session.agent.getApiKey = () => "test-key";
		// Prevent actual LLM network calls after pre-prompt compaction runs.
		session.agent.streamFn = () => {
			throw new Error("stop-before-network");
		};

		const shakeSpy = vi.spyOn(session, "shake");
		vi.spyOn(SpotlightJudgeRanker.prototype, "rank").mockImplementation(async req => ({
			scores: { followup: req.items.map(() => 0.1), state: req.items.map(() => 0.1) },
			requests: 1,
			failedRequests: 0,
			inputTokens: 100,
			outputTokens: 0,
			costUsd: 0,
			ms: 1,
		}));
		const rendered: AgentMessage[] = [];
		session.subscribe(event => {
			if (
				event.type === "message_start" &&
				event.message.role === "custom" &&
				event.message.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE
			) {
				rendered.push(event.message);
			}
		});

		const runUntilNetwork = async (text: string) => {
			try {
				await session.prompt(text);
			} catch (err) {
				if (!(err instanceof Error) || !err.message.includes("stop-before-network")) throw err;
			}
		};

		// 1) Warm cache: cold-resumption compaction MUST NOT fire.
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue({
			state: "warm",
			inferred: false,
			tier: "long",
			touchedAt: Date.now() - 10_000,
			ttlMs: 3_600_000,
			cachedTokens: 250_000,
			nextTokens: 250_000,
		});
		await runUntilNetwork("warm followup");
		expect(shakeSpy).not.toHaveBeenCalled();

		// 2) Cold (expired) cache: runs Spotlight with the user's followup query and emits a display-only marker.
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue({
			state: "cold",
			reason: { kind: "expired", at: Date.now() - 60_000 },
			inferred: false,
			tier: "long",
			touchedAt: twoHoursAgo,
			ttlMs: 3_600_000,
			cachedTokens: 250_000,
			nextTokens: 250_000,
		});
		await runUntilNetwork("cold followup after 2h");
		expect(shakeSpy).toHaveBeenCalledTimes(1);
		expect(shakeSpy).toHaveBeenCalledWith(
			"elide",
			expect.objectContaining({
				useSpotlight: true,
				requireSpotlight: true,
				query: "cold followup after 2h",
			}),
		);

		const deltas = sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE);
		expect(deltas).toHaveLength(1);
		const markers = session
			.buildTranscriptSessionContext()
			.messages.filter(m => m.role === "custom" && m.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE);
		expect(markers).toHaveLength(1);
		const marker = markers[0]!;
		if (marker.role !== "custom" || !isIdleCompactionMarkerInfo(marker.details)) {
			throw new Error("expected shake marker");
		}
		expect(marker).toMatchObject({
			display: true,
			excludeFromContext: true,
			details: { method: "spotlight", trigger: "cold-resume" },
		});
		expect(marker.details.tokensFreed).toBeGreaterThan(0);
		expect(rendered).toEqual([marker]);
		expect(convertMessageToLlm(marker)).toBeUndefined();
		expect(
			session.messages.some(m => m.role === "custom" && m.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE),
		).toBe(false);
	});

	it.each([
		{ contextTokens: 60_000, shakes: 0 },
		{ contextTokens: 6_000, shakes: 1 },
	])("only previews and runs a cold shake when it can save 20% of context: %o", async ({ contextTokens, shakes }) => {
		const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager, twoHoursAgo);
		const { session } = harness.create({
			sessionManager,
			settings: {
				"spotlight.experiment.enabled": true,
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "shake"],
				"compaction.idleThresholdTokens": 500,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		vi.spyOn(session, "offersSpotlightCompaction").mockReturnValue(true);
		vi.spyOn(session, "getContextUsage").mockReturnValue({
			tokens: contextTokens,
			contextWindow: 200_000,
			percent: contextTokens / 2_000,
		});
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue({
			state: "cold",
			reason: { kind: "expired", at: Date.now() - 60_000 },
			inferred: false,
			tier: "long",
			touchedAt: twoHoursAgo,
			ttlMs: 3_600_000,
			cachedTokens: contextTokens,
			nextTokens: contextTokens,
		});
		session.agent.streamFn = () => {
			throw new Error("stop-before-network");
		};
		const shake = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 1_500,
			usedSpotlight: true,
		});
		const ended: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") ended.push(event.action);
		});

		expect(session.getPendingColdCompaction()?.method).toBe(shakes ? "spotlight" : undefined);
		try {
			await session.prompt("cold followup");
		} catch (error) {
			if (!(error instanceof Error) || !error.message.includes("stop-before-network")) throw error;
		}
		expect(shake).toHaveBeenCalledTimes(shakes);
		expect(ended).toEqual(shakes ? ["spotlight"] : []);
	});

	it("skips Spotlight when explicitly disabled and advances cleanly to the next method", async () => {
		const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager, twoHoursAgo);

		const { session } = harness.create({
			sessionManager,
			settings: {
				"spotlight.experiment.enabled": false,
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "shake"],
				"compaction.idleThresholdTokens": 500,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		session.modelRegistry.authStorage.keys.setRuntime(session.model!.provider, "test-key");
		session.agent.getApiKey = () => "test-key";
		session.agent.streamFn = () => {
			throw new Error("stop-before-network");
		};

		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue({
			state: "cold",
			reason: { kind: "expired", at: Date.now() - 60_000 },
			inferred: false,
			tier: "long",
			touchedAt: twoHoursAgo,
			ttlMs: 3_600_000,
			cachedTokens: 250_000,
			nextTokens: 250_000,
		});
		const shakeSpy = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 400,
		});

		try {
			await session.prompt("cold followup with Spotlight disabled");
		} catch (err) {
			if (!(err instanceof Error) || !err.message.includes("stop-before-network")) throw err;
		}
		// Never called with useSpotlight: true; went straight to shake.
		expect(shakeSpy).toHaveBeenCalledTimes(1);
		expect(shakeSpy).toHaveBeenCalledWith("elide", expect.objectContaining({ useSpotlight: false }));
	});

	it("arms the idle timer for the next warm-prefix method when spotlight is 1st pref but unavailable", async () => {
		const { session } = harness.create({
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "soft"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": IDLE_TIMEOUT_MS / 1000,
			},
		});
		vi.spyOn(session, "getContextUsage").mockReturnValue({
			tokens: 250_000,
			contextWindow: 400_000,
			percent: 62,
		});
		vi.spyOn(session, "isSpotlightCompactionAvailable").mockReturnValue(false);
		const runIdle = vi.spyOn(session, "runIdleCompaction").mockResolvedValue();
		const maintenance = new IdleMaintenance(session, {});
		try {
			vi.useFakeTimers();
			session.agent.emitExternalEvent({ type: "agent_end", messages: [] });
			await flushSettlingCheck();
			vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
			expect(runIdle).toHaveBeenCalledTimes(1);
			expect(runIdle).toHaveBeenCalledWith({ methods: ["soft"], trigger: "idle-timer" });
		} finally {
			maintenance.dispose();
		}
	});
});
