import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildCallContext } from "@oh-my-pi/pi-coding-agent/spotlight/context";
import { countTokens } from "@oh-my-pi/pi-coding-agent/spotlight/shape/shape";
import type {
	SpotlightJudgeUsage,
	SpotlightRankReply,
	SpotlightRankRequest,
	SpotlightRankerHandle,
} from "@oh-my-pi/pi-coding-agent/spotlight/judge";
import { readArtifactText } from "@oh-my-pi/pi-coding-agent/spotlight/sink";
import { SpotlightExperiment } from "@oh-my-pi/pi-coding-agent/spotlight/session";
import type { SpotlightExperimentOptions } from "@oh-my-pi/pi-coding-agent/spotlight/session";
import { SPOTLIGHT_ENTRY } from "@oh-my-pi/pi-coding-agent/spotlight/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import type { SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const QUERY = "retry-after handling";
const INTENT = "Find the exact recovery rule for a 503";
const NEEDLE = "NEEDLE: retry a 503 after 30 seconds";
const LONG_SNIPPET = `${"common search context ".repeat(13)}\n${NEEDLE}\n${"background notes ".repeat(6)}`;

function fakeJudge(
	requests: SpotlightRankRequest[],
	score: (item: string) => number,
	abort?: () => void,
): SpotlightRankerHandle {
	const usage: SpotlightJudgeUsage = {
		calls: 0,
		failures: 0,
		attempts: 0,
		failedAttempts: 0,
		ms: 0,
		tokens: 0,
		outputTokens: 0,
		costUsd: 0,
	};
	return {
		model: "test/configured-judge",
		usage,
		async rank(request, signal): Promise<SpotlightRankReply> {
			requests.push(request);
			usage.calls++;
			usage.attempts++;
			usage.ms += 1;
			abort?.();
			if (signal?.aborted) throw signal.reason;
			usage.tokens += 17;
			return {
				scores: Object.fromEntries(Object.keys(request.questions).map(key => [key, request.items.map(score)])),
				ms: 1,
				requests: 1,
				failedRequests: 0,
				inputTokens: 17,
				outputTokens: 2,
				costUsd: 0.00001,
			};
		},
	};
}

