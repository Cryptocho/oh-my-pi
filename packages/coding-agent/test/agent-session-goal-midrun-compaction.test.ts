import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { GoalModeState } from "@oh-my-pi/pi-coding-agent/goals/state";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const SUMMARY = "MID-RUN-COMPACTED";
const model = getBundledModel("openai-codex", "gpt-6.1-sol");
if (!model) throw new Error("Expected gpt-6.1-sol model to exist");

function activeGoalState(): GoalModeState {
	const now = Date.now();
	return {
		enabled: true,
		mode: "active",
		goal: {
			id: "goal-midrun-compaction",
			objective: "Ship the release",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: now,
			updatedAt: now,
		},
	};
}

function mockCompaction() {
	return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: SUMMARY,
		shortSummary: undefined,
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		details: {},
	}));
}

describe("AgentSession mid-run threshold compaction", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-agent-goal-midrun-compaction-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai-codex", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
	});

	/** Turn 0 calls the tool with 50k input tokens (over the 1000-token threshold); later turns answer "All done." */
	function createHarness(
		settingsOverride: Record<string, unknown> = {},
		options: {
			configureAgent?: (agent: Agent) => void;
			toolResultDetails?: unknown;
			tool?: AgentTool;
			/** Derive the session's settings from the resolved parent settings (subagent chains). */
			wrapSettings?: (parent: Settings) => Settings;
		} = {},
	) {
		const observedContexts: string[][] = [];
		const secondProviderCall = Promise.withResolvers<void>();
		const parentSettings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.autoContinue": true,
			"compaction.midTurnEnabled": true,
			"compaction.thresholdTokens": 1000,
			"compaction.thresholdPercent": -1,
			"contextPromotion.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			...settingsOverride,
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const tool: AgentTool = options.tool ?? {
			name: "bash",
			label: "Bash",
			description: "Mock bash tool",
			parameters: type({}),
			execute: async () => ({
				content: [{ type: "text" as const, text: "tool output" }],
				...(options.toolResultDetails === undefined ? {} : { details: options.toolResultDetails }),
			}),
		};

		const mock = createMockModel({
			provider: "openai-codex",
			id: "gpt-6.1-sol",
			handler: context => {
				observedContexts.push(context.messages.map(message => JSON.stringify(message)));
				if (observedContexts.length === 2) secondProviderCall.resolve();
				return observedContexts.length === 1
					? {
							content: [{ type: "toolCall", id: "tc-0", name: tool.name, arguments: { cmd: "pwd" } }],
							usage: { input: 50_000, output: 100 },
						}
					: { content: ["All done."], usage: { input: 200, output: 100 } };
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [tool] },
			convertToLlm,
			streamFn: mock.stream,
		});
		options.configureAgent?.(agent);

		const session = new AgentSession({
			agent,
			sessionManager,
			settings: options.wrapSettings?.(parentSettings) ?? parentSettings,
			modelRegistry,
			toolRegistry: new Map([[tool.name, tool]]),
		});
		sessions.push(session);
		const nextContext = () => observedContexts[1].join("\n");
		return { session, nextContext };
	}

	// A subagent assignment is a single turn, so mid-run maintenance is its only proactive compaction;
	// inheriting the parent's interactive `midTurnEnabled: false` left long worker runs uncompacted (#13211).
	it.each([
		["compacts outside goal mode", {}, undefined, false, true],
		["compacts during an active goal run", {}, undefined, true, true],
		["skips outside goal mode when disabled", { "compaction.midTurnEnabled": false }, undefined, false, false],
		["skips during active goal mode when disabled", { "compaction.midTurnEnabled": false }, undefined, true, false],
		[
			"compacts in a subagent even when the parent disabled mid-turn compaction",
			{ "compaction.midTurnEnabled": false },
			(parent: Settings) => createSubagentSettings(parent),
			false,
			true,
		],
		[
			"lets a per-spawn override disable it for one subagent",
			{},
			(parent: Settings) => createSubagentSettings(parent, { "compaction.midTurnEnabled": false }),
			false,
			false,
		],
	] as const)("%s", async (_label, settings, wrapSettings, goal, compacts) => {
		const { session, nextContext } = createHarness(settings, { wrapSettings });
		if (goal) session.setGoalModeState(activeGoalState());
		const compactSpy = mockCompaction();

		await session.prompt("work on the release");

		expect(compactSpy).toHaveBeenCalledTimes(compacts ? 1 : 0);
		if (compacts) expect(nextContext()).toContain(SUMMARY);
	});
});
