import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeDb } from "@oh-my-pi/omp-stats/db";
import { getAgentDir, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import {
	RemoteReportProvider,
	type RemoteLiveUsageSource,
	type RemoteReportProviderOptions,
	type RemoteReportRequest,
	type RemoteReportStatsSource,
} from "../src/remote/report-provider";
import type { RemoteActor } from "../src/remote/protocol";

const OWNER = "owner-identity";
const COMPUTER = "owned-computer";
const INSTANCE = "active-instance";
const actor: RemoteActor = {
	connectionId: "phone-connection",
	identityId: OWNER,
	deviceId: "phone-device",
	name: "Phone",
};

const originalAgentDir = getAgentDir();
const XDG_KEYS = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;
let tempDir: TempDir | undefined;
let originalConfigDir: string | undefined;
let originalXdg: Record<string, string | undefined> = {};

beforeEach(() => {
	closeDb();
	tempDir = TempDir.createSync("remote-reports-");
	originalConfigDir = process.env.PI_CONFIG_DIR;
	for (const key of XDG_KEYS) {
		originalXdg[key] = process.env[key];
		delete process.env[key];
	}
	const configDir = path.relative(os.homedir(), tempDir.join("config"));
	process.env.PI_CONFIG_DIR = configDir;
	setAgentDir(path.join(os.homedir(), configDir, "agent"));
});

afterEach(() => {
	closeDb();
	if (originalConfigDir === undefined) delete process.env.PI_CONFIG_DIR;
	else process.env.PI_CONFIG_DIR = originalConfigDir;
	for (const key of XDG_KEYS) {
		const value = originalXdg[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	originalXdg = {};
	setAgentDir(originalAgentDir);
	tempDir?.removeSync();
	tempDir = undefined;
});

function request(overrides: Partial<RemoteReportRequest> = {}): RemoteReportRequest {
	return {
		type: "report",
		id: "request-1",
		computerId: COMPUTER,
		instanceId: INSTANCE,
		report: "dashboard",
		...overrides,
	};
}

function syntheticModelUsage(
	id: string,
	timestamp: number,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		type: "model_usage",
		id,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		purpose: "report-fixture",
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-6-luna",
		stopReason: "stop",
		duration: 1_200,
		ttft: 210,
		usage: {
			input: 100,
			output: 50,
			cacheRead: 25,
			cacheWrite: 5,
			totalTokens: 180,
			cost: { input: 0.001, output: 0.002, cacheRead: 0.0002, cacheWrite: 0.0001, total: 0.0033 },
		},
		...overrides,
	};
}

async function writeSyntheticSession(requests: readonly Record<string, unknown>[]): Promise<void> {
	const file = path.join(getSessionsDir(), "remote-reports-fixture", "session.jsonl");
	await fs.mkdir(path.dirname(file), { recursive: true });
	const entries = [
		{
			type: "session",
			version: 3,
			id: "remote-report-fixture",
			timestamp: new Date(Date.now()).toISOString(),
			cwd: "/tmp/remote-report-fixture",
		},
		...requests,
	];
	await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
}

function localDay(timestamp: number): string {
	const date = new Date(timestamp);
	return `${date.getFullYear().toString().padStart(4, "0")}-${(date.getMonth() + 1).toString().padStart(2, "0")}-${date
		.getDate()
		.toString()
		.padStart(2, "0")}`;
}

function localDayBefore(day: string, days: number): string {
	const [year, month, dayOfMonth] = day.split("-").map(Number);
	const date = new Date(year!, month! - 1, dayOfMonth!);
	date.setDate(date.getDate() - days);
	return localDay(date.getTime());
}

function provider(
	options: {
		computerId?: string;
		instanceId?: string;
		stats?: RemoteReportStatsSource;
		usageSnapshots?: RemoteReportProviderOptions["usageSnapshots"];
		liveUsage?: RemoteLiveUsageSource;
	} = {},
): RemoteReportProvider {
	return new RemoteReportProvider({
		computerId: options.computerId ?? COMPUTER,
		instanceId: options.instanceId ?? INSTANCE,
		...(options.stats ? { stats: options.stats } : {}),
		...(options.usageSnapshots ? { usageSnapshots: options.usageSnapshots } : {}),
		...(options.liveUsage ? { liveUsage: options.liveUsage } : {}),
	});
}

describe("RemoteReportProvider", () => {
	test("serves bounded aggregate dashboard and usage data from isolated real SQLite", async () => {
		const now = Date.now() - 5_000;
		await writeSyntheticSession([
			syntheticModelUsage("priced", now),
			syntheticModelUsage("unpriced", now + 1_000, {
				provider: "xai-oauth",
				api: "openai-completions",
				model: "fixture-unpriced-model",
				usage: { input: 200, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 280 },
				duration: 2_500,
			}),
		]);
		const email = "private.user@example.test";
		const reports = provider({
			usageSnapshots: async () => [
				{
					recordedAt: now,
					provider: "openai-codex",
					accountKey: email,
					limitId: "credential-specific-window",
					windowLabel: "5h",
					usedFraction: 0.72,
					status: "ok",
					resetsAt: now + 60 * 60 * 1000,
				},
				{
					recordedAt: now + 100,
					provider: "openai-codex",
					accountKey: "second.private@example.test",
					limitId: "another-account-window",
					windowLabel: "7d",
					usedFraction: 1,
					status: "exhausted",
					resetsAt: now - 1_000,
				},
			],
		});

		const dashboard = await reports.handle(request(), actor);
		expect(dashboard.type).toBe("report");
		if (dashboard.type !== "report" || dashboard.report !== "dashboard") throw new Error("Expected dashboard report");
		expect(dashboard.data.supportsThroughput).toBe(true);
		expect(dashboard.data.summary.requests).toBe(2);
		expect(dashboard.data.summary.unpricedRequests).toBe(1);
		expect(dashboard.data.summary.costAvailable).toBe(true);
		expect(dashboard.data.summary.activeTimeMs).toBe(3_700);
		expect(dashboard.data.summary.cacheReadTokens).toBe(25);
		expect(dashboard.data.models).toHaveLength(2);
		expect(dashboard.data.providers.map(item => item.provider)).toContain("xai-oauth");
		expect(dashboard.data.series.length).toBeGreaterThan(0);
		expect(dashboard.data.series[0]?.inputTokens).toBe(300);
		expect(dashboard.data.series[0]?.outputTokens).toBe(130);
		expect(dashboard.data.series[0]?.cacheReadTokens).toBe(25);
		expect(JSON.stringify(dashboard)).not.toContain("/private/customer/project");
		expect(JSON.stringify(dashboard)).not.toContain("session.jsonl");

		const usage = await reports.handle(request({ id: "usage-1", report: "usage" }), actor);
		expect(usage.type).toBe("report");
		if (usage.type !== "report" || usage.report !== "usage") throw new Error("Expected usage report");
		expect(usage.data.activity.totalRequests).toBe(2);
		expect(usage.data.activity.costAvailable).toBe(true);
		expect(usage.data.snapshotSource).toBe("history");
		expect(usage.data.providers[0]?.accountCount).toBe(2);
		expect(usage.data.providers[0]?.accounts[0]?.windows[0]?.fraction).toBe(0.72);
		expect(usage.data.providers[0]?.accounts[0]?.windows[0]?.remainingFraction).toBeCloseTo(0.28);
		expect(usage.data.providers[0]?.accounts[0]?.windows[0]?.expired).toBe(false);
		expect(usage.data.providers[0]?.accounts[0]?.windows[0]?.resetsAt).toBe(now + 60 * 60 * 1000);
		expect(usage.data.providers[0]?.accounts[1]?.windows[0]?.status).toBe("exhausted");
		expect(usage.data.providers[0]?.accounts[1]?.windows[0]?.remainingFraction).toBe(0);
		expect(usage.data.providers[0]?.accounts[1]?.windows[0]?.expired).toBe(true);
		expect(usage.data.providers[0]?.status).toBe("warning");
		expect(JSON.stringify(usage)).not.toContain(email);
		expect(JSON.stringify(usage)).not.toContain("second.private@example.test");
		expect(JSON.stringify(usage)).not.toContain("credential-specific-window");
	});

	test("serves live throughput through its dedicated lightweight report without touching aggregate stats", async () => {
		const statsCalls: string[] = [];
		const reports = provider({
			stats: {
				async loadDashboard() {
					statsCalls.push("dashboard");
					throw new Error("throughput must not load dashboard stats");
				},
				async loadActivity() {
					statsCalls.push("activity");
					return [];
				},
				async refresh() {
					statsCalls.push("refresh");
				},
				async currentDay() {
					statsCalls.push("currentDay");
					return "2026-12-29";
				},
			} as unknown as RemoteReportStatsSource,
		});

		const reply = await reports.handle(request({ id: "throughput-1", report: "throughput" }), actor);
		expect(reply.type).toBe("report");
		if (reply.type !== "report" || reply.report !== "throughput") throw new Error("Expected throughput report");
		expect(reply.data.windowSeconds).toBe(10);
		expect(Number.isFinite(reply.data.sampledAt)).toBe(true);
		expect(Number.isFinite(reply.data.inputTokensPerSecond)).toBe(true);
		expect(Number.isFinite(reply.data.outputTokensPerSecond)).toBe(true);
		expect(statsCalls).toEqual([]);

		expect(await reports.handle(request({ report: "throughput", range: "24h" }), actor)).toMatchObject({
			type: "error",
			code: "invalid_range",
		});
		expect(await reports.handle(request({ report: "throughput", refresh: true }), actor)).toMatchObject({
			type: "error",
			code: "invalid_payload",
		});
		expect(statsCalls).toEqual([]);
	});

	test("returns provider-qualified model series and independent rolling token averages", async () => {
		const now = Date.now() - 1_000;
		const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
			input,
			output,
			cacheRead,
			cacheWrite,
			totalTokens: input + output + cacheRead + cacheWrite,
			cost: { input: 0.001, output: 0.002, cacheRead: 0.0002, cacheWrite: 0.0001, total: 0.0033 },
		});
		await writeSyntheticSession([
			syntheticModelUsage("shared-a-now", now, {
				model: "shared-model",
				provider: "provider-a",
				usage: usage(70, 20, 10, 5),
				duration: 1_000,
				ttft: 100,
			}),
			syntheticModelUsage("shared-a-two-days", now - 2 * 24 * 60 * 60 * 1000, {
				model: "shared-model",
				provider: "provider-a",
				usage: usage(30, 10, 5, 5),
				duration: 2_000,
				ttft: 200,
			}),
			syntheticModelUsage("shared-a-eight-days", now - 8 * 24 * 60 * 60 * 1000, {
				model: "shared-model",
				provider: "provider-a",
				usage: usage(700, 600, 500, 400),
			}),
			syntheticModelUsage("shared-b-now", now, {
				model: "shared-model",
				provider: "provider-b",
				usage: usage(9, 3, 2, 1),
				duration: 1_500,
				ttft: 150,
			}),
		]);

		const reply = await provider().handle(request({ range: "24h" }), actor);
		expect(reply.type).toBe("report");
		if (reply.type !== "report" || reply.report !== "dashboard") throw new Error("Expected dashboard report");
		expect(reply.data.range).toBe("24h");
		expect(reply.data.period.fromDay).toBeNull();
		expect(reply.data.series.every(point => point.day === undefined)).toBe(true);
		expect(
			reply.data.modelSeries?.map(point => [
				point.model,
				point.provider,
				point.requests.reduce<number>((a, b) => a + (b ?? 0), 0),
			]),
		).toEqual([
			["shared-model", "provider-a", 1],
			["shared-model", "provider-b", 1],
		]);
		expect(reply.data.modelPerformanceSeries?.map(point => [point.model, point.provider])).toEqual([
			["shared-model", "provider-a"],
			["shared-model", "provider-b"],
		]);

		const providerA = reply.data.models.find(model => model.provider === "provider-a");
		const providerB = reply.data.models.find(model => model.provider === "provider-b");
		expect(providerA?.totals.inputTokens).toBe(70);
		expect(providerA?.totals.totalPremiumRequests).toBe(0);
		expect(providerA?.rollingTokensPerDay?.inputTokens).toBeCloseTo(100 / 7);
		expect(providerA?.rollingTokensPerDay?.outputTokens).toBeCloseTo(30 / 7);
		expect(providerA?.rollingTokensPerDay?.cacheReadTokens).toBeCloseTo(15 / 7);
		expect(providerA?.rollingTokensPerDay?.cacheWriteTokens).toBeCloseTo(10 / 7);
		expect(providerA?.rollingTokensPerDay?.totalTokens).toBeCloseTo(155 / 7);
		expect(providerB?.rollingTokensPerDay?.inputTokens).toBeCloseTo(9 / 7);
	});

	test("keeps full 90-day multi-model history in compact series below the report cap", async () => {
		const now = Date.now() - 1_000;
		const requests: Record<string, unknown>[] = [];
		for (let day = 0; day < 90; day++) {
			for (let index = 0; index < 8; index++) {
				requests.push(
					syntheticModelUsage(`model-${index}-day-${day}`, now - day * 24 * 60 * 60 * 1000, {
						model: `model-${index}`,
						provider: `provider-${index % 3}`,
					}),
				);
			}
		}
		await writeSyntheticSession(requests);

		const reply = await provider().handle(request({ range: "90d" }), actor);
		expect(reply.type).toBe("report");
		if (reply.type !== "report" || reply.report !== "dashboard") throw new Error("Expected dashboard report");
		expect(reply.data.series.length).toBeGreaterThanOrEqual(89);
		expect(reply.data.period.fromDay).toBe(localDay(reply.data.period.from!));
		expect(reply.data.modelSeries).toHaveLength(8);
		expect(reply.data.modelPerformanceSeries).toHaveLength(8);
		expect(reply.data.modelSeries?.every(row => row.requests.length === reply.data.series.length)).toBe(true);
		expect(reply.data.modelPerformanceSeries?.every(row => row.avgTtftMs.length === reply.data.series.length)).toBe(
			true,
		);
		expect(reply.data.series.every(point => point.day !== undefined)).toBe(true);
		const modelSeries = reply.data.modelSeries!;
		for (let index = 0; index < reply.data.series.length; index++) {
			const modelRequests = modelSeries.reduce((total, row) => total + (row.requests[index] ?? 0), 0);
			expect(modelRequests).toBe(reply.data.series[index]?.requests);
		}
		expect(reply.data.truncated).toBe(false);
		expect(Buffer.byteLength(JSON.stringify(reply), "utf8")).toBeLessThanOrEqual(256 * 1024);
	});

	test("omits model series rather than returning partial buckets when the report cap is exceeded", async () => {
		const now = Date.now();
		const timestamps = Array.from({ length: 366 }, (_, index) => now - (365 - index) * 24 * 60 * 60 * 1000);
		const source: RemoteReportStatsSource = {
			async loadDashboard() {
				const totals = {
					totalRequests: 1,
					successfulRequests: 1,
					failedRequests: 0,
					errorRate: 0,
					totalInputTokens: 100,
					totalOutputTokens: 50,
					totalCacheReadTokens: 25,
					totalCacheWriteTokens: 5,
					cacheRate: 0,
					cacheSavings: 0,
					totalCost: 0.0033,
					unpricedRequests: 0,
					totalPremiumRequests: 0,
					totalAiuNano: null,
					avgDuration: 1_000,
					avgTtft: 100,
					avgTokensPerSecond: 50,
					firstTimestamp: timestamps[0]!,
					lastTimestamp: now,
				};
				const models = Array.from({ length: 100 }, (_, index) => ({
					...totals,
					model: `model-${index}`,
					provider: `provider-${index % 4}`,
				}));
				const modelSeries = models.flatMap(model =>
					timestamps.map(timestamp => ({ timestamp, model: model.model, provider: model.provider, requests: 1 })),
				);
				const modelPerformanceSeries = models.flatMap(model =>
					timestamps.map(timestamp => ({
						timestamp,
						model: model.model,
						provider: model.provider,
						requests: 1,
						avgTtft: 123456789.123,
						avgTokensPerSecond: 987654321.456,
					})),
				);
				return {
					overview: {
						overall: totals,
						byAgentType: [],
						bySideChannel: [],
						timeSeries: timestamps.map(timestamp => ({
							timestamp,
							requests: 100,
							errors: 0,
							tokens: 18000,
							cost: 0.33,
						})),
					},
					models,
					modelSeries,
					modelPerformanceSeries,
					providers: [],
					costTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					activeTimeMs: 0,
					costBuckets: [],
					truncated: false,
				};
			},
			async loadActivity() {
				return [];
			},
		};

		const reply = await provider({ stats: source }).handle(request({ range: "all" }), actor);
		expect(reply.type).toBe("report");
		if (reply.type !== "report" || reply.report !== "dashboard") throw new Error("Expected dashboard report");
		expect(reply.data.modelSeries).toBeUndefined();
		expect(reply.data.modelPerformanceSeries).toBeUndefined();
		expect(reply.data.period.fromDay).toBeNull();
		expect(reply.data.truncated).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(reply), "utf8")).toBeLessThanOrEqual(256 * 1024);
	});

	test("refreshes quota reports through the injected session source and preserves real amounts", async () => {
		const now = Date.now();
		const liveReport: UsageReport = {
			provider: "openai",
			fetchedAt: now - 5_000,
			limits: [
				{
					id: "sensitive-window-id",
					label: "Private account 987654321",
					scope: { provider: "openai", accountId: "private-account-id" },
					window: {
						id: "5h",
						label: "5 Hour",
						durationMs: 5 * 60 * 60 * 1000,
						resetsAt: now + 60 * 60 * 1000,
						resetLabel: "resets",
					},
					amount: { unit: "percent", used: 0.72, remaining: 0.28, usedFraction: 0.72 },
					status: "ok",
				},
				{
					id: "expired-window",
					label: "Old quota",
					scope: { provider: "openai", accountId: "private-account-id" },
					window: { id: "7d", label: "7 Day", resetsAt: now - 1_000 },
					amount: { unit: "requests", used: 100, limit: 100, remaining: 0, usedFraction: 1 },
					status: "exhausted",
				},
				{
					id: "weekly-window",
					label: "7 Day",
					scope: { provider: "openai", accountId: "private-account-id", windowId: "7d" },
					window: { id: "7d", label: "7 Day", durationMs: 7 * 24 * 60 * 60 * 1000, resetsAt: now + 7_000 },
					amount: { unit: "percent", usedFraction: 0.42 },
					status: "ok",
					resetUsageByRange: {
						"30d": {
							consumed: 1.26,
							perDay: 0.042,
							utilization: 0.294,
							unusedAtResets: 0.12,
							cycles: 1,
							days: 30,
						},
					},
				},
			],
		};
		const calls: boolean[] = [];
		const liveUsage: RemoteLiveUsageSource = {
			async load({ refresh }) {
				calls.push(refresh);
				return {
					reports: [liveReport],
					unavailableAccounts: [{ provider: "openai" }],
					checkedAt: now,
				};
			},
		};
		const reports = provider({ liveUsage });
		const reply = await reports.handle(request({ report: "usage", refresh: true }), actor);
		expect(reply.type).toBe("report");
		if (reply.type !== "report" || reply.report !== "usage") throw new Error("Expected usage report");
		expect(calls).toEqual([true]);
		expect(reply.data.snapshotSource).toBe("session");
		expect(reply.data.snapshotAt).toBe(now - 5_000);
		expect(reply.data.checkedAt).toBe(now);
		expect(reply.data.providers[0]?.unavailableCount).toBe(1);
		expect(reply.data.providers[0]?.accounts[0]?.windows[0]).toMatchObject({
			fraction: 0.72,
			remainingFraction: 0.28,
			status: "ok",
			resetLabel: "resets",
			expired: false,
			amount: { unit: "percent", used: 0.72, remaining: 0.28 },
		});
		expect(reply.data.providers[0]?.accounts[0]?.windows[0]?.weeklyQuota).toBeUndefined();
		expect(reply.data.providers[0]?.accounts[0]?.windows[0]?.resetUsageByRange).toBeUndefined();
		expect(reply.data.providers[0]?.accounts[0]?.windows[1]).toMatchObject({
			fraction: 1,
			remainingFraction: 0,
			status: "exhausted",
			expired: true,
			weeklyQuota: true,
		});
		expect(reply.data.providers[0]?.accounts[0]?.windows[2]).toMatchObject({
			weeklyQuota: true,
			resetUsageByRange: {
				"30d": {
					consumed: 1.26,
					perDay: 0.042,
					utilization: 0.294,
					unusedAtResets: 0.12,
					cycles: 1,
					days: 30,
				},
			},
		});
		expect(reply.data.providers[0]?.accounts[1]?.status).toBe("unavailable");
		expect(JSON.stringify(reply)).not.toContain("private-account-id");
		expect(JSON.stringify(reply)).not.toContain("987654321");
		const wire = JSON.parse(JSON.stringify(reply)) as typeof reply;
		if (wire.type !== "report" || wire.report !== "usage") throw new Error("Expected usage report wire payload");
		expect(wire.data.providers[0]?.accounts[0]?.windows[2]?.resetUsageByRange?.["30d"]).toEqual({
			consumed: 1.26,
			perDay: 0.042,
			utilization: 0.294,
			unusedAtResets: 0.12,
			cycles: 1,
			days: 30,
		});
	});

	test("falls back to the persisted quota snapshot when a forced live refresh fails", async () => {
		const calls: boolean[] = [];
		const reports = provider({
			liveUsage: {
				async load({ refresh }) {
					calls.push(refresh);
					return undefined;
				},
			},
			usageSnapshots: async () => [
				{
					recordedAt: 123,
					provider: "openai",
					accountKey: "private-account",
					limitId: "private-limit",
					windowLabel: "5h",
					usedFraction: 0.4,
					status: "ok",
					resetsAt: Date.now() + 60_000,
				},
			],
		});
		const reply = await reports.handle(request({ report: "usage", refresh: true }), actor);
		expect(reply.type).toBe("report");
		if (reply.type !== "report" || reply.report !== "usage") throw new Error("Expected usage report");
		expect(calls).toEqual([true, false]);
		expect(reply.data.snapshotSource).toBe("history");
		expect(reply.data.snapshotAt).toBe(123);
		expect(reply.data.providers[0]?.windows[0]?.fraction).toBe(0.4);
		expect(reply.data.providers[0]?.accounts[0]?.windows[0]?.resetUsageByRange).toBeUndefined();
	});

	test("returns weekly-only consumption and reset waste per historical account window across ranges", async () => {
		const now = Date.now();
		const day = 24 * 60 * 60 * 1000;
		const start = now - 7 * day;
		const reports = provider({
			usageSnapshots: async () => [
				{
					recordedAt: start,
					provider: "openai",
					accountKey: "private-account",
					limitId: "openai-codex:primary",
					windowLabel: "7 Day",
					usedFraction: 0,
					status: "ok",
					resetsAt: start + 5 * day,
				},
				{
					recordedAt: start + 2 * day,
					provider: "openai",
					accountKey: "private-account",
					limitId: "openai-codex:primary",
					windowLabel: "7 Day",
					usedFraction: 0.88,
					status: "ok",
					resetsAt: start + 5 * day,
				},
				{
					recordedAt: start + 3 * day,
					provider: "openai",
					accountKey: "private-account",
					limitId: "openai-codex:primary",
					windowLabel: "7 Day",
					usedFraction: 0.38,
					status: "ok",
					resetsAt: start + 12 * day,
				},
				{
					recordedAt: now,
					provider: "openai",
					accountKey: "private-account",
					limitId: "openai-codex:primary",
					windowLabel: "7 Day",
					usedFraction: 0.38,
					status: "ok",
					resetsAt: now + 5 * day,
				},
				{
					recordedAt: now,
					provider: "openai",
					accountKey: "private-account",
					limitId: "openai-codex:primary",
					windowLabel: "5 Hour",
					usedFraction: 0.9,
					status: "ok",
					resetsAt: now + 5 * 60 * 60 * 1000,
				},
			],
		});
		const reply = await reports.handle(request({ report: "usage" }), actor);
		expect(reply.type).toBe("report");
		if (reply.type !== "report" || reply.report !== "usage") throw new Error("Expected usage report");
		const payload = JSON.stringify(reply);
		const decoded = JSON.parse(payload) as typeof reply;
		const windows = decoded.data.providers[0]?.accounts[0]?.windows ?? [];
		const weekly = windows.find(window => window.windowTag === "7 Day");
		expect(weekly).toMatchObject({ weeklyQuota: true });
		expect(weekly?.resetUsageByRange?.["7d"]).toMatchObject({
			consumed: expect.closeTo(1.26, 10),
			perDay: expect.closeTo(1.26 / 7, 10),
			utilization: expect.closeTo(1.26, 10),
			unusedAtResets: expect.closeTo(0.12, 10),
			cycles: 1,
			days: 7,
		});
		expect(weekly?.resetUsageByRange?.["30d"]).toMatchObject({
			consumed: expect.closeTo(1.26, 10),
			perDay: expect.closeTo(1.26 / 30, 10),
			utilization: expect.closeTo(1.26 / (30 / 7), 10),
			unusedAtResets: expect.closeTo(0.12, 10),
			cycles: 1,
			days: 30,
		});
		const fiveHour = windows.find(window => window.windowTag === "5 Hour");
		expect(fiveHour?.weeklyQuota).toBeUndefined();
		expect(fiveHour?.resetUsageByRange).toBeUndefined();
		expect(payload).not.toContain("private-account");
	});

	test("incrementally syncs a fresh synthetic transcript and anchors 30d to now", async () => {
		const now = Date.now();
		const day = 24 * 60 * 60 * 1000;
		await writeSyntheticSession([
			syntheticModelUsage("older-32d", now - 32 * day),
			syntheticModelUsage("older-31d", now - 31 * day),
			syntheticModelUsage("recent", now - 2 * day),
		]);
		const reports = provider();

		const dashboard = await reports.handle(request({ range: "30d" }), actor);
		expect(dashboard.type).toBe("report");
		if (dashboard.type !== "report" || dashboard.report !== "dashboard") throw new Error("Expected dashboard report");
		expect(dashboard.data.summary.requests).toBe(1);
		expect(dashboard.data.period.from).not.toBeNull();
		expect(dashboard.data.period.from).toBeGreaterThan(now - 31 * day);
		expect(dashboard.data.period.from).toBeLessThan(now - 29 * day);
		expect(dashboard.data.series).toHaveLength(1);

		const usage = await reports.handle(request({ report: "usage" }), actor);
		expect(usage.type).toBe("report");
		if (usage.type !== "report" || usage.report !== "usage") throw new Error("Expected usage report");
		expect(usage.data.activity.totalRequests).toBe(3);
		expect(dashboard.data.period.currentDay).toBe(usage.data.activity.through);
		expect(usage.data.activity.from).toBe(localDayBefore(usage.data.activity.through, 364));

		const again = await reports.handle(request({ id: "repeat", range: "30d" }), actor);
		expect(again.type).toBe("report");
		if (again.type !== "report" || again.report !== "dashboard") throw new Error("Expected dashboard report");
		expect(again.data.summary.requests).toBe(1);
	});

	test("falls back to request counts when all usage cost is unpriced", async () => {
		await writeSyntheticSession([
			syntheticModelUsage("unpriced-only", Date.now() - 1_000, {
				provider: "xai-oauth",
				api: "openai-completions",
				model: "fixture-unpriced-model",
				usage: { input: 200, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 280 },
			}),
		]);
		const reports = provider();

		const dashboard = await reports.handle(request(), actor);
		expect(dashboard.type).toBe("report");
		if (dashboard.type !== "report" || dashboard.report !== "dashboard") throw new Error("Expected dashboard report");
		expect(dashboard.data.summary.unpricedRequests).toBe(1);
		expect(dashboard.data.summary.costAvailable).toBe(false);
		expect(dashboard.data.summary.apiEquivalentCost).toBe(0);

		const usage = await reports.handle(request({ report: "usage" }), actor);
		expect(usage.type).toBe("report");
		if (usage.type !== "report" || usage.report !== "usage") throw new Error("Expected usage report");
		expect(usage.data.activity.totalRequests).toBe(1);
		expect(usage.data.activity.costAvailable).toBe(false);
		expect(usage.data.activity.totalCost).toBe(0);
	});

	test("returns canonical Spotlight scopes without folding its bill into request totals", async () => {
		const reports = provider();
		const reply = await reports.handle(request({ range: "7d" }), actor);
		expect(reply.type).toBe("report");
		if (reply.type !== "report" || reply.report !== "dashboard") throw new Error("Expected dashboard report");
		expect(reply.data.range).toBe("7d");
		expect(reply.data.spotlight?.map(scope => scope.agent)).toEqual(["all", "main", "subagent"]);
		expect(reply.data.spotlight?.[0]).toMatchObject({
			agent: "all",
			sessions: 0,
			holdouts: 0,
			scoreFree: 0,
			results: 0,
			shaped: 0,
			netTokens: { value: null },
			netUsd: { value: null },
			spotlightUsd: 0,
			scoringQueries: 0,
			scoringPromptTokens: null,
		});
		expect(reply.data.summary.apiEquivalentCost).toBe(0);
	});

	test("lets an authenticated non-owner read an online computer report without exposing actor identifiers", async () => {
		let dataReads = 0;
		const source: RemoteReportStatsSource = {
			async loadDashboard() {
				throw new Error("not used by usage report");
			},
			async loadActivity() {
				dataReads++;
				return [];
			},
		};
		const reports = provider({ stats: source, usageSnapshots: async () => [] });
		const reply = await reports.handle(request({ report: "usage" }), { ...actor, identityId: "other-user" });
		expect(reply.type).toBe("report");
		if (reply.type !== "report" || reply.report !== "usage") throw new Error("Expected usage report");
		expect(dataReads).toBe(1);
		expect(JSON.stringify(reply)).not.toContain("other-user");
		expect(JSON.stringify(reply)).not.toContain(actor.deviceId);
		expect(JSON.stringify(reply)).not.toContain(actor.connectionId);
	});

	test("rejects a different computer or instance before reading local data", async () => {
		let dataReads = 0;
		const source: RemoteReportStatsSource = {
			async loadDashboard() {
				dataReads++;
				throw new Error("must not reach report data");
			},
			async loadActivity() {
				dataReads++;
				throw new Error("must not reach report data");
			},
		};
		const reports = provider({ stats: source });
		const wrongComputer = await reports.handle(request({ computerId: "other-computer" }), actor);
		const wrongInstance = await reports.handle(request({ instanceId: "other-instance" }), actor);
		expect(wrongComputer.type).toBe("error");
		if (wrongComputer.type !== "error") throw new Error("Expected computer error");
		expect(wrongComputer.code).toBe("wrong_computer");
		expect(wrongInstance.type).toBe("error");
		if (wrongInstance.type !== "error") throw new Error("Expected instance error");
		expect(wrongInstance.code).toBe("instance_offline");
		expect(dataReads).toBe(0);
	});

	test("rejects usage filters and unknown dashboard ranges without querying", async () => {
		let dataReads = 0;
		const source: RemoteReportStatsSource = {
			async loadDashboard() {
				dataReads++;
				throw new Error("must not reach report data");
			},
			async loadActivity() {
				dataReads++;
				throw new Error("must not reach report data");
			},
		};
		const reports = provider({ stats: source });
		const usage = await reports.handle(request({ report: "usage", range: "7d" }), actor);
		const dashboard = await reports.handle(request({ range: "1year" as "24h" }), actor);
		const dashboardRefresh = await reports.handle(request({ refresh: true }), actor);
		expect(usage.type).toBe("error");
		expect(dashboard.type).toBe("error");
		expect(dashboardRefresh.type).toBe("error");
		if (usage.type === "error") expect(usage.code).toBe("invalid_range");
		if (dashboard.type === "error") expect(dashboard.code).toBe("invalid_range");
		if (dashboardRefresh.type === "error") expect(dashboardRefresh.code).toBe("invalid_payload");
		expect(dataReads).toBe(0);
	});
});
