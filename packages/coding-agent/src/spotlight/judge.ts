import { idMap, judgeQuestions, renderQuestion, type Model, type ScoreQuestion } from "@oh-my-pi/pi-ai";
import type { AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import type { CostGateApi } from "../session/cost-gate";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { type ChainJudge, type JudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";
import questionFile from "../prompts/judge/spotlight.json" with { type: "json" };

const QUESTIONS = judgeQuestions(questionFile);
/** Keep each shared-state Spotlight workload bounded; this is not a provider question limit. */
const MAX_QUESTIONS_PER_RANK_BATCH = 128;

export interface SpotlightRankRequest {
	state: { task?: string; said?: string; intent?: string; commands?: string[] };
	source: string;
	items: readonly string[];
	/** Independent ranking probes; all are answered in one judgment over the same state. */
	questions: Readonly<Record<string, string>>;
}

export interface SpotlightRankReply {
	scores: Record<string, number[]>;
	ms: number;
	requests: number;
	failedRequests: number;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
}

export interface SpotlightJudgeUsage {
	/** Logical rank requests made by this Spotlight operation. */
	calls: number;
	/** Rank requests for which the configured judge chain could not produce an answer. */
	failures: number;
	/** Actual provider attempts observed by the judgment layer. */
	attempts: number;
	/** Actual attempts whose provider call failed before the rank request succeeded or failed. */
	failedAttempts: number;
	/** Wall time spent waiting on the judge, summed across rank requests. */
	ms: number;
	/** Actual input tokens across provider attempts. */
	tokens: number;
	/** Actual output tokens across provider attempts. */
	outputTokens: number;
	/** Actual billed cost across provider attempts. */
	costUsd: number;
}

export interface SpotlightJudgeOptions {
	settings: Settings;
	registry: ModelRegistry;
	sessionModel?: Model;
	sessionId?: string;
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
	costGate?: CostGateApi;
}

/**
 * Scores many items as independent questions on one shared state, using the configured `judge` role chain.
 * Provider attempts are reported by the judgment layer exactly once; `usage` mirrors those attempts for Spotlight's
 * existing aggregate while the ordinary model-usage journal remains the canonical account of provider spend.
 */
export class SpotlightJudgeRanker {
	readonly usage: SpotlightJudgeUsage = {
		calls: 0,
		failures: 0,
		attempts: 0,
		failedAttempts: 0,
		ms: 0,
		tokens: 0,
		outputTokens: 0,
		costUsd: 0,
	};
	readonly #judge: ChainJudge;

	constructor(options: SpotlightJudgeOptions) {
		this.#judge = resolveJudge({
			...options,
			purpose: "spotlight",
			cache: sharedJudgmentCache(),
			onUsage: usage => {
				this.usage.attempts++;
				if (usage.errorMessage !== undefined) this.usage.failedAttempts++;
				this.usage.tokens += usage.usage.input;
				this.usage.outputTokens += usage.usage.output;
				this.usage.costUsd += usage.usage.cost.total;
				options.onUsage?.(usage);
			},
		});
	}

	get model(): string {
		const model = this.#judge.primaryModel();
		return model ? `${model.provider}/${model.id}` : "configured judge";
	}

	async rank(request: SpotlightRankRequest, signal?: AbortSignal): Promise<SpotlightRankReply> {
		const result: Record<string, number[]> = idMap();
		for (const name of Object.keys(request.questions)) result[name] = [];
		if (request.items.length === 0 || Object.keys(request.questions).length === 0) {
			return {
				scores: result,
				ms: 0,
				requests: 0,
				failedRequests: 0,
				inputTokens: 0,
				outputTokens: 0,
				costUsd: 0,
			};
		}

		const beforeAttempts = this.usage.attempts;
		const beforeFailedAttempts = this.usage.failedAttempts;
		const beforeTokens = this.usage.tokens;
		const beforeOutputTokens = this.usage.outputTokens;
		const beforeCost = this.usage.costUsd;
		const started = performance.now();
		this.usage.calls++;
		try {
			const keys: { probe: string; index: number; key: string }[] = [];
			for (const probe of Object.keys(request.questions)) {
				for (let index = 0; index < request.items.length; index++) {
					const key = `q${keys.length}`;
					keys.push({ probe, index, key });
				}
			}

			const state = { ...request.state, source: request.source };
			for (let start = 0; start < keys.length; start += MAX_QUESTIONS_PER_RANK_BATCH) {
				const batch = keys.slice(start, start + MAX_QUESTIONS_PER_RANK_BATCH);
				const questions: Record<string, ScoreQuestion> = idMap();
				const items: Record<string, string> = idMap();
				for (const { probe, index, key } of batch) {
					items[key] = request.items[index]!;
					questions[key] = renderQuestion(QUESTIONS.item, {
						focus: request.questions[probe]!,
						itemId: key,
					});
				}
				// Each bounded Spotlight batch shares one state; native judge policy may split it further.
				const judgment = await this.#judge.judge({ state: { ...state, items }, questions }, { signal });
				for (const { probe, index, key } of batch) {
					const answer = judgment.answers[key];
					if (answer?.type !== "score" || !Number.isFinite(answer.score)) {
						throw new Error(`Spotlight judge returned no usable score for item ${index + 1}`);
					}
					result[probe]![index] = Math.max(0, Math.min(1, answer.score / (QUESTIONS.item.criteria.length - 1)));
				}
			}
			const ms = Math.round(performance.now() - started);
			this.usage.ms += ms;
			return {
				scores: result,
				ms,
				requests: this.usage.attempts - beforeAttempts,
				failedRequests: this.usage.failedAttempts - beforeFailedAttempts,
				inputTokens: this.usage.tokens - beforeTokens,
				outputTokens: this.usage.outputTokens - beforeOutputTokens,
				costUsd: this.usage.costUsd - beforeCost,
			};
		} catch (error) {
			this.usage.failures++;
			this.usage.ms += Math.round(performance.now() - started);
			throw error;
		}
	}
}

/** Shared surface used by the scorer, session, and injectable ranker tests. */
export type SpotlightRankerHandle = Pick<SpotlightJudgeRanker, "model" | "rank" | "usage">;
