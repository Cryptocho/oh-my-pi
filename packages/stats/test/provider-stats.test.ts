import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	getProviderDashboardStats,
	getProviderWeeklyValueStats,
	getProviderWindowStats,
} from "@oh-my-pi/omp-stats/aggregator";
import { currentDb, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { startServer } from "@oh-my-pi/omp-stats/server";
import type { ProviderWindowStats } from "@oh-my-pi/omp-stats/shared-types";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import {
	computeUsageWindowStats,
	readUsageSnapshots,
	sumFleetTokens,
	type UsageSnapshotRow,
} from "@oh-my-pi/omp-stats/usage-windows";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-providers-");

const T0 = Date.UTC(2026, 6, 20, 10, 0, 0);
const MINUTE = 60_000;

/** A prov-a/acct-1 5h-limit snapshot `minutes` after T0 at `usedFraction`. */
function snapshot(minutes: number, usedFraction: number | null, overrides: Partial<UsageSnapshotRow> = {}) {
	return {
		recordedAt: T0 + minutes * MINUTE,
		provider: "prov-a",
		accountKey: "acct-1",
		email: null,
		accountId: null,
		limitId: "5h",
		label: "5h limit",
		windowLabel: "5h",
		usedFraction,
		status: null,
		resetsAt: null,
		...overrides,
	} satisfies UsageSnapshotRow;
}

function message(entryId: string, overrides: Partial<MessageStats>): MessageStats {
	return {
		sessionFile: "/tmp/session.jsonl",
		entryId,
		folder: "/tmp/project",
		model: "model-x",
		provider: "prov-a",
		api: "openai-completions",
		timestamp: T0,
		duration: 1000,
		ttft: 100,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 600,
			output: 300,
			cacheRead: 100,
			cacheWrite: 0,
			totalTokens: 1000,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
		},
		agentType: "main",
		...overrides,
	};
}

