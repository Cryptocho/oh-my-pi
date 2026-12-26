import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { TranscriptMessage } from "../session";
import { assistantTextParts, visibleRole } from "./message-utils";

describe("transcript message projection", () => {
	it("keeps original content indexes while omitting hidden reasoning from visible assistant text", () => {
		const message = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "private reasoning must not render" },
				{ type: "text", text: "Visible answer" },
			],
			api: "openai-completions",
			provider: "openai",
			model: "test-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		} satisfies Extract<AgentMessage, { role: "assistant" }>;
		const entry: TranscriptMessage = { id: "assistant-1", source: "local", message, status: "complete" };

		expect(visibleRole(entry)).toBe("assistant");
		expect(assistantTextParts(entry)).toEqual([{ index: 1, text: "Visible answer" }]);
	});
});
