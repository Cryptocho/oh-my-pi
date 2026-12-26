import { afterEach, describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type {
	CompactionPreparation,
	CompactionResult,
	RemoteCompactionProgress,
} from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { assistantMessage, userMessage } from "./helpers/agent-session-8";
import { completeSimpleSideStream } from "./helpers/complete-simple-side-stream";
import { createTestRegistry, createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

function openAiServerModel(): Model {
	const base = getBundledModel("openai", "gpt-5.4");
	if (!base) throw new Error("Expected bundled openai/gpt-5.4");
	if (base.api !== "openai-responses") throw new Error(`Expected OpenAI Responses model, got ${base.api}`);
	return {
		...base,
		preferWebsockets: false,
		remoteCompaction: { enabled: true, v2StreamingEnabled: true },
	};
}

function seedHistory(manager: SessionManager): void {
	for (let index = 0; index < 4; index++) {
		manager.appendMessage(userMessage(`FIRST_CONTEXT_${index} ${"source detail ".repeat(200)}`));
		manager.appendMessage(
			assistantMessage(`First response ${index}`, {
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
			}),
		);
	}
}

function resultFor(preparation: CompactionPreparation, summary: string): CompactionResult {
	return {
		summary,
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
	};
}

describe("session server-compaction UX", () => {
	it("re-prepares a second manual compaction against the full branch after F6", async () => {
		const model = openAiServerModel();
		const manager = SessionManager.inMemory();
		seedHistory(manager);
		const registry = createTestRegistry("openai");
		const { session } = createTestSession({
			model,
			registry,
			sessionManager: manager,
			config: { sideStreamFn: completeSimpleSideStream },
			settings: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
			},
		});

		let calls = 0;
		let fallbackPreparation: CompactionPreparation | undefined;
		const compact = vi
			.spyOn(compactionModule, "compact")
			.mockImplementation(async (preparation, _model, _key, _instructions, _signal, options) => {
				calls++;
				if (calls === 1) {
					return {
						...resultFor(preparation, "remote placeholder"),
						preserveData: {
							openaiRemoteCompaction: {
								provider: "openai",
								replacementHistory: [{ type: "compaction", encrypted_content: "opaque-state" }],
								compactionItem: { type: "compaction", encrypted_content: "opaque-state" },
							},
						},
					};
				}

				expect(JSON.stringify(preparation.messagesToSummarize)).not.toContain("FIRST_CONTEXT_0");
				expect(session.abortServerCompaction()).toBe(true);
				expect(options?.serverCompactionSignal?.aborted).toBe(true);
				fallbackPreparation = options?.prepareLocalFallback?.();
				expect(fallbackPreparation).toBeDefined();
				expect(fallbackPreparation?.settings.remoteEnabled).toBe(false);
				expect(JSON.stringify(fallbackPreparation?.messagesToSummarize)).toContain("FIRST_CONTEXT_0");
				options?.onRemoteCompactionProgress?.({
					phase: "fallback",
					method: "local summary",
					reason: "Server compaction stopped",
				});
				return resultFor(fallbackPreparation!, "local fallback summary");
			});

		await session.compact();
		manager.appendMessage(userMessage("SECOND_TURN_CONTEXT"));
		manager.appendMessage(
			assistantMessage("Second turn reply", {
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
			}),
		);
		await session.compact();

		expect(compact).toHaveBeenCalledTimes(2);
		expect(fallbackPreparation).toBeDefined();
		expect(JSON.stringify(fallbackPreparation)).toContain("SECOND_TURN_CONTEXT");
	});

	it("obfuscates preserved archive text in the rebuilt local preparation", async () => {
		const model = openAiServerModel();
		const manager = SessionManager.inMemory();
		seedHistory(manager);
		const lastMessageId = manager.getBranch().at(-1)?.id;
		if (!lastMessageId) throw new Error("Expected seeded history");
		const secret = "synthetic-private-archive-text";
		manager.appendCompaction("previous summary", "remote", lastMessageId, 123, {
			method: "remote",
			preserveData: {
				[snapcompact.PRESERVE_KEY]: {
					frames: [],
					totalChars: secret.length,
					truncatedChars: 0,
					text: `archived ${secret}`,
				},
			},
		});
		manager.appendMessage(userMessage("AFTER_PRIOR_COMPACTION"));
		manager.appendMessage(
			assistantMessage("After-compaction reply", {
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
			}),
		);
		const registry = createTestRegistry("openai");
		const { session } = createTestSession({
			model,
			registry,
			sessionManager: manager,
			settings: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
				"secrets.enabled": "on",
			},
		});
		const { placeholder } = await session.registerNamedSecret("archive-fallback-test", secret);
		const compact = vi
			.spyOn(compactionModule, "compact")
			.mockImplementation(async (preparation, _model, _key, _instructions, _signal, options) => {
				expect(session.abortServerCompaction()).toBe(true);
				const fallback = options?.prepareLocalFallback?.();
				expect(fallback).toBeDefined();
				expect(fallback?.settings.remoteEnabled).toBe(false);
				expect(snapcompact.getPreservedArchive(fallback?.previousPreserveData)?.text).toBe(
					`archived ${placeholder}`,
				);
				expect(JSON.stringify(fallback?.previousPreserveData)).not.toContain(secret);
				options?.onRemoteCompactionProgress?.({
					phase: "fallback",
					method: "local summary",
					reason: "Server compaction stopped",
				});
				return resultFor(fallback ?? preparation, "local fallback summary");
			});

		await session.compact();
		expect(compact).toHaveBeenCalledTimes(1);
	});

	it("runs blocking idle auto-compaction through the same abort-and-local-fallback path", async () => {
		const model = openAiServerModel();
		const manager = SessionManager.inMemory();
		seedHistory(manager);
		const registry = createTestRegistry("openai");
		const { session } = createTestSession({
			model,
			registry,
			sessionManager: manager,
			config: { sideStreamFn: completeSimpleSideStream },
			settings: {
				"compaction.enabled": true,
				"compaction.idleEnabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
			},
		});
		const completeSimple = vi.spyOn(ai, "completeSimple").mockResolvedValue(
			assistantMessage("Local summary completed", {
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
			}),
		);
		const blockedFetch = Object.assign(
			(_input: string | Request | URL, init?: RequestInit) => {
				const signal = init?.signal ?? undefined;
				if (signal?.aborted) return Promise.reject(signal.reason);
				return new Promise<Response>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			},
			{ preconnect: () => {} },
		) as typeof globalThis.fetch;
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(blockedFetch);
		const progress: RemoteCompactionProgress[] = [];
		const autoEvents: string[] = [];
		session.subscribeServerCompactionProgress(update => {
			progress.push(update);
			if (update.phase === "attempt" && update.status === "Waiting for response") {
				expect(session.abortServerCompaction()).toBe(true);
			}
		});
		session.subscribe(event => {
			if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end") {
				autoEvents.push(event.type);
			}
		});

		await session.runIdleCompaction({ methods: ["remote"] });

		expect(autoEvents).toContain("auto_compaction_start");
		expect(autoEvents).toContain("auto_compaction_end");
		expect(progress).toContainEqual(
			expect.objectContaining({
				phase: "fallback",
				method: "local summary",
				reason: "Server compaction stopped",
			}),
		);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(completeSimple).toHaveBeenCalled();
	});
});