describe("web_search Spotlight passages", () => {
	let temp: TempDir;
	let settings: Settings;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let manager: SessionManager;
	let sources: SearchResponse["sources"];
	let searches: SearchParams[];

	const session = (ranker: SpotlightRankerHandle, options: SpotlightExperimentOptions = {}) => {
		const spotlight = new SpotlightExperiment(() => ranker, manager, options);
		const current: ToolSession = {
			cwd: temp.path(),
			getSessionFile: () => null,
			settings,
			authStorage,
			modelRegistry,
			sessionManager: manager,
			spotlight,
			getCallContext: (id: string, source: string) => buildCallContext([], id, source, INTENT),
		} as unknown as ToolSession;
		return current;
	};

	const call = (
		current: ToolSession,
		signal?: AbortSignal,
		toolSecrets?: AgentToolContext["toolSecrets"],
		query = QUERY,
	) => {
		const context = {
			toolCall: { toolCalls: [{ id: "search-1", name: "web_search" }] },
			spotlightShape: async () => undefined,
			...(toolSecrets ? { toolSecrets } : {}),
		} as unknown as AgentToolContext;
		return new WebSearchTool(current).execute("search-1", { query }, signal, undefined, context);
	};

	beforeEach(() => {
		temp = TempDir.createSync("web-search-spotlight-");
		settings = Settings.isolated({ modelRoles: { web: "web/brave" } });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("brave", "fake-key");
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		manager = SessionManager.inMemory(temp.path());
		sources = [{ title: "Retry guide", url: "https://example.com/retry", snippet: LONG_SNIPPET }];
		searches = [];
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue({
			id: "brave",
			label: "Fake search",
			isAvailable: () => true,
			isExplicitlyAvailable: () => true,
			isKeyless: () => false,
			search: async params => {
				searches.push(params);
				return { provider: "brave", sources };
			},
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		temp.removeSync();
	});

	it("ranks all long-snippet passages in one configured-Judge request and traces the complete original", async () => {
		const requests: SpotlightRankRequest[] = [];
		const result = await call(session(fakeJudge(requests, item => (item.includes("NEEDLE") ? 1 : 0))));
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");

		expect(searches).toHaveLength(1);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.state.intent).toBe(INTENT);
		expect(requests[0]?.questions).toHaveProperty("line");
		expect(requests[0]?.items.some(item => item.includes("NEEDLE"))).toBe(true);
		expect(text).toContain(NEEDLE);
		expect(result.details?.spotlight).toMatchObject({ tool: "web_search", steps: ["passages"] });
		expect(result.details?.spotlight?.request?.judge).toBe("test/configured-judge");
		expect(result.details?.spotlight?.original).toBeDefined();
		const original = await readArtifactText(manager, result.details!.spotlight!.original!.url);
		expect(original).toContain(LONG_SNIPPET);
		expect(text).toContain("local://");

		const journal = manager
			.getEntries()
			.find(entry => entry.type === "custom" && entry.customType === SPOTLIGHT_ENTRY.shape);
		expect(journal).toMatchObject({
			type: "custom",
			customType: SPOTLIGHT_ENTRY.shape,
			data: {
				toolCallId: "search-1",
				tool: "web_search",
				steps: ["passages"],
				stats: { sources: 1, passages: requests[0]!.items.length },
				spotlight: { calls: 1, tokens: 17 },
			},
		});
	});

	it("redacts long snippets before ranking and saves the redacted original and held-out passages", async () => {
		const secret = "sk-live-0123456789";
		sources = [
			...sources,
			{
				title: "Secret-bearing source",
				url: "https://example.com/private",
				snippet: secret.repeat(20),
			},
		];
		const requests: SpotlightRankRequest[] = [];
		const toolSecrets = {
			sanitizeArguments: (args: Record<string, unknown>) => args,
			sanitizeText: (text: string) => text.replaceAll(secret, "#SECRET#"),
		} as unknown as AgentToolContext["toolSecrets"];
		const result = await call(
			session(
				fakeJudge(requests, item => (item.includes("NEEDLE") ? 1 : 0)),
				{ holdout: 1 },
			),
			undefined,
			toolSecrets,
		);
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");

		expect(requests).toHaveLength(1);
		expect(requests[0]?.items.join("\n")).not.toContain(secret);
		expect(text).toContain("#SECRET#".repeat(20));
		expect(result.details?.spotlight?.holdout).toBe(true);
		expect(result.details?.spotlight?.plainChars).toBe(text.length);
		expect(result.details?.spotlight?.plainTokens).toBe(countTokens(text));
		const original = result.details?.spotlight?.original;
		expect(original?.shapedUrl).toBeDefined();
		for (const ref of [original?.url, original?.shapedUrl]) {
			const saved = await readArtifactText(manager, ref!);
			expect(saved).toContain("#SECRET#");
			expect(saved).not.toContain(secret);
		}
	});

	it("includes full-excerpt pointers in the short-result budget and trace counts", async () => {
		const requests: SpotlightRankRequest[] = [];
		sources = Array.from({ length: 6 }, (_, i) => ({
			title: `Guide ${i}`,
			url: `https://example.com/guide-${i}`,
			snippet: `${"a".repeat(145)}\n${NEEDLE}${"q".repeat(140)}\n${"z".repeat(145)}`,
		}));
		const result = await call(
			session(fakeJudge(requests, item => (item.includes("NEEDLE") || item.startsWith("z") ? 1 : 0))),
		);
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
		const trace = result.details?.spotlight;

		expect(text).toContain("Full text of the shortened excerpts");
		expect(requests[0]?.items).toHaveLength(18);
		expect(text.length).toBeLessThanOrEqual(3_900);
		expect(trace?.outChars).toBe(text.length);
		expect(trace?.outTokens).toBe(countTokens(text));
	});

	it("uses Chinese query bigrams to pick a later passage when scoring is free", async () => {
		const target = "缓存失效后应清理本地索引并重试恢复。";
		sources = [
			{
				title: "缓存恢复",
				url: "https://example.com/cache",
				snippet: `${"与缓存无关的说明内容。".repeat(25)}\n${target}\n${"其他说明信息。".repeat(12)}`,
			},
		];
		const requests: SpotlightRankRequest[] = [];
		const result = await call(
			session(
				fakeJudge(requests, () => 1),
				{ scoreFree: 1 },
			),
			undefined,
			undefined,
			"缓存失效恢复",
		);
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");

		expect(requests).toHaveLength(0);
		expect(text).toContain(target);
		expect(result.details?.spotlight?.scoreFree).toBe(true);
	});

	it("does not mark a call shown or journal it when cancellation lands during trace saving", async () => {
		const requests: SpotlightRankRequest[] = [];
		const controller = new AbortController();
		const save = manager.saveArtifact.bind(manager);
		let writes = 0;
		vi.spyOn(manager, "saveArtifact").mockImplementation(async text => {
			const id = await save(text);
			writes++;
			if (writes === 2) controller.abort(new Error("cancel while saving trace"));
			return id;
		});

		await expect(
			call(session(fakeJudge(requests, item => (item.includes("NEEDLE") ? 1 : 0))), controller.signal),
		).rejects.toThrow("Operation aborted");
		expect(writes).toBe(2);
		expect(requests).toHaveLength(1);
		expect(
			manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === SPOTLIGHT_ENTRY.shape),
		).toHaveLength(0);
	});

	it("does not turn an aborted Judge request into a lexical result or provider fallback", async () => {
		const requests: SpotlightRankRequest[] = [];
		const controller = new AbortController();

		await expect(
			call(
				session(
					fakeJudge(
						requests,
						() => 1,
						() => controller.abort(new Error("cancel ranking")),
					),
				),
				controller.signal,
			),
		).rejects.toThrow("Operation aborted");
		expect(requests).toHaveLength(1);
		expect(searches).toHaveLength(1);
		expect(
			manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === SPOTLIGHT_ENTRY.shape),
		).toHaveLength(0);
	});
});
