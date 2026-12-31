import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Message, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	ADVISOR_WORKING_NOTE_ENTRY_TYPE,
	getAdvisorWorkingNote,
} from "@oh-my-pi/pi-coding-agent/session/advisor-working-note";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AdvisorWorkingNoteTool } from "@oh-my-pi/pi-coding-agent/tools/advisor-working-note";

function buildModel(): Model {
	const base = createMockModel({
		provider: "anthropic",
		id: "advisor-precompact-test",
		contextWindow: 100_000,
		maxTokens: 64_000,
	});
	return {
		...base,
		api: "anthropic-messages",
		input: ["text", "image"],
		compat: { supportsServerCompaction: true },
		remoteCompaction: { api: "anthropic-messages", enabled: true },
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

describe("advisor pre-compaction refresh", () => {
	let manager: SessionManager;
	let model: Model;
	let maintenance: SessionMaintenance;
	let order: string[];
	let speculationArmed: { promise: Promise<void>; resolve: () => void };
	let advisorRefreshStarted: { promise: Promise<void>; resolve: () => void };
	let advisorRefreshGate: { promise: Promise<void>; resolve: () => void } | undefined;

	beforeEach(() => {
		manager = SessionManager.inMemory("/project");
		model = buildModel();
		order = [];
		speculationArmed = Promise.withResolvers<void>();
		advisorRefreshStarted = Promise.withResolvers<void>();
		advisorRefreshGate = undefined;
		let reviewedEvidenceLeaf: string | undefined;
		for (const text of ["first request ".repeat(2_000), "second request ".repeat(2_000)]) {
			const user = userMessage(text);
			const assistant = assistantMessage("response ".repeat(2_000), model);
			manager.appendMessage(user);
			manager.appendMessage(assistant);
		}
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.methodOrder": ["remote"],
			"compaction.autoContinue": false,
			"compaction.asyncEnabled": true,
			"compaction.midTurnEnabled": true,
			"compaction.longTaskSelfCheckInterval": 100,
			"compaction.keepRecentTokens": 1,
			"compaction.thresholdPercent": 50,
		});
		const fields: Record<string, unknown> = {
			agent,
			sessionManager: manager,
			settings,
			modelRegistry: {
				getAvailable: () => [model],
				fitContextWindow: (candidate: Model) => candidate,
				getApiKey: () => "test-key",
				resolver: () => async () => "test-key",
			},
			sideStreamFn: async () => {
				throw new Error("The compact seam should be used instead of the side stream");
			},
			obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
			obfuscateTextForProvider: (text: string | undefined) => text,
			convertToLlmForSideRequest: (messages: AgentMessage[]) => messages as unknown as Message[],
			generateHandoffDocument: async () => {
				order.push("handoff");
				return "handoff summary";
			},
			providerSessionState: new Map(),
			preferWebsockets: () => undefined,
			model: () => model,
			thinkingLevel: () => undefined,
			isDisposed: () => false,
			isStreaming: () => false,
			isSessionTransitioning: () => false,
			waitForIdle: async () => undefined,
			promptGeneration: () => 0,
			sessionId: () => manager.getSessionId(),
			messages: () => agent.state.messages,
			baseSystemPrompt: () => ["Test"],
			goalModeState: () => undefined,
			nonMessageTokenSource: () => ({}),
			hasExperimentalContextRolloverTools: () => false,
			takeExperimentalContextRolloverRequest: () => false,
			queueExperimentalContextNotesReminder: () => undefined,
			queueCompactionSelfCheck: () => false,
			prepareAdvisorCompaction: async (signal?: AbortSignal) => {
				const evidenceLeaf = manager
					.getBranch()
					.findLast(entry => entry.type !== "custom" || entry.customType !== ADVISOR_WORKING_NOTE_ENTRY_TYPE)?.id;
				if (evidenceLeaf === reviewedEvidenceLeaf) {
					order.push("advisor-dedup");
					return;
				}
				reviewedEvidenceLeaf = evidenceLeaf;
				order.push("advisor");
				if (advisorRefreshGate) {
					advisorRefreshStarted.resolve();
					await advisorRefreshGate.promise;
				}
				if (signal?.aborted) throw new Error("Advisor refresh aborted");
				await new AdvisorWorkingNoteTool(manager, "review").execute("refresh-note", {
					text: "The current review has completed this evidence.",
				});
			},
			emitSessionEvent: async (event: { type: string }) => {
				order.push(event.type);
			},
			emitNotice: () => undefined,
			scheduleAgentContinue: () => undefined,
			scheduleCompactionContinuation: () => false,
			persistTurnMessagesForMidRunCompaction: async () => false,
			findLastAssistantMessage: () => undefined,
			disconnectFromAgent: () => undefined,
			reconnectToAgent: () => undefined,
			evalStateContextMessage: () => undefined,
			buildDisplaySessionContext: () => manager.buildSessionContext(),
			replaceMessagesFromSessionContext: () => undefined,
			rebaseAfterCompaction: () => undefined,
			resetAdvisorRuntimes: () => undefined,
			syncTodoPhasesFromBranch: () => undefined,
			resetCodexProviderAfterCompaction: () => undefined,
			closeCodexProviderSessionsForHistoryRewrite: () => undefined,
			onServerCompactionProgress: () => undefined,
			onSpeculationChange: () => {
				if (maintenance?.speculationState === "armed") speculationArmed.resolve();
			},
		};
		const host = new Proxy(fields, {
			get: (target, key) => (typeof key !== "string" || key in target ? target[key as string] : () => undefined),
		}) as unknown as SessionMaintenanceHost;
		maintenance = new SessionMaintenance(host);

		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			order.push("summary");
			return {
				summary: "compact summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await manager.close();
	});

	it("refreshes advisor state before manual remote summarization", async () => {
		await maintenance.compact();
		expect(order.indexOf("advisor")).toBeGreaterThanOrEqual(0);
		expect(order.indexOf("advisor")).toBeLessThan(order.indexOf("summary"));
	});

	it("keeps a manual background snapshot valid when refresh saves the private note", async () => {
		await maintenance.compact(undefined, { mode: "handoff" });

		expect(order.indexOf("advisor")).toBeLessThan(order.indexOf("handoff"));
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")?.text).toBe(
			"The current review has completed this evidence.",
		);
	});

	it("refreshes advisor state before automatic remote summarization", async () => {
		await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: 75_000 });
		expect(order.indexOf("advisor")).toBeGreaterThanOrEqual(0);
		expect(order).toContain("summary");
		expect(order.indexOf("advisor")).toBeLessThan(order.indexOf("summary"));
	});

	it("aborts an automatic compaction while its pre-compaction advisor refresh is pending", async () => {
		advisorRefreshGate = Promise.withResolvers<void>();
		const compaction = maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: 75_000 });
		await advisorRefreshStarted.promise;
		maintenance.abortAutomaticCompaction();
		advisorRefreshGate.resolve();

		await compaction;
		expect(order).not.toContain("summary");
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")).toBeUndefined();
	});

	it("refreshes before speculative remote work and reuses that coverage when claiming the result", async () => {
		maintenance.maybeStartSpeculativeCompaction(42_000, 100_000);
		await speculationArmed.promise;

		expect(order.indexOf("advisor")).toBeLessThan(order.indexOf("summary"));
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")?.text).toBe(
			"The current review has completed this evidence.",
		);

		await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: 75_000 });

		expect(order.filter(entry => entry === "advisor")).toHaveLength(1);
		expect(order).toContain("advisor-dedup");
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
	});
});
