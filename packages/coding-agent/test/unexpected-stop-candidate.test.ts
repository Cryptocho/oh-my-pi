import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isUnexpectedStopCandidate } from "@oh-my-pi/pi-coding-agent/session/unexpected-stop-candidate";

const candidate = (stopReason: AssistantMessage["stopReason"], content: AssistantMessage["content"]) =>
	isUnexpectedStopCandidate({ stopReason, content } as AssistantMessage);

describe("isUnexpectedStopCandidate", () => {
	it("accepts a visible text stop", () => {
		expect(candidate("stop", [{ type: "text", text: "I will continue." }])).toBe(true);
	});

	it("accepts a signed thinking-only stop for mechanical recovery", () => {
		expect(
			candidate("stop", [{ type: "thinking", thinking: "I should check the result.", thinkingSignature: "signed" }]),
		).toBe(true);
	});

	it("does not classify unsigned thinking-only stops as visible candidates", () => {
		expect(candidate("stop", [{ type: "thinking", thinking: "internal reasoning" }])).toBe(false);
	});

	it("excludes tool-call output so an action is never repeated", () => {
		expect(
			candidate("stop", [
				{ type: "text", text: "I found the file." },
				{ type: "toolCall", id: "call", name: "edit", arguments: {} },
			]),
		).toBe(false);
	});

	it("only applies to terminal stop reasons", () => {
		expect(candidate("length", [{ type: "text", text: "I should continue." }])).toBe(false);
	});
});
