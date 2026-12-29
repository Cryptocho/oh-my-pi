import { randomUUID } from "node:crypto";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import {
	getActiveTokenThroughputObservation,
	type TokenThroughputBucket,
	writeTokenThroughputActivity,
} from "@oh-my-pi/pi-utils/token-throughput";
import { Tokenizer } from "./tokenizer";
import type { AgentMessage } from "./types";

const SAMPLE_INTERVAL_MS = 1_000;
const WINDOW_MS = 10_000;
const TEXT_BATCH_CHARS = 8_192;

/** Producer for one actual provider request, independent of mirrored UI events. */
export interface TokenThroughputRecorder {
	addOutput(delta: string): void;
	finish(message?: AssistantMessage): void;
}

const tokenizersByModel = new WeakMap<Model, Tokenizer>();

function tokenizerFor(model: Model, existing?: Tokenizer): Tokenizer {
	if (existing?.countsAlike(model)) return existing;
	const cached = tokenizersByModel.get(model);
	if (cached?.countsAlike(model)) return cached;
	const created = new Tokenizer(model);
	tokenizersByModel.set(model, created);
	return created;
}

function hasNormalizedUsage(message: AssistantMessage | undefined): message is AssistantMessage & {
	usage: AssistantMessage["usage"];
} {
	const usage = message?.usage;
	return (
		usage !== undefined &&
		[usage.input, usage.cacheRead, usage.cacheWrite, usage.output].every(
			value => typeof value === "number" && Number.isFinite(value) && value >= 0,
		) &&
		[usage.input, usage.cacheRead, usage.cacheWrite, usage.output].some(value => value > 0)
	);
}

/** Starts no token counting or sample writes until a dashboard holds an observation lease. */
export function createTokenThroughputRecorder(
	model: Model,
	messages: readonly AgentMessage[],
	systemPrompt: readonly string[],
	existingTokenizer?: Tokenizer,
): TokenThroughputRecorder {
	const requestStartedAt = Date.now();
	const requestId = randomUUID();
	const buckets = new Map<number, TokenThroughputBucket>();
	let tokenizer: Tokenizer | undefined;
	let observed = false;
	let observedSince = -1;
	let observedFromStart = false;
	let inputEstimate = 0;
	let estimatedOutputTotal = 0;
	let pendingText = "";
	let finished = false;
	let checkingObservation = false;
	let writeTail: Promise<void> = Promise.resolve();

	const getTokenizer = (): Tokenizer => (tokenizer ??= tokenizerFor(model, existingTokenizer));
	const bucketAt = (at: number): TokenThroughputBucket => {
		const key = Math.floor(at / 1000) * 1000;
		let bucket = buckets.get(key);
		if (!bucket) {
			bucket = { at: key, inputTokens: 0, outputTokens: 0 };
			buckets.set(key, bucket);
		}
		for (const oldKey of buckets.keys()) {
			if (oldKey < at - WINDOW_MS - 1000) buckets.delete(oldKey);
		}
		return bucket;
	};

	const publish = (active: boolean): void => {
		const sample = {
			requestId,
			updatedAt: Date.now(),
			active,
			buckets: [...buckets.values()].map(bucket => ({ ...bucket })),
		};
		writeTail = writeTail.catch(() => {}).then(() => writeTokenThroughputActivity(sample));
	};

	const beginObservation = (startedAt: number): void => {
		if (startedAt === observedSince) return;
		observedSince = startedAt;
		observed = true;
		observedFromStart = startedAt <= requestStartedAt;
		inputEstimate = 0;
		estimatedOutputTotal = 0;
		pendingText = "";
		buckets.clear();
		if (observedFromStart) {
			try {
				const activeTokenizer = getTokenizer();
				inputEstimate =
					activeTokenizer.countMessages(messages) + activeTokenizer.countTokens(systemPrompt.join("\n"));
			} catch {
				// The model's normalized usage remains authoritative at settlement.
			}
		}
		bucketAt(requestStartedAt).inputTokens = inputEstimate;
	};

	const flushText = (at: number): void => {
		if (!observed || pendingText.length === 0) return;
		const text = pendingText;
		pendingText = "";
		try {
			const tokens = getTokenizer().countTokens(text);
			if (tokens > 0) {
				bucketAt(at).outputTokens += tokens;
				estimatedOutputTotal += tokens;
			}
		} catch {
			// Best-effort estimate; provider usage can settle it later.
		}
	};

	const sample = async (): Promise<void> => {
		if (finished || checkingObservation) return;
		checkingObservation = true;
		try {
			const lease = await getActiveTokenThroughputObservation();
			if (finished || !lease) {
				observed = false;
				return;
			}
			beginObservation(lease.startedAt);
			const now = Date.now();
			bucketAt(now);
			flushText(now);
			publish(true);
		} catch {
			observed = false;
		} finally {
			checkingObservation = false;
		}
	};

	const timer = setInterval(() => void sample(), SAMPLE_INTERVAL_MS);
	timer.unref?.();
	void sample();

	return {
		addOutput(delta) {
			if (!observed || finished || delta.length === 0) return;
			let offset = 0;
			while (offset < delta.length) {
				const capacity = TEXT_BATCH_CHARS - pendingText.length;
				const count = Math.min(capacity, delta.length - offset);
				pendingText += delta.slice(offset, offset + count);
				offset += count;
				if (pendingText.length >= TEXT_BATCH_CHARS) flushText(Date.now());
			}
		},
		finish(message) {
			if (finished) return;
			finished = true;
			clearInterval(timer);
			void (async () => {
				try {
					const lease = await getActiveTokenThroughputObservation();
					if (!lease) return;
					beginObservation(lease.startedAt);
					const now = Date.now();
					bucketAt(now);
					flushText(now);
					const usage = hasNormalizedUsage(message) ? message.usage : undefined;
					if (usage && observedFromStart) {
						for (const bucket of buckets.values()) bucket.inputTokens = 0;
						if (requestStartedAt >= now - WINDOW_MS) {
							bucketAt(requestStartedAt).inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
						}

						const recentBuckets = [...buckets.values()].filter(bucket => bucket.at >= now - WINDOW_MS);
						const estimates = recentBuckets.map(bucket => bucket.outputTokens);
						for (const bucket of recentBuckets) bucket.outputTokens = 0;
						if (estimatedOutputTotal > 0) {
							const recentEstimateTotal = estimates.reduce((sum, value) => sum + value, 0);
							const correctedRecentTotal = Math.round(
								(usage.output * recentEstimateTotal) / estimatedOutputTotal,
							);
							let allocated = 0;
							for (let index = 0; index < recentBuckets.length; index++) {
								const amount = Math.floor((usage.output * estimates[index]!) / estimatedOutputTotal);
								recentBuckets[index]!.outputTokens = amount;
								allocated += amount;
							}
							for (let index = 0; index < correctedRecentTotal - allocated; index++) {
								recentBuckets[index % recentBuckets.length]!.outputTokens += 1;
							}
						} else if (usage.output > 0 && recentBuckets.length > 0) {
							const durationMs = Math.max(1000, now - requestStartedAt);
							const recentUsage = Math.round(usage.output * Math.min(1, WINDOW_MS / durationMs));
							const perBucket = Math.floor(recentUsage / recentBuckets.length);
							let remainder = recentUsage - perBucket * recentBuckets.length;
							for (const bucket of recentBuckets) {
								bucket.outputTokens = perBucket + (remainder-- > 0 ? 1 : 0);
							}
						}
					}
					publish(false);
				} catch {
					// Throughput is telemetry; never turn storage trouble into a request failure.
				}
			})();
		},
	};
}
