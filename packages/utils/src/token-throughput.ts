import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir } from "./dirs";
import { withFileLock } from "./file-lock";

/** A recent, machine-wide estimate of conversation token throughput. */
export type TokenThroughput = {
	sampledAt: number;
	windowSeconds: number;
	inputTokensPerSecond: number;
	outputTokensPerSecond: number;
};

/** A one-second contribution, containing counts only (never prompt or output text). */
export interface TokenThroughputBucket {
	at: number;
	inputTokens: number;
	outputTokens: number;
}

/**
 * Latest state for one provider request. This is an internal producer contract
 * used by agent-core; request ids are random and samples contain no text.
 */
export interface TokenThroughputActivity {
	requestId: string;
	updatedAt: number;
	active: boolean;
	buckets: readonly TokenThroughputBucket[];
}

const WINDOW_SECONDS = 10;
const WINDOW_MS = WINDOW_SECONDS * 1000;
const ACTIVE_STALE_MS = 3_000;
const OBSERVER_TTL_MS = 3_000;
const OBSERVER_CACHE_MS = 250;
const MAX_ACTIVITIES = 512;
const MAX_BUCKETS = WINDOW_SECONDS + 2;
const STORE_NAME = "token-throughput.json";
const OBSERVER_NAME = "token-throughput-observer.json";

interface ObserverLease {
	startedAt: number;
	lastSeenAt: number;
}

interface ObserverCacheEntry {
	filePath: string;
	checkedAt: number;
	lease?: ObserverLease;
}

let observerCache: ObserverCacheEntry | undefined;
let observerRead:
	| {
			filePath: string;
			promise: Promise<ObserverLease | undefined>;
	  }
	| undefined;

interface Store {
	activities: TokenThroughputActivity[];
}

function storePath(): string {
	return path.join(getAgentDir(), STORE_NAME);
}

function observerPath(): string {
	return path.join(getAgentDir(), OBSERVER_NAME);
}

function nonNegativeFinite(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function isFreshLease(lease: ObserverLease | undefined, now: number): lease is ObserverLease {
	return lease !== undefined && now >= lease.lastSeenAt && now - lease.lastSeenAt <= OBSERVER_TTL_MS;
}

async function readObserverLease(filePath: string): Promise<ObserverLease | undefined> {
	try {
		const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
		if (!parsed || typeof parsed !== "object") return undefined;
		const lease = parsed as Partial<ObserverLease>;
		if (!Number.isFinite(lease.startedAt) || !Number.isFinite(lease.lastSeenAt)) return undefined;
		return { startedAt: lease.startedAt!, lastSeenAt: lease.lastSeenAt! };
	} catch {
		return undefined;
	}
}

async function writeAtomicJson(filePath: string, value: unknown): Promise<void> {
	const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await fs.writeFile(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
		await fs.rename(temporary, filePath);
	} finally {
		await fs.rm(temporary, { force: true }).catch(() => {});
	}
}

/** Current UI observation lease, if a dashboard has read within the last few seconds. */
export async function getActiveTokenThroughputObservation(): Promise<{ startedAt: number } | undefined> {
	const filePath = observerPath();
	const now = Date.now();
	if (observerCache?.filePath === filePath && now - observerCache.checkedAt < OBSERVER_CACHE_MS) {
		return isFreshLease(observerCache.lease, now) ? { startedAt: observerCache.lease.startedAt } : undefined;
	}
	if (observerRead?.filePath === filePath) {
		const lease = await observerRead.promise;
		return isFreshLease(lease, Date.now()) ? { startedAt: lease.startedAt } : undefined;
	}
	const promise = readObserverLease(filePath);
	observerRead = { filePath, promise };
	try {
		const lease = await promise;
		observerCache = { filePath, checkedAt: Date.now(), lease };
		return isFreshLease(lease, Date.now()) ? { startedAt: lease.startedAt } : undefined;
	} finally {
		if (observerRead?.promise === promise) observerRead = undefined;
	}
}

async function refreshObserverLease(): Promise<ObserverLease> {
	const filePath = observerPath();
	await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const lease = await withFileLock(
		filePath,
		async () => {
			const now = Date.now();
			const previous = await readObserverLease(filePath);
			const startedAt = isFreshLease(previous, now) ? previous.startedAt : now;
			const next = { startedAt, lastSeenAt: now };
			await writeAtomicJson(filePath, next);
			return next;
		},
		{ retries: 20, retryDelayMs: 10 },
	);
	observerCache = { filePath, checkedAt: Date.now(), lease };
	return lease;
}

function isActivity(value: unknown): value is TokenThroughputActivity {
	if (!value || typeof value !== "object") return false;
	const record = value as Partial<TokenThroughputActivity>;
	return (
		typeof record.requestId === "string" &&
		typeof record.updatedAt === "number" &&
		typeof record.active === "boolean" &&
		Array.isArray(record.buckets)
	);
}

async function readStore(filePath: string): Promise<Store> {
	try {
		const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
		if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as Store).activities)) {
			return { activities: [] };
		}
		return {
			activities: (parsed as Store).activities.filter(isActivity),
		};
	} catch {
		return { activities: [] };
	}
}

