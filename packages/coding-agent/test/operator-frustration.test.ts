import { describe, expect, it } from "bun:test";
import type { Judge, JudgmentRequest } from "@oh-my-pi/pi-ai";
import { FRUSTRATION_QUESTIONS } from "@oh-my-pi/omp-stats/frustration-rubric";
import {
	classifyOperatorMessage,
	type OperatorFrustration,
} from "@oh-my-pi/pi-coding-agent/modes/interactive/operator-frustration";

type Target = "assistant" | "other" | "none";
type Level = "0" | "1" | "2" | "3";

function scoreJudge(
	level: Level,
	target: Target,
	requests: JudgmentRequest[] = [],
	overrides: Partial<Record<Level, number>> = {},
): Judge {
	const probabilities = {
		"0": overrides["0"] ?? (level === "0" ? 0.85 : 0.05),
		"1": overrides["1"] ?? (level === "1" ? 0.85 : 0.05),
		"2": overrides["2"] ?? (level === "2" ? 0.85 : 0.05),
		"3": overrides["3"] ?? (level === "3" ? 0.85 : 0.05),
	};
	return {
		label: "stub",
		judge: async (request: JudgmentRequest) => {
			requests.push(request);
			return {
				api: "stub",
				provider: "stub",
				model: "stub",
				answers: {
					annoyed: { type: "score", score: Number(level), probabilities, confidence: 0.9 },
					target: {
						type: "choice",
						choice: target,
						probabilities: {
							assistant: target === "assistant" ? 0.9 : 0.05,
							other: target === "other" ? 0.9 : 0.05,
							none: target === "none" ? 0.9 : 0.05,
						},
						confidence: 0.9,
					},
				},
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
			} as never;
		},
	};
}

describe("classifyOperatorMessage", () => {
	it("uses the shared stats rubric on prose and maps all four assistant levels", async () => {
		const requests: JudgmentRequest[] = [];
		const cases: [Level, Target, OperatorFrustration][] = [
			["0", "assistant", { target: "assistant", level: "neutral" }],
			["1", "assistant", { target: "assistant", level: "mild" }],
			["2", "assistant", { target: "assistant", level: "annoyed" }],
			["3", "assistant", { target: "assistant", level: "angry" }],
		];

		for (const [level, target, expected] of cases) {
			const result = await classifyOperatorMessage(
				"Please try again.\n```diff\n- NOT THIS\n```",
				scoreJudge(level, target, requests),
			);
			expect(result).toEqual(expected);
		}

		expect(requests.map(request => request.state)).toEqual(Array(4).fill("Please try again."));
		expect(requests.every(request => request.questions === FRUSTRATION_QUESTIONS)).toBe(true);
	});

	it("marks frustration at something else as external instead of assistant-directed", async () => {
		expect(await classifyOperatorMessage("This library broke again.", scoreJudge("2", "other"))).toEqual({
			target: "external",
			level: "annoyed",
		});
	});

	it("uses the dashboard's 0.5 annoyance and anger thresholds", async () => {
		expect(
			await classifyOperatorMessage(
				"That failed again.",
				scoreJudge("2", "assistant", [], { "0": 0.45, "1": 0.05, "2": 0.01, "3": 0.49 }),
			),
		).toEqual({ target: "assistant", level: "annoyed" });
		expect(
			await classifyOperatorMessage(
				"That failed again.",
				scoreJudge("3", "assistant", [], { "0": 0.45, "1": 0.05, "2": 0, "3": 0.5 }),
			),
		).toEqual({ target: "assistant", level: "angry" });
	});

	it("returns neutral without a judge call when the message has no prose", async () => {
		const requests: JudgmentRequest[] = [];
		const result = await classifyOperatorMessage("```ts\nconst x = 1;\n```", scoreJudge("0", "none", requests));

		expect(result).toEqual({ target: "assistant", level: "neutral" });
		expect(requests).toHaveLength(0);
	});

	it("hides judge failures as unknown", async () => {
		const failing: Judge = {
			label: "failing",
			judge: async () => {
				throw new Error("no judge model available");
			},
		};

		expect(await classifyOperatorMessage("Why did you do that again?", failing)).toEqual({ target: "unknown" });
	});
});
