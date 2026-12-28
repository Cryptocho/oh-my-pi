import { describe, expect, test } from "bun:test";
import {
	computeResetUsageByRange,
	computeResetUsageEstimates,
	isWeeklyUsageWindow,
	resetUsageHistoryKey,
	type ResetUsageSnapshot,
} from "../src/usage-history";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const NOW = Date.UTC(2026, 11, 28, 12);

function point(
	at: number,
	usedFraction: number | null,
	resetsAt: number | null,
	overrides: Partial<ResetUsageSnapshot> = {},
): ResetUsageSnapshot {
	return {
		recordedAt: at,
		provider: "provider-a",
		accountKey: "account-a",
		limitId: "weekly",
		windowId: "7d",
		windowLabel: "7 Day",
		usedFraction,
		resetsAt,
		...overrides,
	};
}

describe("weekly reset usage estimates", () => {
	test("counts active-window increments and an identifiable early reset without extending the denominator", () => {
		const start = NOW - WEEK;
		const snapshots = [
			point(start, 0, start + 5 * DAY),
			point(start + 2 * DAY, 0.88, start + 5 * DAY),
			point(start + 3 * DAY, 0.38, start + 12 * DAY),
		];
		const estimate = computeResetUsageEstimates(snapshots, start, NOW, 7).get(
			resetUsageHistoryKey("provider-a", "account-a", "weekly"),
		);

		expect(estimate).toMatchObject({
			consumed: expect.closeTo(1.26, 10),
			perDay: expect.closeTo(0.18, 10),
			utilization: expect.closeTo(1.26, 10),
			unusedAtResets: expect.closeTo(0.12, 10),
			cycles: 1,
			days: 7,
		});
	});

	test("counts an expired final scheduled reset from the last valid pre-reset sample", () => {
		const start = NOW - WEEK;
		const snapshots = [point(start, 0, NOW), point(start + 6 * DAY, 0.88, NOW)];
		const estimate = computeResetUsageEstimates(snapshots, start, NOW, 7).get(
			resetUsageHistoryKey("provider-a", "account-a", "weekly"),
		);

		expect(estimate).toMatchObject({
			consumed: expect.closeTo(0.88, 10),
			perDay: expect.closeTo(0.88 / 7, 10),
			utilization: expect.closeTo(0.88, 10),
			unusedAtResets: expect.closeTo(0.12, 10),
			cycles: 1,
			days: 7,
		});
	});

	test("uses a first in-range snapshot as baseline when earlier history is unavailable", () => {
		const start = NOW - 30 * DAY;
		const snapshots = [point(NOW - 20 * DAY, 0.5, NOW + 5 * DAY), point(NOW - 10 * DAY, 0.6, NOW + 5 * DAY)];
		const estimate = computeResetUsageEstimates(snapshots, start, NOW, 30).get(
			resetUsageHistoryKey("provider-a", "account-a", "weekly"),
		);

		expect(estimate).toMatchObject({
			consumed: expect.closeTo(0.1, 10),
			perDay: expect.closeTo(0.1 / 30, 10),
			utilization: expect.closeTo(0.1 / (30 / 7), 10),
			unusedAtResets: 0,
			cycles: 0,
			days: 30,
		});
	});

	test("does not count the starting balance or double-count a correction rebound", () => {
		const start = NOW - WEEK;
		const snapshots = [
			point(start, 0.5, NOW + DAY),
			point(start + 2 * DAY, 0.4, NOW + DAY),
			point(start + 3 * DAY, 0.5, NOW + DAY),
		];
		const estimate = computeResetUsageEstimates(snapshots, start, NOW, 7).get(
			resetUsageHistoryKey("provider-a", "account-a", "weekly"),
		);

		expect(estimate).toMatchObject({ consumed: 0, perDay: 0, utilization: 0, unusedAtResets: 0, cycles: 0, days: 7 });
	});

	test("counts one known reset through a gap and does not repeat a stale reset timestamp", () => {
		const start = NOW - WEEK;
		const snapshots = [
			point(start, 0, start + DAY),
			point(start + 3 * DAY, 0.2, start + DAY),
			point(start + 4 * DAY, 0.3, start + DAY),
		];
		const estimate = computeResetUsageEstimates(snapshots, start, NOW, 7).get(
			resetUsageHistoryKey("provider-a", "account-a", "weekly"),
		);

		expect(estimate).toMatchObject({
			consumed: expect.closeTo(0.3, 10),
			unusedAtResets: 1,
			cycles: 1,
			days: 7,
		});
	});

	test("falls back to the first in-range baseline at an exact cutoff reset", () => {
		const start = NOW - WEEK;
		const snapshots = [
			point(start - DAY, 0.9, start - HOUR),
			point(start + DAY, 0.1, start + 8 * DAY),
			point(start + 6 * DAY, 0.4, start + 8 * DAY),
		];
		const estimate = computeResetUsageEstimates(snapshots, start, NOW, 7).get(
			resetUsageHistoryKey("provider-a", "account-a", "weekly"),
		);

		expect(estimate).toMatchObject({
			consumed: expect.closeTo(0.3, 10),
			unusedAtResets: 0,
			cycles: 0,
			days: 7,
		});
	});

	test("starts a known reset-at-cutoff cycle at zero without charging pre-range loss", () => {
		const start = NOW - WEEK;
		const snapshots = [
			point(start - HOUR, 0.88, start),
			point(start + 2 * DAY, 0.88, start + 5 * DAY),
			point(start + 3 * DAY, 0.38, start + 12 * DAY),
		];
		const estimate = computeResetUsageEstimates(snapshots, start, NOW, 7).get(
			resetUsageHistoryKey("provider-a", "account-a", "weekly"),
		);

		expect(estimate).toMatchObject({
			consumed: expect.closeTo(1.26, 10),
			perDay: expect.closeTo(0.18, 10),
			utilization: expect.closeTo(1.26, 10),
			unusedAtResets: expect.closeTo(0.12, 10),
			cycles: 1,
			days: 7,
		});
	});

	test("does not invent a usage estimate without two observations or a known reset", () => {
		const start = NOW - WEEK;
		const estimate = computeResetUsageEstimates([point(start + DAY, 0.5, NOW + DAY)], start, NOW, 7);
		expect(estimate.size).toBe(0);
	});

	test("treats only stable or exact legacy weekly identities as weekly, never a 5h window", () => {
		expect(isWeeklyUsageWindow("7d")).toBe(true);
		expect(isWeeklyUsageWindow("week")).toBe(true);
		expect(isWeeklyUsageWindow(undefined, WEEK)).toBe(true);
		expect(isWeeklyUsageWindow("5h", 5 * HOUR, "7 Day")).toBe(false);
		expect(isWeeklyUsageWindow(undefined, undefined, "7 Day")).toBe(true);
		expect(isWeeklyUsageWindow(undefined, undefined, "5 Hour")).toBe(false);

		const start = NOW - WEEK;
		const snapshots = [
			point(start, 0, start + DAY, { limitId: "weekly" }),
			point(start + DAY, 0.4, NOW + DAY, { limitId: "weekly" }),
			point(start, 0, start + DAY, {
				limitId: "5h",
				windowId: "5h",
				windowLabel: "5 Hour",
				windowDurationMs: 5 * HOUR,
			}),
			point(start + DAY, 0.9, NOW + DAY, {
				limitId: "5h",
				windowId: "5h",
				windowLabel: "5 Hour",
				windowDurationMs: 5 * HOUR,
			}),
		];
		const estimates = computeResetUsageEstimates(snapshots, start, NOW, 7);
		expect(estimates.has(resetUsageHistoryKey("provider-a", "account-a", "weekly"))).toBe(true);
		expect(estimates.has(resetUsageHistoryKey("provider-a", "account-a", "5h"))).toBe(false);
	});

	test("keeps Codex weekly history across primary/secondary slots without including the 5h meter", () => {
		const start = NOW - WEEK;
		const snapshots = [
			point(start, 0, start + 5 * DAY, {
				limitId: "openai-codex:primary",
				windowId: null,
				windowLabel: "7 Day",
			}),
			point(start + 2 * DAY, 0.88, start + 5 * DAY, {
				limitId: "openai-codex:primary",
				windowId: null,
				windowLabel: "7 Day",
			}),
			point(start + 3 * DAY, 0.38, start + 12 * DAY, {
				limitId: "openai-codex:secondary",
				windowId: null,
				windowLabel: "7 Day",
			}),
			point(start + 4 * DAY, 0.5, start + 5 * DAY, {
				limitId: "openai-codex:primary",
				windowId: null,
				windowLabel: "5 Hour",
			}),
			point(start, 0, start + 5 * DAY, {
				limitId: "openai-codex:spark:primary",
				windowId: null,
				windowLabel: "7 Day",
			}),
			point(start + 2 * DAY, 0.5, start + 5 * DAY, {
				limitId: "openai-codex:spark:primary",
				windowId: null,
				windowLabel: "7 Day",
			}),
			point(start + 3 * DAY, 0.2, start + 12 * DAY, {
				limitId: "openai-codex:spark:secondary",
				windowId: null,
				windowLabel: "7 Day",
			}),
		];
		const estimates = computeResetUsageEstimates(snapshots, start, NOW, 7);

		expect(
			estimates.get(resetUsageHistoryKey("provider-a", "account-a", "openai-codex:primary", "7 Day")),
		).toMatchObject({
			consumed: expect.closeTo(1.26, 10),
			unusedAtResets: expect.closeTo(0.12, 10),
			cycles: 1,
		});
		expect(estimates.has(resetUsageHistoryKey("provider-a", "account-a", "openai-codex:primary", "5 Hour"))).toBe(
			false,
		);
		expect(
			estimates.get(resetUsageHistoryKey("provider-a", "account-a", "openai-codex:spark:primary", "7 Day"))
				?.consumed,
		).toBeCloseTo(0.7);
	});

	test("uses actual observed duration for all history and does not extrapolate reset gaps", () => {
		const snapshots = [
			point(NOW - 400 * DAY, 0.4, NOW - 399 * DAY),
			point(NOW - 399 * DAY, 0.3, NOW - 366 * DAY),
			point(NOW - 366 * DAY, 0.5, NOW - 364 * DAY),
			point(NOW - 364 * DAY, 0.2, NOW + DAY),
			point(NOW - DAY, 0.8, NOW + 6 * DAY),
		];
		const estimate = computeResetUsageEstimates(snapshots, 0, NOW).get(
			resetUsageHistoryKey("provider-a", "account-a", "weekly"),
		);

		expect(estimate).toMatchObject({
			consumed: expect.closeTo(1.6, 10),
			perDay: expect.closeTo(1.6 / 399, 10),
			utilization: expect.closeTo(1.6 / (399 / 7), 10),
			unusedAtResets: expect.closeTo(1.8, 10),
			cycles: 3,
			days: 399,
		});
	});

	test("computes 7d, 30d, 90d, 365d, and all from one history set", () => {
		const start = NOW - 400 * DAY;
		const snapshots = [point(start, 0.4, start + DAY), point(start + DAY, 0.2, NOW + DAY)];
		const estimates = computeResetUsageByRange(snapshots, NOW);
		const key = resetUsageHistoryKey("provider-a", "account-a", "weekly");
		expect(estimates.get(key)?.all?.cycles).toBe(1);
		expect(estimates.get(key)?.["365d"]).toBeUndefined();
	});
});
