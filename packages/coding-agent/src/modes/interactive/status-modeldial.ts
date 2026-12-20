import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentCacheDir, isRecord, withFileLock } from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../../utils/atomic-file";

export type ModelDialProduct = "codex" | "claude_code" | "gemini";

export interface ModelDialCurrentWindows {
	readonly fetchedAt: number;
	readonly rates: Partial<Record<ModelDialProduct, number>>;
	readonly rateFetchedAt: Partial<Record<ModelDialProduct, number>>;
}

/** ModelDial's public summary cache window. */
export const MODELDIAL_REFRESH_MS = 15 * 60_000;
/** Keep each product's last valid sample visible for at most an hour. */
export const MODELDIAL_RATE_MAX_AGE_MS = 60 * 60_000;

const MODELDIAL_TIMEOUT_MS = 2_000;
const MODELDIAL_SUMMARY_URL = "https://modeldial.com/api/status/summary";
const MODELDIAL_CACHE_PATH = "modeldial-status.json";
const MODELDIAL_PRODUCTS: readonly ModelDialProduct[] = ["codex", "claude_code", "gemini"];

/** ModelDial product for a known active subscription; API-key models stay out. */
export function modelDialProductForSubscription(
	provider: string | undefined,
	usingSubscription: boolean,
): ModelDialProduct | undefined {
	if (!usingSubscription) return undefined;
	switch (provider) {
		case "openai-codex":
			return "codex";
		case "anthropic":
			return "claude_code";
		case "google-ai-ultra":
			return "gemini";
		default:
			return undefined;
	}
}

/** Current ModelDial rate, only for a fresh, structurally valid window with sufficient samples. */
export function modelDialCurrentWindowRate(payload: unknown, product: ModelDialProduct): number | undefined {
	if (!isRecord(payload) || !isRecord(payload.fingerprintSignal)) return undefined;
	const fingerprintSignal = payload.fingerprintSignal;
	if (fingerprintSignal.stale !== false || !isRecord(fingerprintSignal.products)) return undefined;
	const productStatus = fingerprintSignal.products[product];
	if (!isRecord(productStatus) || !isRecord(productStatus.currentWindow)) return undefined;
	const currentWindow = productStatus.currentWindow;
	if (
		typeof currentWindow.status !== "string" ||
		currentWindow.status === "insufficient" ||
		(currentWindow.insufficientReason !== undefined && currentWindow.insufficientReason !== null)
	) {
		return undefined;
	}
	const rate = currentWindow.rate;
	return typeof rate === "number" && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : undefined;
}

function parseModelDialCache(value: unknown, now: number): ModelDialCurrentWindows | undefined {
	if (!isRecord(value) || !isRecord(value.rates)) return undefined;
	const fetchedAt = value.fetchedAt;
	if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt) || fetchedAt <= 0) return undefined;
	const rates: Partial<Record<ModelDialProduct, number>> = {};
	const rateFetchedAt: Partial<Record<ModelDialProduct, number>> = {};
	for (const product of MODELDIAL_PRODUCTS) {
		const rate = value.rates[product];
		if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1) continue;
		const storedAt = isRecord(value.rateFetchedAt) ? value.rateFetchedAt[product] : undefined;
		const sampledAt =
			typeof storedAt === "number" && Number.isFinite(storedAt) && storedAt > 0 ? storedAt : fetchedAt;
		if (now - sampledAt > MODELDIAL_RATE_MAX_AGE_MS) continue;
		rates[product] = rate;
		rateFetchedAt[product] = sampledAt;
	}
	return { fetchedAt, rates, rateFetchedAt };
}

async function readModelDialCache(filePath: string, now: number): Promise<ModelDialCurrentWindows | undefined> {
	try {
		const value: unknown = await Bun.file(filePath).json();
		return parseModelDialCache(value, now);
	} catch {
		return undefined;
	}
}

/** The active process reads the shared cache, otherwise one lock holder refreshes it with a public GET. */
export async function getModelDialCurrentWindowRates(): Promise<ModelDialCurrentWindows | undefined> {
	const filePath = path.join(getAgentCacheDir(), MODELDIAL_CACHE_PATH);
	try {
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		return await withFileLock(
			filePath,
			async () => {
				const now = Date.now();
				const cached = await readModelDialCache(filePath, now);
				if (cached && now - cached.fetchedAt < MODELDIAL_REFRESH_MS) return cached;

				const rates = { ...cached?.rates };
				const rateFetchedAt = { ...cached?.rateFetchedAt };
				const pending: ModelDialCurrentWindows = { fetchedAt: now, rates, rateFetchedAt };
				await writeFileAtomically(filePath, `${JSON.stringify(pending)}\n`);
				try {
					const response = await fetch(MODELDIAL_SUMMARY_URL, {
						method: "GET",
						signal: AbortSignal.timeout(MODELDIAL_TIMEOUT_MS),
					});
					if (response.ok) {
						const payload: unknown = await response.json();
						const sampledAt = Date.now();
						for (const product of MODELDIAL_PRODUCTS) {
							const rate = modelDialCurrentWindowRate(payload, product);
							if (rate !== undefined) {
								rates[product] = rate;
								rateFetchedAt[product] = sampledAt;
							}
						}
					}
				} catch {
					// Retain prior product samples until their individual one-hour expiry.
				}
				const refreshed = parseModelDialCache({ fetchedAt: now, rates, rateFetchedAt }, Date.now())!;
				await writeFileAtomically(filePath, `${JSON.stringify(refreshed)}\n`);
				return refreshed;
			},
			{ retries: 50, retryDelayMs: 100 },
		);
	} catch {
		return undefined;
	}
}
