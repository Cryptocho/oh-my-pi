import { describe, expect, it } from "bun:test";
import type { Judge, JudgmentRequest } from "@oh-my-pi/pi-ai";
import { classifyOperatorMessage } from "@oh-my-pi/pi-coding-agent/modes/interactive/operator-frustration";

function choiceJudge(choice: string, requests: JudgmentRequest[] = []): Judge {
	return {
		label: "stub",
		judge: async (request: JudgmentRequest) => {
			requests.push(request);
			return { answers: { reaction: { type: "choice", choice } } } as never;
		},
	};
}

describe("classifyOperatorMessage", () => {
	it("chooses topical and emotional emoji for the target message", async () => {
		const requests: JudgmentRequest[] = [];
		expect(await classifyOperatorMessage("The tests now cover replay.", choiceJudge("tests", requests))).toEqual({
			target: "assistant",
			level: "neutral",
			emoji: "🧪",
		});
		expect(await classifyOperatorMessage("I am glad this is fixed.", choiceJudge("happy", requests))).toEqual({
			target: "assistant",
			level: "neutral",
			emoji: "😊",
		});
		expect(requests.map(request => request.state)).toEqual([
			{ context: "", target_text: "The tests now cover replay." },
			{ context: "", target_text: "I am glad this is fixed." },
		]);
	});

	it("uses a conversation emoji for empty or malformed judgments and judge failures", async () => {
		const requests: JudgmentRequest[] = [];
		expect(await classifyOperatorMessage("", choiceJudge("report", requests))).toEqual({
			target: "assistant",
			level: "neutral",
			emoji: "💬",
		});
		expect(requests).toHaveLength(0);
		expect(await classifyOperatorMessage("Done.", choiceJudge("future-choice"))).toMatchObject({ emoji: "💬" });
		expect(
			await classifyOperatorMessage("Done.", {
				label: "failing",
				judge: async () => {
					throw new Error("no judge model available");
				},
			}),
		).toMatchObject({ emoji: "💬" });
	});
});
