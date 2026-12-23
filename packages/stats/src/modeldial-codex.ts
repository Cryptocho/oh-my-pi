import { isRecord } from "@oh-my-pi/pi-utils";
import type { CodexFullRatePoint, CodexFullRateStats } from "./shared-types";
import { getProviderRequestTimestamps, initDb } from "./db";

const DAY_MS = 24 * 60 * 60_000;
const MODELDIAL_REFRESH_MS = 15 * 60_000;
const MODELDIAL_SUMMARY_URL = "https://modeldial.com/api/status/summary";

interface HourlySample {
	hourStart: number;
	hourEnd: number;
	rate: number;
}

let summaryCache: { fetchedAt: number; summary: Promise<unknown | null> } | undefined;

function validHourlySamples(payload: unknown): HourlySample[] | null {
	if (!isRecord(payload) || !isRecord(payload.fingerprintSignal)) return null;
	const signal = payload.fingerprintSignal;
	if (signal.stale !== false || !isRecord(signal.products)) return null;
	const codex = signal.products.codex;
	if (!isRecord(codex) || !Array.isArray(codex.hourly24h)) return null;

	const samples: HourlySample[] = [];
	for (const value of codex.hourly24h) {
		if (!isRecord(value) || value.hasEnoughSamples !== true || value.rollingStatus === "insufficient") continue;
		const { hourStart, hourEnd, rate } = value;
		if (
			typeof hourStart !== "number" ||
			!Number.isSafeInteger(hourStart) ||
			hourStart < 0 ||
			typeof hourEnd !== "number" ||
			!Number.isSafeInteger(hourEnd) ||
			hourEnd <= 0 ||
			hourStart >= hourEnd ||
			typeof rate !== "number" ||
			!Number.isFinite(rate) ||
			rate < 0 ||
			rate > 1
		) {
			continue;
		}
		samples.push({ hourStart, hourEnd, rate });
	}
	return samples.sort((a, b) => a.hourStart - b.hourStart || a.hourEnd - b.hourEnd);
}

function getModelDialSummary(): Promise<unknown | null> {
	const now = Date.now();
	if (summaryCache && now - summaryCache.fetchedAt < MODELDIAL_REFRESH_MS) return summaryCache.summary;

	const summary = fetch(MODELDIAL_SUMMARY_URL, {
		signal: AbortSignal.timeout(2_000),
	})
		.then(async response => {
			if (!response.ok) return null;
			return (await response.json()) as unknown;
		})
		.catch(() => null);

	// Cache failures too, avoiding repeated network requests while ModelDial is down.
	summaryCache = { fetchedAt: now, summary };
	return summary;
}

function buildStats(
	payload: unknown | null,
	requestTimestamps: readonly number[],
	windowStart: number,
	windowEnd: number,
): CodexFullRateStats {
	const totalRequests = requestTimestamps.filter(
		timestamp => timestamp >= windowStart && timestamp < windowEnd,
	).length;
	const parsed = payload === null ? null : validHourlySamples(payload);
	if (parsed === null) {
		return {
			status: "offline",
			windowStart,
			windowEnd,
			points: [],
			totalRequests,
			matchedRequests: 0,
			averageFullRate: null,
		};
	}

	const startSec = windowStart / 1000;
	const endSec = windowEnd / 1000;
	const samples = parsed.filter(sample => sample.hourEnd > startSec && sample.hourStart < endSec);
	if (samples.length === 0) {
		return {
			status: "insufficient",
			windowStart,
			windowEnd,
			points: [],
			totalRequests,
			matchedRequests: 0,
			averageFullRate: null,
		};
	}

	const requestCounts = samples.map(() => 0);
	let fullRateTotal = 0;
	let matchedRequests = 0;
	for (const timestamp of requestTimestamps) {
		if (!Number.isFinite(timestamp) || timestamp < windowStart || timestamp >= windowEnd) continue;
		const requestSec = timestamp / 1000;
		let match = -1;
		for (let index = 0; index < samples.length; index++) {
			const sample = samples[index];
			if (
				requestSec >= sample.hourStart &&
				requestSec < sample.hourEnd &&
				(match < 0 ||
					sample.hourStart > samples[match].hourStart ||
					(sample.hourStart === samples[match].hourStart && sample.hourEnd > samples[match].hourEnd))
			) {
				match = index;
			}
		}
		if (match < 0) continue;
		const fullRate = 100 * (1 - samples[match].rate);
		requestCounts[match]++;
		matchedRequests++;
		fullRateTotal += fullRate;
	}

	const points: CodexFullRatePoint[] = samples.map((sample, index) => ({
		hourStart: sample.hourStart,
		hourEnd: sample.hourEnd,
		fullRate: 100 * (1 - sample.rate),
		localRequests: requestCounts[index],
	}));
	return {
		status: "available",
		windowStart,
		windowEnd,
		points,
		totalRequests,
		matchedRequests,
		averageFullRate: matchedRequests === 0 ? null : fullRateTotal / matchedRequests,
	};
}

/** Rolling 24-hour Codex full-rate signal, weighted only by matched local requests. */
export async function getCodexFullRateStats(): Promise<CodexFullRateStats> {
	await initDb();
	const windowEnd = Date.now();
	const windowStart = windowEnd - DAY_MS;
	const requestTimestamps = getProviderRequestTimestamps("openai-codex", windowStart, windowEnd);
	return buildStats(await getModelDialSummary(), requestTimestamps, windowStart, windowEnd);
}

/** Pure transform for contract tests of interval matching, rolling windows, and source validity. */
export function buildCodexFullRateStats(
	payload: unknown | null,
	requestTimestamps: readonly number[],
	windowEnd: number,
): CodexFullRateStats {
	return buildStats(payload, requestTimestamps, windowEnd - DAY_MS, windowEnd);
}
