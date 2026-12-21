import type { Judge } from "@oh-my-pi/pi-ai";
import { FRUSTRATION_QUESTIONS } from "@oh-my-pi/omp-stats/frustration-rubric";
import { judgeProse } from "@oh-my-pi/omp-stats/user-metrics";

export type OperatorFrustration =
	| { target: "assistant"; level: "neutral" | "mild" | "annoyed" | "angry" }
	| { target: "external"; level: "mild" | "annoyed" | "angry" }
	| { target: "unknown" };

/**
 * Classify one submitted operator message with the same tone-and-target rubric
 * as the Frustration dashboard. Provider, parse, or malformed-answer failures
 * are deliberately represented as unknown so the status line can stay quiet.
 */
export async function classifyOperatorMessage(text: string, judge: Judge): Promise<OperatorFrustration> {
	try {
		const prose = judgeProse(text);
		if (!prose) return { target: "assistant", level: "neutral" };

		const result = await judge.judge({ state: prose, questions: FRUSTRATION_QUESTIONS });
		const probabilities = result.answers.annoyed.probabilities;
		const neutral = probabilities["0"] ?? Number.NaN;
		const mild = probabilities["1"] ?? Number.NaN;
		const annoyed = probabilities["2"] ?? Number.NaN;
		const angry = probabilities["3"] ?? Number.NaN;
		if ([neutral, mild, annoyed, angry].some(value => !Number.isFinite(value))) {
			return { target: "unknown" };
		}

		// Match the dashboard's annoyance (levels 2+3) and anger (level 3) thresholds.
		const level = angry >= 0.5 ? "angry" : annoyed + angry >= 0.5 ? "annoyed" : mild >= 0.5 ? "mild" : "neutral";

		const target = result.answers.target.choice;
		if (target === "assistant") return { target: "assistant", level };
		if (target === "other" && level !== "neutral") return { target: "external", level };
		if (target === "other" || target === "none") return { target: "assistant", level: "neutral" };
		return { target: "unknown" };
	} catch {
		return { target: "unknown" };
	}
}
