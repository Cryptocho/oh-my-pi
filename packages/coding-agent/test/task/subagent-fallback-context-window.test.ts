/**
 * The subagent usage gauge divides context tokens by the window of the model
 * the run is attributed to. A retry fallback moves attribution to a model with
 * a different window, and the executor's progress record has to move with it —
 * the Agent Hub renders `progress.contextWindow` (`agent-hub-projection.ts`
 * `progressMetrics`), so a stale value shows the wrong percentage for the rest
 * of the run.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { runSubprocess } from "../../src/task/executor";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { TASK_SUBAGENT_PROGRESS_CHANNEL, type SubagentProgressPayload } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import {
	assistantStop,
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	sessionEvents,
	yieldEnd,
} from "../helpers/Ucodingagen10";

function model(provider: string, id: string, contextWindow: number): Model {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: `https://${provider}.example.test`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 8192,
	});
}

const servedTurn = assistantStop("answered after the swap");

describe("subagent context window after a model swap", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("follows the serving model's window", async () => {
		const primary = model("sub-omp", "k3-256k", 256_000);
		const fallback = model("openai-codex", "gpt-6-sol", 500_000);
		const snapshots: AgentProgress[] = [];
		const boundaryFrames: SubagentProgressPayload[] = [];
		const eventBus = new EventBus();
		eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, payload => boundaryFrames.push(payload as SubagentProgressPayload));
		const { emit, subscribe } = sessionEvents();
		let activeModel = primary;
		const recovery = new TurnRecovery({
			model: () => activeModel,
			thinkingLevel: () => undefined,
			sessionManager: { getSessionId: () => "context-window-swap" },
			settings: Settings.isolated({}),
			modelRegistry: {},
			configWarnings: [],
		} as unknown as TurnRecoveryHost);
		const session = {
			...childSessionDefaults(["yield"]),
			model: primary,
			subscribe,
			get compactionBoundaries() {
				return activeModel === primary
					? { thresholdPercent: 85, speculationPercent: 78.75 }
					: { thresholdPercent: 75, speculationPercent: null };
			},
			get servingModel() {
				return recovery.servingModel;
			},
			prompt: async () => {
				activeModel = fallback;
				session.model = fallback;
				await recovery.onAssistantSettledSuccessfully(servedTurn);
				emit({
					type: "retry_fallback_succeeded",
					model: "openai-codex/gpt-6-sol",
					role: "subagent:context-window-swap",
				});
				emit(yieldEnd(undefined));
				return true;
			},
		};
		mockCreateAgentSession(session as unknown as AgentSession);

		const settings = Settings.isolated({});
		settings.setModelRole("default", "sub-omp/k3-256k");
		const result = await runSubprocess(
			executorOptions("context-window-swap", {
				modelOverride: ["sub-omp/k3-256k", "openai-codex/gpt-6-sol"],
				settings,
				modelRegistry: {
					refresh: async () => {},
					getAvailable: () => [primary, fallback],
					getApiKey: async () => "test-key",
				} as never,
				onProgress: progress => {
					snapshots.push({ ...progress });
				},
				eventBus,
			}),
		);

		expect(result.resolvedModelIdentity).toBe("openai-codex/gpt-6-sol");
		expect(result.contextWindow).toBe(500_000);
		// The hub polls streamed progress, not just the settled result.
		expect(
			snapshots.findLast(snapshot => snapshot.resolvedModelIdentity === "openai-codex/gpt-6-sol")?.contextWindow,
		).toBe(500_000);
		expect(
			boundaryFrames.findLast(frame => frame.progress.resolvedModelIdentity === "openai-codex/gpt-6-sol")
				?.compactionBoundaries,
		).toEqual({ thresholdPercent: 75, speculationPercent: null });
	});
});