function createAgentDb(rows: UsageSnapshotRow[]): void {
	const dbPath = getAgentDbPath();
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new Database(dbPath);
	try {
		db.run(`
			CREATE TABLE usage_history (
				id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at INTEGER NOT NULL, provider TEXT NOT NULL,
				account_key TEXT NOT NULL, email TEXT, account_id TEXT, limit_id TEXT NOT NULL, label TEXT NOT NULL,
				window_label TEXT, used_fraction REAL, status TEXT, resets_at INTEGER
			)
		`);
		const insert = db.prepare(
			`INSERT INTO usage_history (recorded_at, provider, account_key, email, account_id, limit_id, label, window_label, used_fraction, status, resets_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const r of rows) {
			insert.run(
				r.recordedAt,
				r.provider,
				r.accountKey,
				r.email,
				r.accountId,
				r.limitId,
				r.label,
				r.windowLabel,
				r.usedFraction,
				r.status,
				r.resetsAt,
			);
		}
	} finally {
		db.close();
	}
}

describe("computeUsageWindowStats", () => {
	it("derives consumption, cycles, peak utilization, and capacity from snapshot deltas", () => {
		// Account 1 burns 0.1→0.5→0.9, resets to 0.2, climbs to 0.4: 1.0 windows.
		// Account 2 burns 0.3→0.8→1.0 (exhausted), resets to 0.1: 0.7 windows.
		const acct2 = { accountKey: "acct-2" };
		const rows = [
			snapshot(0, 0.1),
			snapshot(1, 0.3, acct2),
			snapshot(2, 0.5),
			snapshot(3, 0.8, acct2),
			snapshot(4, 0.9),
			snapshot(5, 1.0, { ...acct2, status: "exhausted" }),
			snapshot(6, 0.2),
			snapshot(7, 0.1, acct2),
			snapshot(8, 0.4),
		];
		const { usageSeries, windowInsights } = computeUsageWindowStats(rows, new Map([["prov-a", 1_700_000]]));

		expect(windowInsights).toEqual([
			expect.objectContaining({
				provider: "prov-a",
				windowKey: "5h",
				accounts: 2,
				cycles: 2,
				fractionConsumed: expect.closeTo(1.7, 10),
				// 1.7M provider tokens over 1.7 windows → one window ≈ 1M tokens.
				estTokensPerWindow: 1_000_000,
				// Peak: acct-1 at 0.9 while acct-2 hits 1.0 → 1.9 combined.
				peakConcurrentFraction: expect.closeTo(1.9, 10),
				// ceil(1.9 / 0.9) = 3 accounts to keep peak under 90% of fleet capacity.
				idealAccounts: 3,
				exhaustedEvents: 1,
			}),
		]);
		expect(usageSeries).toHaveLength(2);
		const acct1 = usageSeries.find(s => s.accountKey === "acct-1");
		expect(acct1?.points.map(p => p.usedFraction)).toEqual([0.1, 0.5, 0.9, 0.2, 0.4]);
		expect(usageSeries.find(s => s.accountKey === "acct-2")?.points.some(p => p.exhausted)).toBe(true);
	});

	it("retains hourly observations for Codex weekly charts without widening other series", () => {
		const hour = 60 * MINUTE;
		const codexRows = Array.from({ length: 500 }, (_, index) =>
			snapshot(index * 60, index / 1000, {
				provider: "openai-codex",
				accountKey: "codex-account",
				limitId: "openai-codex:primary",
				label: "Codex weekly",
				windowLabel: "7 days",
				resetsAt: T0 + (Math.floor(index / 168) + 1) * 168 * hour,
			}),
		);
		const otherRows = Array.from({ length: 500 }, (_, index) =>
			snapshot(index * 60, index / 1000, {
				accountKey: "other-account",
				limitId: "weekly",
				label: "Other weekly",
				windowLabel: "7 days",
			}),
		);
		const { usageSeries } = computeUsageWindowStats([...codexRows, ...otherRows], new Map());
		const codex = usageSeries.find(series => series.provider === "openai-codex");
		const other = usageSeries.find(series => series.provider === "prov-a");

		expect(codex?.points).toHaveLength(500);
		expect(codex?.points[0].resetsAt).toBe(T0 + 168 * hour);
		expect(codex?.pointsDownsampled).toBeUndefined();
		expect(other?.points.length).toBeLessThanOrEqual(400);
		expect(other?.points.length).toBeLessThan(500);
		expect(other?.pointsDownsampled).toBe(true);
	});

	it("withholds capacity extrapolation when too little of the window was consumed", () => {
		const { windowInsights } = computeUsageWindowStats(
			[snapshot(0, 0.5), snapshot(1, 0.52)],
			new Map([["prov-a", 1_000_000]]),
		);
		expect(windowInsights[0]).toMatchObject({
			fractionConsumed: expect.closeTo(0.02, 10),
			estTokensPerWindow: null,
			idealAccounts: 1,
		});
	});

	it("never merges distinct limits sharing a window label", () => {
		// Anthropic reports an overall 7-day window and a model-scoped one with the same "7 Day" window label.
		// Grouping by label interleaved the two fraction series per account, inflating consumption from oscillation:
		// here 0.8 - 0.1 = 0.7 fake burn per interleaved pair.
		const overall = { windowLabel: "7 Day", limitId: "7d", label: "Claude 7 Day" };
		const opus = { windowLabel: "7 Day", limitId: "7d:opus", label: "Claude 7 Day (Opus)" };
		const rows = [
			snapshot(0, 0.8, overall),
			snapshot(1, 0.1, opus),
			snapshot(2, 0.9, overall),
			snapshot(3, 0.15, opus),
		];
		const { windowInsights } = computeUsageWindowStats(rows, new Map([["prov-a", 1_000_000]]));

		// The limit label (not the shared window label) tells the two apart.
		expect(
			windowInsights
				.map(i => [i.windowKey, i.windowLabel, i.fractionConsumed, i.cycles])
				.sort((a, b) => `${a[0]}`.localeCompare(`${b[0]}`)),
		).toEqual([
			["7d", "Claude 7 Day", expect.closeTo(0.1, 10), 0],
			["7d:opus", "Claude 7 Day (Opus)", expect.closeTo(0.05, 10), 0],
		]);
	});

	it("suffixes the window label when the limit label lacks the duration", () => {
		// A provider can expose daily and weekly limits under the same limit label.
		const rows = [
			snapshot(0, 0.2, { limitId: "g:daily", label: "Usage (Google)", windowLabel: "Daily" }),
			snapshot(0, 0.1, { limitId: "g:weekly", label: "Usage (Google)", windowLabel: "Weekly" }),
		];
		const { windowInsights } = computeUsageWindowStats(rows, new Map());
		expect(windowInsights.map(i => i.windowLabel).sort()).toEqual([
			"Usage (Google) · Daily",
			"Usage (Google) · Weekly",
		]);
	});

	// Codex ids name a report slot: Team reports 5h as `primary` and 7d as `secondary`, while weekly-only ProLite
	// reports 7d as `primary` (#15664).
	const codex = (accountKey: string, slot: string, window: string | null, usedFraction: number | null = null) =>
		snapshot(0, usedFraction, {
			provider: "openai-codex",
			accountKey,
			limitId: `openai-codex:${slot}`,
			label: window ?? "7 days",
			windowLabel: window,
		});
	const inOrder = (rows: UsageSnapshotRow[]) => rows.map((row, i) => ({ ...row, recordedAt: T0 + i * MINUTE }));

	it.each(["team", "prolite"])("groups Codex slots by recorded window across plans when %s reports last", last => {
		const team = [
			codex("team", "primary", "5 hours", 0.2),
			codex("team", "secondary", "7 days", 0.1),
			codex("team", "primary", "5 hours", 0.5),
			codex("team", "secondary", "7 days", 0.2),
		];
		const prolite = [codex("prolite", "primary", "7 days", 0.3), codex("prolite", "primary", "7 days", 0.6)];
		const rows = inOrder(last === "team" ? [...prolite, ...team] : [...team, ...prolite]);
		const { usageSeries, windowInsights } = computeUsageWindowStats(rows, new Map());

		expect(
			windowInsights
				.map(i => ({ label: i.windowLabel, accounts: i.accounts, consumed: i.fractionConsumed }))
				.sort((a, b) => a.label.localeCompare(b.label)),
		).toEqual([
			{ label: "5 hours", accounts: 1, consumed: expect.closeTo(0.3, 10) },
			{ label: "7 days", accounts: 2, consumed: expect.closeTo(0.4, 10) },
		]);
		expect(usageSeries.map(s => `${s.accountKey} ${s.windowLabel}`).sort()).toEqual([
			"prolite 7 days",
			"team 5 hours",
			"team 7 days",
		]);
	});

	it("keeps same-duration Codex meters and windows of unknown duration apart", () => {
		const rows = inOrder([
			codex("team", "secondary", "7 days", 0.1),
			codex("prolite", "primary", "7 days", 0.2),
			{ ...codex("acct-1", "spark:secondary", "7 days"), label: "7 days (Spark)" },
			// Duration unreported, or a row predating window labels: never guess the window from the slot.
			codex("team", "primary", "Primary window", 0.3),
			codex("legacy", "primary", null, 0.4),
		]);
		const { windowInsights } = computeUsageWindowStats(rows, new Map());
		expect(windowInsights.map(i => `${i.windowLabel} ×${i.accounts}`).sort()).toEqual([
			"7 days (Spark) ×1",
			"7 days ×1",
			"7 days ×2",
			"Primary window ×1",
		]);
	});
});

describe("sumFleetTokens", () => {
	it("sums all four token components per provider across clients, null when empty", () => {
		const client = (installId: string, provider: string, [input, output, read, write]: number[]) => ({
			installId,
			firstSeen: T0,
			lastSeen: T0,
			providers: [
				{
					provider,
					requests: 1,
					inputTokens: input,
					outputTokens: output,
					cacheReadTokens: read,
					cacheWriteTokens: write,
					costUsd: 0,
				},
			],
		});
		const tokens = sumFleetTokens([
			client("install-1", "prov-a", [100, 20, 300, 4]),
			client("install-2", "prov-a", [1, 2, 3, 4]),
			client("install-3", "prov-b", [10, 0, 0, 0]),
		]);
		expect([tokens?.get("prov-a"), tokens?.get("prov-b")]).toEqual([434, 10]);
		// No reports must read as "no data" (fall back to local stats), not zero burn.
		expect(sumFleetTokens([])).toBeNull();
	});
});

describe("readUsageSnapshots", () => {
	it("returns rows at or after sinceMs and empty results without an agent db", () => {
		// No agent.db yet: must not throw.
		expect(readUsageSnapshots(0)).toEqual([]);
		createAgentDb([snapshot(-1, 0.1), snapshot(1, 0.3, { email: "a@example.com" })]);
		expect(readUsageSnapshots(T0)).toEqual([
			expect.objectContaining({
				provider: "prov-a",
				accountKey: "acct-1",
				email: "a@example.com",
				usedFraction: 0.3,
				resetsAt: null,
			}),
		]);
	});

	it("waits for a contended database instead of returning no snapshots", async () => {
		createAgentDb([snapshot(0, 0.3)]);
		const locker = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { Database } from "bun:sqlite";
const db = new Database(process.argv[1]);
db.run("BEGIN EXCLUSIVE");
process.stdout.write("locked\\n");
// This integration probe needs a real SQLite lock lifetime; fake timers cannot advance a separate process.
await Bun.sleep(100);
db.run("COMMIT");
db.close();`,
				getAgentDbPath(),
			],
			{ env: { HOME: process.env.HOME ?? "", PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe" },
		);
		const output = locker.stdout.getReader();
		const ready = await output.read();
		output.releaseLock();
		expect(new TextDecoder().decode(ready.value)).toContain("locked");

		const rows = readUsageSnapshots(0);
		const [exitCode, stderr] = await Promise.all([locker.exited, new Response(locker.stderr).text()]);
		expect(exitCode, stderr).toBe(0);
		expect(rows).toHaveLength(1);
	});
});

