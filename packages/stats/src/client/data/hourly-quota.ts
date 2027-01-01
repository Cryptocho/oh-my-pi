import { usageResetBetween } from "@oh-my-pi/pi-ai/usage-history";
import type { UsageWindowPoint } from "../../shared-types";

const MAX_HOURLY_SAMPLE_GAP_MS = 90 * 60_000;

export interface HourlyQuotaConsumptionPoint {
	timestamp: number;
	previousTimestamp: number | null;
	consumedFraction: number | null;
	reset: boolean;
}

/**
 * Quota snapshots are stored at most once per hour, with extra snapshots when
 * a reset is observed. Only report deltas between nearby observed snapshots:
 * gaps are unknown, not evenly distributed or interpolated.
 */
export function hourlyQuotaConsumption(points: readonly UsageWindowPoint[]): HourlyQuotaConsumptionPoint[] {
	return points.map((current, index) => {
		const previous = points[index - 1];
		if (
			!previous ||
			previous.usedFraction === null ||
			current.usedFraction === null ||
			!Number.isFinite(previous.usedFraction) ||
			!Number.isFinite(current.usedFraction) ||
			current.timestamp <= previous.timestamp ||
			current.timestamp - previous.timestamp > MAX_HOURLY_SAMPLE_GAP_MS
		) {
			return {
				timestamp: current.timestamp,
				previousTimestamp: previous?.timestamp ?? null,
				consumedFraction: null,
				reset: false,
			};
		}

		const resetAt = usageResetBetween(
			{
				recordedAt: previous.timestamp,
				usedFraction: previous.usedFraction,
				resetsAt: previous.resetsAt,
			},
			{
				recordedAt: current.timestamp,
				usedFraction: current.usedFraction,
				resetsAt: current.resetsAt,
			},
			previous.usedFraction,
		);
		return {
			timestamp: current.timestamp,
			previousTimestamp: previous.timestamp,
			consumedFraction:
				resetAt === undefined
					? Math.max(0, current.usedFraction - previous.usedFraction)
					: Math.max(0, current.usedFraction),
			reset: resetAt !== undefined,
		};
	});
}
