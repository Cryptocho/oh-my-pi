import { describe, expect, it } from "bun:test";
import { hourlyQuotaConsumption } from "../src/client/data/hourly-quota";
import type { UsageWindowPoint } from "../src/shared-types";

const HOUR = 60 * 60_000;

function point(timestamp: number, usedFraction: number | null, resetsAt: number | null = null): UsageWindowPoint {
	return { timestamp, usedFraction, exhausted: false, resetsAt };
}

describe("hourly quota consumption", () => {
	it("reports the observed increase between adjacent hourly snapshots", () => {
		const result = hourlyQuotaConsumption([point(0, 0.12, 7 * 24 * HOUR), point(HOUR, 0.195, 7 * 24 * HOUR)]);

		expect(result[0].consumedFraction).toBeNull();
		expect(result[1].consumedFraction).toBeCloseTo(0.075);
		expect(result[1]).toMatchObject({ previousTimestamp: 0, reset: false });
	});

	it("does not distribute multi-hour gaps into invented hourly values", () => {
		const result = hourlyQuotaConsumption([point(0, 0.12, 7 * 24 * HOUR), point(2 * HOUR, 0.195, 7 * 24 * HOUR)]);

		expect(result.map(item => item.consumedFraction)).toEqual([null, null]);
	});

	it("counts post-reset usage from the new quota cycle", () => {
		const resetAt = HOUR;
		const result = hourlyQuotaConsumption([
			point(0, 0.82, resetAt),
			point(80 * 60_000, 0.09, resetAt + 7 * 24 * HOUR),
		]);

		expect(result[1]).toMatchObject({ consumedFraction: 0.09, reset: true });
	});

	it("keeps valid zero-use intervals distinct from missing observations", () => {
		const result = hourlyQuotaConsumption([point(0, 0.12, 7 * 24 * HOUR), point(HOUR, 0.12, 7 * 24 * HOUR)]);

		expect(result[1].consumedFraction).toBe(0);
	});
});