describe("getProviderWeeklyValueStats", () => {
	it("reports a missing quota snapshot without estimating spend", async () => {
		await initDb();
		createAgentDb([]);
		expect(await getProviderWeeklyValueStats()).toMatchObject({
			provider: "openai-codex",
			status: "missing",
			apiEquivalentSpent: null,
			estimatedRemaining: null,
		});
	});

	it("uses the recorded Codex reset boundary and only locally priced openai-codex traffic", async () => {
		await initDb();
		const now = Date.now();
		const resetsAt = now + 4 * 24 * 60 * MINUTE;
		const windowStart = resetsAt - 7 * 24 * 60 * MINUTE;
		createAgentDb([
			snapshot(0, 0.25, {
				provider: "openai-codex",
				accountKey: "private-account-key",
				limitId: "openai-codex:secondary",
				label: "7 days",
				windowLabel: "7 days",
				recordedAt: now - MINUTE,
				resetsAt,
			}),
			snapshot(0, 0.8, {
				provider: "openai-codex",
				limitId: "openai-codex:primary",
				label: "5 hours",
				windowLabel: "5 hours",
				recordedAt: now - MINUTE,
				resetsAt: now + 2 * MINUTE,
			}),
			snapshot(0, 0.8, {
				provider: "openai-codex",
				limitId: "openai-codex:spark:secondary",
				label: "7 days (Spark)",
				windowLabel: "7 days",
				recordedAt: now - MINUTE,
				resetsAt,
			}),
		]);
		insertMessageStats([
			message("before-reset", {
				provider: "openai-codex",
				timestamp: windowStart - MINUTE,
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, total: 100 },
				},
			}),
			message("codex-in-window", {
				provider: "openai-codex",
				timestamp: windowStart + MINUTE,
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 1.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 1.25 },
				},
			}),
			message("api-in-window", {
				provider: "openai",
				timestamp: windowStart + MINUTE,
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 50, output: 0, cacheRead: 0, cacheWrite: 0, total: 50 },
				},
			}),
		]);

		const stats = await getProviderWeeklyValueStats();
		expect(stats).toMatchObject({
			provider: "openai-codex",
			status: "current",
			usedFraction: 0.25,
			windowStart,
			resetsAt,
			apiEquivalentSpent: 1.25,
			apiEquivalentSpentAtSnapshot: 1.25,
			estimatedRemaining: 3.75,
			unpricedRequests: 0,
			unpricedRequestsAtSnapshot: 0,
		});
		expect(stats.spendAsOf).toBeGreaterThan(stats.snapshotAt!);
	});

	it("does not extrapolate from zero quota use", async () => {
		await initDb();
		const now = Date.now();
		createAgentDb([
			snapshot(0, 0, {
				provider: "openai-codex",
				limitId: "openai-codex:primary",
				windowLabel: "7 days",
				recordedAt: now - MINUTE,
				resetsAt: now + 4 * 24 * 60 * MINUTE,
			}),
		]);
		expect(await getProviderWeeklyValueStats()).toMatchObject({
			status: "current",
			usedFraction: 0,
			apiEquivalentSpent: 0,
			estimatedRemaining: null,
		});
	});
	it("keeps older in-cycle quota data and aligns its estimate to spend at the snapshot", async () => {
		await initDb();
		const now = Date.now();
		const resetsAt = now + 4 * 24 * 60 * MINUTE;
		const windowStart = resetsAt - 7 * 24 * 60 * MINUTE;
		const snapshotAt = now - 2 * 60 * MINUTE;
		createAgentDb([
			snapshot(0, 0.5, {
				provider: "openai-codex",
				limitId: "openai-codex:secondary",
				windowLabel: "7 days",
				recordedAt: snapshotAt,
				resetsAt,
			}),
		]);
		insertMessageStats([
			message("before-quota-snapshot", {
				provider: "openai-codex",
				timestamp: windowStart + MINUTE,
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
				},
			}),
			message("after-quota-snapshot", {
				provider: "openai-codex",
				timestamp: snapshotAt + MINUTE,
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
				},
			}),
		]);
		expect(await getProviderWeeklyValueStats()).toMatchObject({
			status: "current",
			usedFraction: 0.5,
			apiEquivalentSpent: 3,
			apiEquivalentSpentAtSnapshot: 1,
			estimatedRemaining: 1,
			unpricedRequests: 0,
			unpricedRequestsAtSnapshot: 0,
		});
	});

	it("retains spend through an expired reset but never projects remaining value past it", async () => {
		await initDb();
		const now = Date.now();
		const resetsAt = now - MINUTE;
		const windowStart = resetsAt - 7 * 24 * 60 * MINUTE;
		createAgentDb([
			snapshot(0, 0.5, {
				provider: "openai-codex",
				limitId: "openai-codex:secondary",
				windowLabel: "7 days",
				recordedAt: resetsAt - MINUTE,
				resetsAt,
			}),
		]);
		insertMessageStats([
			message("expired-window-spend", {
				provider: "openai-codex",
				timestamp: windowStart + MINUTE,
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
				},
			}),
			message("next-window-spend", {
				provider: "openai-codex",
				timestamp: resetsAt + MINUTE,
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 9, output: 0, cacheRead: 0, cacheWrite: 0, total: 9 },
				},
			}),
		]);
		expect(await getProviderWeeklyValueStats()).toMatchObject({
			status: "stale",
			apiEquivalentSpent: 1,
			spendAsOf: resetsAt,
			estimatedRemaining: null,
		});
	});

	it("treats a full weekly quota as having no remaining equivalent value", async () => {
		await initDb();
		const now = Date.now();
		createAgentDb([
			snapshot(0, 1, {
				provider: "openai-codex",
				limitId: "openai-codex:secondary",
				windowLabel: "7 days",
				recordedAt: now - MINUTE,
				resetsAt: now + 4 * 24 * 60 * MINUTE,
			}),
		]);
		expect(await getProviderWeeklyValueStats()).toMatchObject({
			status: "current",
			usedFraction: 1,
			estimatedRemaining: 0,
		});
	});

	it("does not extrapolate remaining value when some local weekly usage is unpriced", async () => {
		await initDb();
		const now = Date.now();
		const resetsAt = now + 4 * 24 * 60 * MINUTE;
		const windowStart = resetsAt - 7 * 24 * 60 * MINUTE;
		createAgentDb([
			snapshot(0, 0.5, {
				provider: "openai-codex",
				limitId: "openai-codex:secondary",
				windowLabel: "7 days",
				recordedAt: now - MINUTE,
				resetsAt,
			}),
		]);
		insertMessageStats([
			message("priced-codex", {
				provider: "openai-codex",
				timestamp: windowStart + MINUTE,
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
				},
			}),
			message("unpriced-codex", {
				provider: "openai-codex",
				timestamp: windowStart + 2 * MINUTE,
				costUnpriced: true,
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			}),
		]);
		currentDb()?.query("UPDATE messages SET cost_unpriced = 1 WHERE entry_id = ?").run("unpriced-codex");
		expect(await getProviderWeeklyValueStats()).toMatchObject({
			status: "current",
			apiEquivalentSpent: 1,
			unpricedRequests: 1,
			estimatedRemaining: null,
		});
	});
});

