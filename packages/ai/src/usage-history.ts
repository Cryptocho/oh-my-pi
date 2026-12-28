/** One weekly window's usage over a selected observation span. */
export interface ResetUsageEstimate {
	/** Total weekly-quota equivalents consumed during the span (C). */
	consumed: number;
	/** Weekly-quota equivalents consumed per day: C / days. */
	perDay: number;
	/** Utilization against the time-proportional weekly allowance: C / (days / 7); deliberately uncapped. */
	utilization: number;
	/** Sum of unused weekly-quota fractions forfeited at observed resets; not 1 - utilization. */
	unusedAtResets: number;
	/** Reset boundaries observed in the selected span. */
	cycles: number;
	/** Selected span in days, or actual observed duration for `all`. */
	days: number;
}

/** History ranges exposed by quota-usage surfaces. */
export type ResetUsageRange = "7d" | "30d" | "90d" | "365d" | "all";

/** Estimates keyed by requested history range; missing keys have insufficient observations. */
export type ResetUsageByRange = Partial<Record<ResetUsageRange, ResetUsageEstimate>>;

export const RESET_USAGE_RANGES: readonly ResetUsageRange[] = ["7d", "30d", "90d", "365d", "all"];

/** Minimal persisted history fields used to identify and summarize reset cycles. */
export interface ResetUsageSnapshot {
	recordedAt: number;
	provider: string;
	accountKey: string;
	limitId: string;
	usedFraction?: number | null;
	resetsAt?: number | null;
	windowId?: string | null;
	windowDurationMs?: number | null;
	windowLabel?: string | null;
}

interface ResetCyclePoint {
	recordedAt: number;
	usedFraction: number | undefined;
	resetsAt: number | undefined;
}

type ResetObservation = Pick<ResetUsageSnapshot, "recordedAt" | "resetsAt" | "usedFraction">;

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** A drop smaller than this is sampling jitter, not evidence of an early reset. */
const RESET_DROP_THRESHOLD = 0.05;
const WEEKLY_WINDOW_IDS: Record<string, true> = { "7d": true, week: true, weekly: true };
/** Legacy history stored only the provider's canonical seven-day display label. */
const LEGACY_WEEKLY_LABELS: Record<string, true> = {
	"7 day": true,
	"7 days": true,
	"7d": true,
	week: true,
	weekly: true,
};

/** Stable map key for one provider, account, and limit/window series. */
export function resetUsageHistoryKey(
	provider: string,
	accountKey: string,
	limitId: string,
	windowLabel?: string | null,
): string {
	return JSON.stringify([provider, accountKey, usageLimitWindowSeriesId(limitId, windowLabel)]);
}

/** Normalize positional primary/secondary ids by the stable per-window label, as Stats history already does. */
export function usageLimitWindowSeriesId(limitId: string, windowLabel?: string | null): string {
	const positionalSlot = /:(?:primary|secondary)$/;
	if (!windowLabel || !positionalSlot.test(limitId)) return limitId;
	return `${limitId.replace(positionalSlot, "")}:${windowLabel}`;
}

/** Classify a weekly window from stable identity; exact legacy labels are a fallback for old history rows. */
export function isWeeklyUsageWindow(
	windowId?: string | null,
	durationMs?: number | null,
	legacyWindowLabel?: string | null,
): boolean {
	if (durationMs !== undefined && durationMs !== null) return durationMs === WEEK_MS;
	if (windowId) return WEEKLY_WINDOW_IDS[windowId.trim().toLowerCase()] === true;
	return Boolean(legacyWindowLabel && LEGACY_WEEKLY_LABELS[legacyWindowLabel.trim().toLowerCase()] === true);
}

/** Find a scheduled or early reset between observations without assuming a reset from a usage drop alone. */
export function usageResetBetween(
	previous: ResetObservation,
	current: ResetObservation,
	lastValidFraction: number | null | undefined,
): number | undefined {
	const previousReset = previous.resetsAt;
	if (previousReset == null || !(previousReset > previous.recordedAt)) return undefined;
	if (current.recordedAt >= previousReset) return previousReset;

	const currentReset = current.resetsAt;
	const currentFraction = finiteOrUndefined(current.usedFraction);
	const previousFraction = finiteOrUndefined(lastValidFraction);
	if (
		currentReset != null &&
		currentReset > current.recordedAt &&
		currentReset > previousReset &&
		currentFraction !== undefined &&
		previousFraction !== undefined &&
		previousFraction - safeUsedFraction(currentFraction) > RESET_DROP_THRESHOLD
	) {
		return current.recordedAt;
	}
	return undefined;
}

