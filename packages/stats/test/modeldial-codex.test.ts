import { describe, expect, it } from "bun:test";
import { getProviderRequestTimestamps, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { buildCodexFullRateStats } from "../src/modeldial-codex";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const DAY_MS = 24 * 60 * 60_000;
const WINDOW_END = 1_000_000_000_000;
const WINDOW_START_SEC = (WINDOW_END - DAY_MS) / 1000;

installStatsTestIsolation("pi-stats-modeldial-codex-");

function message(entryId: string, provider: string, timestamp: number): MessageStats {
	return {
		sessionFile: "/tmp/codex-session.jsonl",
		entryId,
		folder: "/tmp",
		model: "model",
		provider,
		api: "openai-responses",
		timestamp,
		duration: 1000,
		ttft: 100,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		agentType: "main",
	};
}

function payload(hourly24h: unknown[], stale = false) {
	return {
		fingerprintSignal: {
			stale,
			products: {
				codex: { hourly24h },
				other: { hourly24h: [{ hourStart: WINDOW_START_SEC, hourEnd: WINDOW_START_SEC + 3600, rate: 0 }] },
			},
		},
	};
}

function sample(hourStart: number, hourEnd: number, rate: number, overrides: Record<string, unknown> = {}) {
	return { hourStart, hourEnd, rate, hasEnoughSamples: true, rollingStatus: "ok", ...overrides };
}

describe("Codex full-rate estimates", () => {
	it("reads only openai-codex timestamps inside the fixed half-open 24-hour window", async () => {
		await initDb();
		const start = WINDOW_END - DAY_MS;
		insertMessageStats([
			message("inside-first", "openai-codex", start),
			message("inside-last", "openai-codex", WINDOW_END - 1),
			message("outside-start", "openai-codex", start - 1),
			message("outside-end", "openai-codex", WINDOW_END),
			message("other-provider", "openai", start + 1),
		]);

		expect(getProviderRequestTimestamps("openai-codex", start, WINDOW_END)).toEqual([start, WINDOW_END - 1]);
	});

	it("uses a fixed rolling 24-hour window and assigns each request to only the newest overlapping sample", () => {
		const start = WINDOW_START_SEC;
		const stats = buildCodexFullRateStats(
			payload([sample(start, start + 7200, 0.2), sample(start + 3600, start + 10_800, 0.4)]),
			[
				WINDOW_END - DAY_MS + 1800_000,
				WINDOW_END - DAY_MS + 5400_000,
				WINDOW_END - DAY_MS + 9000_000,
				WINDOW_END - DAY_MS + 12_000_000,
				WINDOW_END - DAY_MS - 1,
				WINDOW_END,
			],
			WINDOW_END,
		);

		expect(stats.status).toBe("available");
		expect(stats.windowStart).toBe(WINDOW_END - DAY_MS);
		expect(stats.windowEnd).toBe(WINDOW_END);
		expect(stats.totalRequests).toBe(4);
		expect(stats.matchedRequests).toBe(3);
		expect(stats.averageFullRate).toBeCloseTo((80 + 60 + 60) / 3);
		expect(stats.points).toEqual([
			{ hourStart: start, hourEnd: start + 7200, fullRate: 80, localRequests: 1 },
			{ hourStart: start + 3600, hourEnd: start + 10_800, fullRate: 60, localRequests: 2 },
		]);
	});

	it("omits insufficient, malformed, and out-of-window samples without filling gaps", () => {
		const start = WINDOW_START_SEC;
		const stats = buildCodexFullRateStats(
			payload([
				sample(start, start + 3600, 0.25),
				sample(start + 3600, start + 7200, 0.1, { hasEnoughSamples: false }),
				sample(start + 7200, start + 10_800, 0.4, { rollingStatus: "insufficient" }),
				sample(start + 10_800, start + 14_400, 1.2),
				sample(start + 14_400, start + 14_400, 0.5),
				sample(start - 10_000, start - 9000, 0.3),
			]),
			[WINDOW_END - DAY_MS + 60_000, WINDOW_END - DAY_MS + 7_200_000],
			WINDOW_END,
		);

		expect(stats.status).toBe("available");
		expect(stats.points).toEqual([{ hourStart: start, hourEnd: start + 3600, fullRate: 75, localRequests: 1 }]);
		expect(stats.totalRequests).toBe(2);
		expect(stats.matchedRequests).toBe(1);
		expect(stats.averageFullRate).toBe(75);
	});

	it("distinguishes stale or unavailable data from a fresh signal with no sufficient samples", () => {
		const requests = [WINDOW_END - 1000];
		const offline = buildCodexFullRateStats(payload([], true), requests, WINDOW_END);
		const insufficient = buildCodexFullRateStats(payload([]), requests, WINDOW_END);

		expect(offline).toMatchObject({ status: "offline", totalRequests: 1, matchedRequests: 0, averageFullRate: null });
		expect(insufficient).toMatchObject({
			status: "insufficient",
			points: [],
			totalRequests: 1,
			matchedRequests: 0,
			averageFullRate: null,
		});
	});
});
