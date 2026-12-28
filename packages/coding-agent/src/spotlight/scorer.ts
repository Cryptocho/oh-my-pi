import { logger } from "@oh-my-pi/pi-utils";
import type { SpotlightRequestParams } from "../tools/details/spotlight";
import { shapeProbeFor } from "./shape";
import type { CallContext, Scorer } from "./types";
import type { SpotlightJudgeRanker } from "./judge";

/** Spotlight-scoped counters kept in the existing `spotlight:shape` journal schema. */
export interface ScorerUsage {
	calls: number;
	failures: number;
	failureCauses?: Record<string, number>;
	ms: number;
	/** Input tokens billed by the judge, matching the historical Spotlight journal meaning. */
	tokens: number;
	costUsd: number;
}

/** Explicit score-free opt-in: every step takes its no-score rule without a judge request. */
export const SCORE_FREE_SCORER: Scorer = { scoreFree: true, score: async () => null };

/** Ranks one set of items in a single judge request and records its per-result counters. */
export class RecordingScorer implements Scorer {
	readonly usage: ScorerUsage = { calls: 0, failures: 0, ms: 0, tokens: 0, costUsd: 0 };
	params: SpotlightRequestParams | undefined;
	readonly #ranker: Pick<SpotlightJudgeRanker, "model" | "rank" | "usage">;

	constructor(ranker: Pick<SpotlightJudgeRanker, "model" | "rank" | "usage">) {
		this.#ranker = ranker;
	}

	async score(items: readonly string[], ctx: CallContext, signal?: AbortSignal): Promise<number[] | null> {
		if (items.length === 0) return [];
		const probe = shapeProbeFor(ctx.intent);
		this.params ??= {
			task: ctx.task,
			commands: ctx.commands,
			said: ctx.said,
			intent: ctx.intent,
			source: ctx.source,
			probe,
			judge: this.#ranker.model,
		};
		const before = { ...this.#ranker.usage };
		try {
			const reply = await this.#ranker.rank(
				{
					state: { task: ctx.task, commands: ctx.commands, said: ctx.said, intent: ctx.intent },
					source: ctx.source,
					items,
					questions: { line: probe },
				},
				signal,
			);
			this.#recordDelta(before);
			return reply.scores.line ?? null;
		} catch (error) {
			this.#recordDelta(before);
			this.usage.failures++;
			const cause = error instanceof Error ? error.name : "error";
			this.usage.failureCauses ??= {};
			this.usage.failureCauses[cause] = (this.usage.failureCauses[cause] ?? 0) + 1;
			if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : error;
			logger.debug("spotlight judge failed; using unranked shaping rules", {
				cause,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
	}

	#recordDelta(before: SpotlightJudgeRanker["usage"]): void {
		this.usage.calls += this.#ranker.usage.calls - before.calls;
		this.usage.ms += this.#ranker.usage.ms - before.ms;
		this.usage.tokens += this.#ranker.usage.tokens - before.tokens;
		this.usage.costUsd += this.#ranker.usage.costUsd - before.costUsd;
	}
}