/** Estimate weekly-quota consumption for one account/window within a selected period. */
export function computeResetUsageEstimates(
	snapshots: readonly ResetUsageSnapshot[],
	sinceMs: number,
	nowMs: number,
	periodDays?: number,
): Map<string, ResetUsageEstimate> {
	const grouped = new Map<string, ResetCyclePoint[]>();
	for (const snapshot of snapshots) {
		if (
			!Number.isFinite(snapshot.recordedAt) ||
			snapshot.recordedAt > nowMs ||
			!isWeeklyUsageWindow(snapshot.windowId, snapshot.windowDurationMs, snapshot.windowLabel)
		) {
			continue;
		}
		const key = resetUsageHistoryKey(snapshot.provider, snapshot.accountKey, snapshot.limitId, snapshot.windowLabel);
		let points = grouped.get(key);
		if (!points) grouped.set(key, (points = []));
		points.push({
			recordedAt: snapshot.recordedAt,
			usedFraction: finiteOrUndefined(snapshot.usedFraction),
			resetsAt: finiteOrUndefined(snapshot.resetsAt),
		});
	}

	const estimates = new Map<string, ResetUsageEstimate>();
	for (const [key, points] of grouped) {
		points.sort((a, b) => a.recordedAt - b.recordedAt);
		const validPoints = points.filter(point => point.usedFraction !== undefined);
		if (validPoints.length === 0) continue;

		const allHistory = periodDays === undefined;
		let baseline = allHistory ? validPoints[0] : validPoints.filter(point => point.recordedAt <= sinceMs).at(-1);
		const knownResetAtCutoff =
			!allHistory &&
			baseline !== undefined &&
			baseline.recordedAt < sinceMs &&
			baseline.resetsAt === sinceMs &&
			!validPoints.some(point => point.recordedAt === sinceMs);
		const earlierBaseline = baseline;
		const earlierBaselineResetInRange = earlierBaseline
			? points.some(
					point =>
						point.recordedAt >= earlierBaseline.recordedAt &&
						point.recordedAt <= sinceMs &&
						point.resetsAt !== undefined &&
						point.resetsAt > point.recordedAt &&
						point.resetsAt <= sinceMs,
				)
			: false;
		const usableEarlierBaseline = baseline !== undefined && !earlierBaselineResetInRange;
		if (knownResetAtCutoff) {
			baseline = { recordedAt: sinceMs, usedFraction: 0, resetsAt: undefined };
		} else if (!allHistory && !usableEarlierBaseline) {
			baseline = validPoints.find(point => point.recordedAt > sinceMs);
		}
		if (!baseline) continue;

		const firstRangePoint = points.findIndex(point => point.recordedAt > sinceMs);
		const baselineIndex = knownResetAtCutoff
			? firstRangePoint === -1
				? points.length - 1
				: firstRangePoint - 1
			: points.indexOf(baseline);
		let previousPoint = baseline;
		let lastValidFraction: number | undefined = safeUsedFraction(baseline.usedFraction);
		let cyclePeakFraction: number | undefined = lastValidFraction;
		let consumed = 0;
		let unusedAtResets = 0;
		let cycles = 0;
		let sawInRangeUsage = false;
		let finalResetAt: number | undefined;
		let latestObservedAt = baseline.recordedAt;

		for (const point of points.slice(baselineIndex + 1)) {
			if (point.recordedAt <= sinceMs) {
				previousPoint = point;
				continue;
			}
			const resetAt = usageResetBetween(previousPoint, point, lastValidFraction);
			if (resetAt !== undefined) {
				if (lastValidFraction !== undefined) {
					unusedAtResets += Math.max(0, 1 - lastValidFraction);
					cycles++;
					finalResetAt = resetAt;
				}
				if (point.usedFraction !== undefined) {
					const nextFraction = safeUsedFraction(point.usedFraction);
					consumed += nextFraction;
					lastValidFraction = nextFraction;
					cyclePeakFraction = nextFraction;
					sawInRangeUsage = true;
					latestObservedAt = Math.max(latestObservedAt, point.recordedAt);
				} else {
					lastValidFraction = undefined;
					cyclePeakFraction = undefined;
				}
			} else if (point.usedFraction !== undefined) {
				const currentFraction = safeUsedFraction(point.usedFraction);
				if (cyclePeakFraction === undefined) {
					consumed += currentFraction;
					cyclePeakFraction = currentFraction;
				} else if (currentFraction > cyclePeakFraction) {
					consumed += currentFraction - cyclePeakFraction;
					cyclePeakFraction = currentFraction;
				}
				lastValidFraction = currentFraction;
				sawInRangeUsage = true;
				latestObservedAt = Math.max(latestObservedAt, point.recordedAt);
			}
			previousPoint = point;
		}

		if (
			previousPoint.resetsAt !== undefined &&
			previousPoint.resetsAt > previousPoint.recordedAt &&
			previousPoint.resetsAt <= nowMs &&
			previousPoint.resetsAt >= sinceMs &&
			lastValidFraction !== undefined
		) {
			unusedAtResets += Math.max(0, 1 - lastValidFraction);
			cycles++;
			finalResetAt = previousPoint.resetsAt;
		}

		if (!sawInRangeUsage && cycles === 0) continue;
		const days =
			periodDays ?? (Math.max(latestObservedAt, finalResetAt ?? latestObservedAt) - baseline.recordedAt) / DAY_MS;
		if (!Number.isFinite(days) || days <= 0) continue;
		estimates.set(key, {
			consumed,
			perDay: consumed / days,
			utilization: consumed / (days / 7),
			unusedAtResets,
			cycles,
			days,
		});
	}
	return estimates;
}

/** Compute all supported ranges from one already-read history snapshot set. */
export function computeResetUsageByRange(
	snapshots: readonly ResetUsageSnapshot[],
	nowMs: number,
): Map<string, ResetUsageByRange> {
	const byKey = new Map<string, ResetUsageByRange>();
	for (const range of RESET_USAGE_RANGES) {
		const periodDays = range === "all" ? undefined : { "7d": 7, "30d": 30, "90d": 90, "365d": 365 }[range];
		const sinceMs = periodDays === undefined ? 0 : nowMs - periodDays * DAY_MS;
		for (const [key, estimate] of computeResetUsageEstimates(snapshots, sinceMs, nowMs, periodDays)) {
			const estimates = byKey.get(key) ?? {};
			estimates[range] = estimate;
			byKey.set(key, estimates);
		}
	}
	return byKey;
}

function finiteOrUndefined(value: number | null | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function safeUsedFraction(value: number | undefined): number {
	return Math.max(0, value ?? 0);
}
