import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentCacheDir, isRecord, withFileLock } from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../../utils/atomic-file";

export type ModelDialProduct = "codex" | "claude_code" | "gemini";

export interface ModelDialCurrentWindows {
	readonly fetchedAt: number;
	readonly rates: Partial<Record<ModelDialProduct, number>>;
}

/** ModelDial's public summary cache window. */
export const MODELDIAL_REFRESH_MS = 15 * 60_000;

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

function parseModelDialCache(value: unknown): ModelDialCurrentWindows | undefined {
	if (!isRecord(value) || !isRecord(value.rates)) return undefined;
	const fetchedAt = value.fetchedAt;
	if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt) || fetchedAt <= 0) return undefined;
	const rates: Partial<Record<ModelDialProduct, number>> = {};
	for (const product of MODELDIAL_PRODUCTS) {
		const rate = value.rates[product];
		if (typeof rate === "number" && Number.isFinite(rate) && rate >= 0 && rate <= 1) rates[product] = rate;
	}
	return { fetchedAt, rates };
}

async function readModelDialCache(filePath: string): Promise<ModelDialCurrentWindows | undefined> {
	try {
		const value: unknown = await Bun.file(filePath).json();
		return parseModelDialCache(value);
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
				const cached = await readModelDialCache(filePath);
				const now = Date.now();
				if (cached && now - cached.fetchedAt < MODELDIAL_REFRESH_MS) return cached;

				const pending: ModelDialCurrentWindows = { fetchedAt: now, rates: {} };
				await writeFileAtomically(filePath, `${JSON.stringify(pending)}\n`);
				const rates: Partial<Record<ModelDialProduct, number>> = {};
				try {
					const response = await fetch(MODELDIAL_SUMMARY_URL, {
						method: "GET",
						signal: AbortSignal.timeout(MODELDIAL_TIMEOUT_MS),
					});
					if (response.ok) {
						const payload: unknown = await response.json();
						for (const product of MODELDIAL_PRODUCTS) {
							const rate = modelDialCurrentWindowRate(payload, product);
							if (rate !== undefined) rates[product] = rate;
						}
					}
				} catch {
					// Network, timeout, and response failures leave an empty cached result.
				}
				const refreshed: ModelDialCurrentWindows = { fetchedAt: now, rates };
				await writeFileAtomically(filePath, `${JSON.stringify(refreshed)}\n`);
				return refreshed;
			},
			{ retries: 50, retryDelayMs: 100 },
		);
	} catch {
		return undefined;
	}
}
