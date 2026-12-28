import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageHistoryEntry } from "@oh-my-pi/pi-ai/usage";
import { computeResetUsageEstimates, resetUsageHistoryKey } from "../src/usage-history";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-06-12T10:00:00Z");

function entry(overrides: Partial<UsageHistoryEntry>): UsageHistoryEntry {
	return {
		recordedAt: T0,
		provider: "openai-codex",
		accountKey: "oauth|account:account-1",
		limitId: "codex:weekly",
		label: "Weekly",
		windowLabel: "7 Day",
		usedFraction: 0.1,
		status: "ok",
		resetsAt: T0 + 7 * DAY,
		...overrides,
	};
}

describe("SQLite usage history hourly coalescing", () => {
	let directory: string;
	let databasePath: string;
	let store: SqliteAuthCredentialStore;

	beforeEach(() => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-usage-history-"));
		databasePath = path.join(directory, "usage.sqlite");
		store = new SqliteAuthCredentialStore(new Database(databasePath));
	});

	afterEach(() => {
		store.close();
		fs.rmSync(directory, { recursive: true, force: true });
	});

	it("keeps samples across an early manual reset and coalesces later same-cycle polls", () => {
		const since = T0 - 2 * DAY;
		const now = since + 7 * DAY;
		const beforeReset = entry({
			recordedAt: T0 + 10 * 60_000,
			usedFraction: 0.88,
			resetsAt: now,
		});
		const afterReset = entry({
			recordedAt: T0 + 40 * 60_000,
			usedFraction: 0.38,
			resetsAt: T0 + 40 * 60_000 + 7 * DAY,
		});
		const laterSameCycle = entry({
			recordedAt: T0 + 50 * 60_000,
			usedFraction: 0.42,
			resetsAt: afterReset.resetsAt,
		});

		store.recordUsageSnapshots([
			entry({ recordedAt: since - HOUR, usedFraction: 0.92, resetsAt: since }),
			beforeReset,
			afterReset,
		]);
		const key = resetUsageHistoryKey(beforeReset.provider, beforeReset.accountKey, beforeReset.limitId);
		expect(computeResetUsageEstimates(store.listUsageHistory(), since, now, 7).get(key)).toMatchObject({
			perDay: expect.closeTo(0.18, 10),
			utilization: expect.closeTo(1.26, 10),
			unusedAtResets: expect.closeTo(0.12, 10),
			cycles: 1,
		});

		store.recordUsageSnapshots([laterSameCycle]);
		const rows = store.listUsageHistory({ sinceMs: T0 });
		expect(rows).toHaveLength(2);
		expect(rows.map(row => row.usedFraction)).toEqual([0.88, 0.42]);
		expect(rows.map(row => row.recordedAt)).toEqual([beforeReset.recordedAt, laterSameCycle.recordedAt]);
		expect(rows[0]?.resetsAt).toBe(beforeReset.resetsAt);
		expect(rows[1]?.resetsAt).toBe(laterSameCycle.resetsAt);

		store.setCache("usage:expired-test", "{}", Math.floor(Date.now() / 1000) - 1);
		store.cleanExpiredCache();
		expect(store.getCache("usage:expired-test", { includeExpired: true })).toBeNull();
		expect(store.listUsageHistory({ sinceMs: T0 })).toHaveLength(2);

		store.close();
		store = new SqliteAuthCredentialStore(new Database(databasePath));
		expect(store.listUsageHistory({ sinceMs: T0 }).map(row => row.usedFraction)).toEqual([0.88, 0.42]);
	});

	it("also retains a sample after a scheduled reset in the same hour", () => {
		store.recordUsageSnapshots([
			entry({ recordedAt: T0 + 10 * 60_000, usedFraction: 0.88, resetsAt: T0 + 25 * 60_000 }),
			entry({ recordedAt: T0 + 40 * 60_000, usedFraction: 0.38, resetsAt: T0 + 7 * DAY }),
		]);

		expect(store.listUsageHistory().map(row => row.usedFraction)).toEqual([0.88, 0.38]);
	});

	it("still coalesces ordinary same-hour polls despite small reset-time drift", () => {
		const baseReset = T0 + 7 * DAY;
		store.recordUsageSnapshots([
			entry({ recordedAt: T0 + 5 * 60_000, usedFraction: 0.5, resetsAt: baseReset }),
			entry({ recordedAt: T0 + 25 * 60_000, usedFraction: 0.48, resetsAt: baseReset + 5 * 60_000 }),
			entry({ recordedAt: T0 + 55 * 60_000, usedFraction: 0.49, resetsAt: baseReset + 10 * 60_000 }),
		]);

		const rows = store.listUsageHistory();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.recordedAt).toBe(T0 + 55 * 60_000);
		expect(rows[0]?.usedFraction).toBe(0.49);
	});
});
