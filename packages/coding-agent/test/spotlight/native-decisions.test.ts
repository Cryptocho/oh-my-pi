import { afterEach, expect, test, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgJudgmentAttemptTimeoutMs } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SpotlightJudgeRanker } from "@oh-my-pi/pi-coding-agent/spotlight/judge";
import type { JudgmentUsage } from "@oh-my-pi/pi-coding-agent/judgment";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const DECISIONS_MODEL = {
	id: "test-luna-decisions",
	requestModelId: "gpt-6-luna",
	name: "Test Luna Decisions",
	provider: "openai",
	baseUrl: "http://127.0.0.1/v1",
	api: "openai-decisions",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
} as Model<Api>;

afterEach(() => vi.restoreAllMocks());

test("Spotlight uses native Decisions in bounded shared-state batches without its own timeout", async () => {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("openai", "fake-decisions-key");
	const registry = new ModelRegistry(authStorage, "/nonexistent/spotlight-native-decisions.yml");
	const requests: Array<{
		path: string;
		body: { input: string; questions: Array<{ name: string; instructions: string }> };
	}> = [];
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as (typeof requests)[number]["body"];
			requests.push({ path: new URL(request.url).pathname, body });
			started.resolve();
			await release.promise;
			return Response.json({
				model: "gpt-6-luna",
				answers: body.questions.map(({ name }) => ({
					name,
					type: "score",
					score: 4,
					confidence: 1,
					probabilities: [{ value: "4", probability: 1 }],
				})),
				usage: { input_tokens: 17, output_tokens: 3 },
			});
		},
	});
	const model = { ...DECISIONS_MODEL, baseUrl: `${server.url.origin}/v1` };
	vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
	const settings = Settings.isolated({ modelRoles: { judge: "openai/test-luna-decisions" } });
	cfgJudgmentAttemptTimeoutMs.override(settings, 1);
	try {
		const usageEvents: JudgmentUsage[] = [];
		const ranker = new SpotlightJudgeRanker({
			settings,
			registry,
			onUsage: usage => usageEvents.push(usage),
		});
		const state = { task: "Find the reconnect failure", intent: "retain the peer close" };
		const ranking = ranker.rank({
			state,
			source: "read src/worker.ts",
			items: Array.from({ length: 401 }, (_, index) => `candidate ${index}`),
			questions: { line: "Which candidate matters?" },
		});
		await started.promise;
		release.resolve();
		const result = await ranking;

		expect(requests.map(request => request.path)).toEqual(Array(4).fill("/v1/decisions"));
		expect(requests.map(request => request.body.questions.length)).toEqual([128, 128, 128, 17]);
		expect(requests.map(request => JSON.parse(request.body.input))).toEqual([
			{
				...state,
				source: "read src/worker.ts",
				items: Object.fromEntries(Array.from({ length: 128 }, (_, index) => [`q${index}`, `candidate ${index}`])),
			},
			{
				...state,
				source: "read src/worker.ts",
				items: Object.fromEntries(
					Array.from({ length: 128 }, (_, index) => [`q${index + 128}`, `candidate ${index + 128}`]),
				),
			},
			{
				...state,
				source: "read src/worker.ts",
				items: Object.fromEntries(
					Array.from({ length: 128 }, (_, index) => [`q${index + 256}`, `candidate ${index + 256}`]),
				),
			},
			{
				...state,
				source: "read src/worker.ts",
				items: Object.fromEntries(
					Array.from({ length: 17 }, (_, index) => [`q${index + 384}`, `candidate ${index + 384}`]),
				),
			},
		]);
		expect(requests[0]!.body.questions[0]!.name).toBe("q0");
		expect(requests[0]!.body.questions.at(-1)!.name).toBe("q127");
		expect(requests[1]!.body.questions[0]!.name).toBe("q128");
		expect(requests[2]!.body.questions[0]!.name).toBe("q256");
		expect(requests[3]!.body.questions[0]!.name).toBe("q384");
		expect(requests[3]!.body.questions.at(-1)!.name).toBe("q400");
		expect(requests[0]!.body.questions[0]!.instructions).toContain("`q0`");
		expect(requests[0]!.body.questions[0]!.instructions).not.toContain("candidate 0");
		expect(result.scores.line).toEqual(Array.from({ length: 401 }, () => 1));
		expect(result.requests).toBe(4);
		expect(result.inputTokens).toBe(68);
		expect(ranker.usage).toMatchObject({ calls: 1, attempts: 4, tokens: 68 });
		expect(usageEvents).toHaveLength(4);
		expect(usageEvents.every(event => event.purpose === "spotlight")).toBe(true);
	} finally {
		release.resolve();
		server.stop(true);
		authStorage.close();
	}
});

test("cancellation stops a multi-batch Spotlight rank before later candidate batches are sent", async () => {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("openai", "fake-decisions-key");
	const registry = new ModelRegistry(authStorage, "/nonexistent/spotlight-native-cancellation.yml");
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let requests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			requests++;
			started.resolve();
			await release.promise;
			return Response.json({});
		},
	});
	const model = { ...DECISIONS_MODEL, baseUrl: `${server.url.origin}/v1` };
	vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
	const settings = Settings.isolated({ modelRoles: { judge: "openai/test-luna-decisions" } });
	const controller = new AbortController();
	try {
		const ranker = new SpotlightJudgeRanker({ settings, registry });
		const ranking = ranker.rank(
			{
				state: { task: "Find the reconnect failure" },
				source: "read src/worker.ts",
				items: Array.from({ length: 401 }, (_, index) => `candidate ${index}`),
				questions: { line: "Which candidate matters?" },
			},
			controller.signal,
		);
		await started.promise;
		controller.abort(new Error("cancelled by caller"));
		release.resolve();

		await expect(ranking).rejects.toThrow("cancelled by caller");
		expect(requests).toBe(1);
	} finally {
		release.resolve();
		server.stop(true);
		authStorage.close();
	}
});