describe("getProviderDashboardStats", () => {
	it("serves weekly estimates across the supported HTTP ranges, excluding 5h", async () => {
		const now = Date.now();
		const day = 24 * 60 * MINUTE;
		const weekly = (daysAgo: number, usedFraction: number, resetAt: number) =>
			snapshot(0, usedFraction, {
				recordedAt: now - daysAgo * day,
				limitId: "openai-codex:primary",
				label: "Codex 7 Day",
				windowLabel: "7 Day",
				resetsAt: resetAt,
			});
		createAgentDb([
			weekly(400, 0.4, now - 399 * day),
			weekly(399, 0.3, now - 366 * day),
			weekly(366, 0.5, now - 364 * day),
			weekly(364, 0.2, now - 91 * day),
			weekly(91, 0.2, now - 89 * day),
			weekly(89, 0.4, now - 31 * day),
			weekly(31, 0.2, now - 29 * day),
			weekly(29, 0.4, now - 7 * day),
			weekly(7, 0, now - 6 * day),
			weekly(5, 0.3, now - 4 * day),
			weekly(1, 0.5, now + 6 * day),
			weekly(0.5, 0.5, now + 6 * day),
			snapshot(8, 0.88, {
				recordedAt: now - 8 * day,
				accountKey: "acct-baseline-only",
				limitId: "openai-codex:secondary",
				label: "Codex 7 Day",
				windowLabel: "7 Day",
				resetsAt: now - 2 * day,
			}),
			snapshot(5, 0.5, {
				recordedAt: now - 5 * day,
				limitId: "openai-codex:primary",
				label: "Codex 5 Hour",
				windowLabel: "5 Hour",
				resetsAt: now - 5 * day + 5 * 60 * MINUTE,
			}),
			snapshot(7, 0.9, {
				recordedAt: now - day,
				limitId: "openai-codex:primary",
				label: "Codex 5 Hour",
				windowLabel: "5 Hour",
				resetsAt: now + 5 * MINUTE,
			}),
		]);

		const server = await startServer(0, "127.0.0.1");
		try {
			for (const { range, days, consumed, cycles } of [
				{ range: "7d", days: 7, consumed: 0.8, cycles: 2 },
				{ range: "30d", days: 30, consumed: 1.2, cycles: 4 },
				{ range: "90d", days: 90, consumed: 1.8, cycles: 6 },
				{ range: "365d", days: 365, consumed: 2.2, cycles: 8 },
				{ range: "all", days: 399.5, consumed: 3, cycles: 10 },
				{ range: "123d", days: 1, consumed: 0, cycles: 0 }, // Unrecognized ranges fall back to 24h.
			] as const) {
				const response = await fetch(
					`http://${server.hostname}:${server.port}/api/stats/provider-windows?range=${range}&provider=prov-a`,
				);
				expect(response.status).toBe(200);
				const selected = (await response.json()) as ProviderWindowStats;
				const weeklySeries = selected.usageSeries.find(series => series.weeklyQuota === true);
				expect(weeklySeries?.resetUsage).toMatchObject({
					consumed: expect.closeTo(consumed, 10),
					perDay: expect.closeTo(consumed / days, 10),
					utilization: expect.closeTo(consumed / (days / 7), 10),
					days,
					cycles,
				});
				if (range === "7d") {
					const baselineOnly = selected.usageSeries.find(series => series.accountKey === "acct-baseline-only");
					expect(baselineOnly?.resetUsage).toMatchObject({
						consumed: 0,
						unusedAtResets: expect.closeTo(0.12, 10),
						cycles: 1,
						days: 7,
					});
					expect(baselineOnly?.points).toEqual([]);
					const fiveHour = selected.usageSeries.find(series => series.windowLabel.includes("5 Hour"));
					expect(fiveHour).toBeDefined();
					expect(fiveHour?.weeklyQuota).toBeUndefined();
					expect(fiveHour?.resetUsage).toBeUndefined();
				}
			}
		} finally {
			server.stop();
		}
	});

	it("aggregates per-provider totals, hourly burn, and window insights end to end", async () => {
		await initDb();
		insertMessageStats([
			message("a1", {}),
			message("a2", { timestamp: T0 + MINUTE, stopReason: "error" }),
			message("b1", {
				provider: "prov-b",
				model: "model-y",
				timestamp: T0 + 2 * MINUTE,
				usage: {
					input: 100,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150,
					cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
				},
			}),
		]);
		createAgentDb([snapshot(0, 0.1), snapshot(1, 0.6)]);

		const stats = await getProviderDashboardStats("all");
		expect(stats.providers.map(p => p.provider)).toEqual(["prov-a", "prov-b"]);
		expect(stats.providers[0]).toMatchObject({ totalRequests: 2, failedRequests: 1, totalTokens: 2000, models: 1 });

		// All prov-a messages land in one hour bucket. Bun test pins JS `Date` to UTC while SQLite 'localtime' uses
		// the OS timezone, so assert the grouping/summing contract rather than a specific hour value.
		const provAHours = stats.hourly.filter(p => p.provider === "prov-a");
		expect(provAHours).toEqual([
			expect.objectContaining({ hour: expect.any(Number), totalTokens: 2000, outputTokens: 600, requests: 2 }),
		]);
		expect(provAHours[0].hour).toBeGreaterThanOrEqual(0);
		expect(provAHours[0].hour).toBeLessThan(24);
		expect(stats.series.some(p => p.provider === "prov-b" && p.totalTokens === 150)).toBe(true);

		const windows = await getProviderWindowStats("all", "prov-a");
		// prov-a burned 2000 tokens over 0.5 windows → 4000 tokens per window.
		expect(windows.windowInsights).toEqual([
			expect.objectContaining({ fractionConsumed: expect.closeTo(0.5, 10), estTokensPerWindow: 4000 }),
		]);
		expect(windows.usageSeries.map(s => s.accountLabel)).toEqual(["acct-1"]);
		// Series are only shipped for the requested provider.
		expect((await getProviderWindowStats("all", "prov-b")).usageSeries).toEqual([]);
	});
});