function normalizeActivity(activity: TokenThroughputActivity): TokenThroughputActivity {
	const now = Date.now();
	const buckets = activity.buckets
		.filter(bucket => Number.isFinite(bucket.at) && bucket.at <= now + 1000 && bucket.at >= now - WINDOW_MS - 1000)
		.slice(-MAX_BUCKETS)
		.map(bucket => ({
			at: Math.floor(bucket.at / 1000) * 1000,
			inputTokens: nonNegativeFinite(bucket.inputTokens),
			outputTokens: nonNegativeFinite(bucket.outputTokens),
		}));
	return {
		requestId: activity.requestId.slice(0, 128),
		updatedAt: Number.isFinite(activity.updatedAt) ? activity.updatedAt : now,
		active: activity.active,
		buckets,
	};
}

/**
 * Publish one provider request's bounded rolling sample. Writes are serialized
 * across processes and use atomic replacement; any storage failure is ignored
 * so throughput reporting can never fail a model call.
 *
 * @internal
 */
export async function writeTokenThroughputActivity(activity: TokenThroughputActivity): Promise<void> {
	try {
		const observation = await getActiveTokenThroughputObservation();
		if (!observation || activity.updatedAt < observation.startedAt) return;
		const filePath = storePath();
		await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
		await withFileLock(
			filePath,
			async () => {
				const currentObservation = await getActiveTokenThroughputObservation();
				if (!currentObservation || activity.updatedAt < currentObservation.startedAt) return;
				const now = Date.now();
				const store = await readStore(filePath);
				const normalized = normalizeActivity(activity);
				const retained = store.activities.filter(existing => {
					if (existing.requestId === normalized.requestId) return false;
					if (existing.active) return now - existing.updatedAt <= ACTIVE_STALE_MS;
					return existing.buckets.some(bucket => bucket.at >= now - WINDOW_MS);
				});
				retained.push(normalized);
				if (retained.length > MAX_ACTIVITIES) {
					retained.sort((a, b) => b.updatedAt - a.updatedAt);
					retained.length = MAX_ACTIVITIES;
				}
				await writeAtomicJson(filePath, { activities: retained });
			},
			{ retries: 20, retryDelayMs: 10 },
		);
	} catch {
		// Best-effort telemetry: missing/locked/unwritable state is non-fatal.
	}
}

/** Read the aggregate for all live OMP processes on this machine. */
export async function readTokenThroughput(): Promise<TokenThroughput> {
	let observation: ObserverLease;
	try {
		observation = await refreshObserverLease();
	} catch {
		return {
			sampledAt: Date.now(),
			windowSeconds: WINDOW_SECONDS,
			inputTokensPerSecond: 0,
			outputTokensPerSecond: 0,
		};
	}
	const sampledAt = Date.now();
	const empty: TokenThroughput = {
		sampledAt,
		windowSeconds: WINDOW_SECONDS,
		inputTokensPerSecond: 0,
		outputTokensPerSecond: 0,
	};
	try {
		const store = await readStore(storePath());
		let inputTokens = 0;
		let outputTokens = 0;
		for (const activity of store.activities) {
			if (activity.updatedAt < observation.startedAt) continue;
			if (activity.active && sampledAt - activity.updatedAt > ACTIVE_STALE_MS) continue;
			for (const bucket of activity.buckets) {
				if (bucket.at < sampledAt - WINDOW_MS || bucket.at > sampledAt + 1000) continue;
				inputTokens += nonNegativeFinite(bucket.inputTokens);
				outputTokens += nonNegativeFinite(bucket.outputTokens);
			}
		}
		return {
			...empty,
			inputTokensPerSecond: inputTokens / WINDOW_SECONDS,
			outputTokensPerSecond: outputTokens / WINDOW_SECONDS,
		};
	} catch {
		return empty;
	}
}
