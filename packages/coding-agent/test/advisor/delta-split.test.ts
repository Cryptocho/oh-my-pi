// The multi-message delta renderer (src/advisor/delta-split.ts) must stay byte-equivalent to the
// single-block render, mark only its last chunk in progress, and redact what it actually renders.
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	ADVISOR_RENDER_OPTIONS,
	type AdvisorObfuscator,
	renderAdvisorDeltaChunks,
} from "../../src/advisor/delta-split";
import { formatSessionHistoryMarkdown } from "../../src/session/session-history-format";
import { assistant, custom, toolCall, toolResult, user } from "../helpers/tcodingagen25";

const render = (messages: AgentMessage[], options: { wip?: boolean; obfuscator?: AdvisorObfuscator } = {}) =>
	renderAdvisorDeltaChunks(messages, {
		wip: false,
		includeThinking: true,
		advisorRegexSecretValues: new Set(),
		...options,
	});

const chunkTexts = (chunks: AgentMessage[] | null) =>
	chunks?.map(c => ((c as { content: unknown }).content as { text: string }[])[0].text) ?? [];

const redactSecret: AdvisorObfuscator = { obfuscate: text => text.replace(/SECRETVALUE123/g, "[REDACTED]") };

describe("renderAdvisorDeltaChunks", () => {
	it("renders a mixed history byte-identically to the single-block render", () => {
		const messages = [
			user("question", 1),
			assistant("thinking", { timestamp: 2 }),
			toolCall("c2", "read", { path: "a.ts" }, { timestamp: 3 }),
			toolResult("c2", "read", "file content", { timestamp: 4 }),
			assistant("answer", { timestamp: 5 }),
			user("follow-up", 6),
			user("steering", 7),
			assistant("final", { timestamp: 8 }),
		];
		const single = formatSessionHistoryMarkdown(messages, {
			includeToolIntent: true,
			watchedRoles: true,
			expandPrimaryContext: true,
			expandEditDiffs: true,
			expandToolIO: true,
			includeThinking: true,
		});
		expect(chunkTexts(render(messages)).join("\n")).toBe(`### Session update\n\n${single}`);
	});

	it("keeps assignments, agent messages, IRC directions, and result bodies in both render paths", () => {
		const messages: AgentMessage[] = [
			toolCall("task-1", "task", {
				context: "Shared context:\nAvoid changing the public API.",
				wake: "all",
				tasks: [
					{
						name: "api-review",
						agent: "reviewer",
						task: "Inspect the API.\nReport compatibility risks.",
						solutionSpace: "Do not edit files.",
						effort: "med",
						tools: ["read"],
						isolated: true,
						wake: "each",
					},
				],
			}),
			toolResult("task-1", "task", "<task-result>completed\nAPI is stable.\nSECRETVALUE123</task-result>"),
			toolCall("write-1", "write", {
				path: "agent://Reviewer",
				content: "Please verify the edge case.\nSECRETVALUE123",
			}),
			custom("irc:incoming", "model prompt wrapper", {
				display: false,
				attribution: "agent",
				details: { from: "Reviewer", message: "I found the edge case.\nSECRETVALUE123" },
			}),
			custom("irc:relay", "display card", {
				display: true,
				attribution: "agent",
				details: { from: "Reviewer", to: "Scout", body: "Please check this path.\nSECRETVALUE123" },
			}),
			custom("async-result", "<system-notice>Job completed.\nResult:\nSECRETVALUE123</system-notice>", {
				display: true,
				attribution: "agent",
				details: { jobs: [{ jobId: "job-7", label: "background review" }] },
			}),
		];
		const secrets = new Set<string>();
		const single = formatSessionHistoryMarkdown(messages, {
			...ADVISOR_RENDER_OPTIONS,
			transformExpandedToolIO: text => redactSecret.obfuscate(text, secrets),
		});
		const chunks = render(messages, { obfuscator: redactSecret });
		const split = chunkTexts(chunks).join("\n");
		expect(split).toBe(`### Session update\n\n${single}`);
		for (const text of [
			'"context": "Shared context:\\nAvoid changing the public API."',
			'"solutionSpace": "Do not edit files."',
			'"isolated": true',
			"Tool result:",
			"API is stable.",
			"Agent message to agent://Reviewer",
			"Please verify the edge case.",
			"[agent IRC] Reviewer → primary",
			"I found the edge case.",
			"[agent IRC relay] Reviewer → Scout",
			"Please check this path.",
			"[agent async-result delivery] background review",
			"Job completed.",
		]) {
			expect(split).toContain(text);
		}
		expect(split).not.toContain("SECRETVALUE123");
		expect(split).not.toContain("model prompt wrapper");
	});

	it("splits multi-message history and marks only the last chunk in progress", () => {
		const texts = chunkTexts(
			render([user("u1", 1), assistant("a1", { timestamp: 2 }), user("u2", 3)], { wip: true }),
		);
		expect(texts.length).toBeGreaterThan(1);
		for (const text of texts.slice(0, -1)) expect(text).not.toContain("[in progress");
		expect(texts.at(-1)).toContain("[in progress — more steps follow]");
	});

	it("puts the heading on the first emitted chunk when earlier messages render empty", () => {
		const texts = chunkTexts(render([custom("advisor", "internal advice"), user("visible", 2)]));
		expect(texts.join("\n")).toStartWith("### Session update\n\n");
	});

	it.each([
		["toolResult details.diff", toolResult("c1", "edit", "ok", { details: { diff: "-SECRETVALUE123\n+new" } })],
		["user message text", user("prefix SECRETVALUE123 suffix")],
	])("redacts secrets in %s", (_label, message) => {
		const text = chunkTexts(render([message], { obfuscator: redactSecret })).join("\n");
		expect(text).not.toContain("SECRETVALUE123");
		expect(text).toContain("[REDACTED]");
	});

	it("falls back when full-delta redaction spans source chunks", () => {
		const crossChunk: AdvisorObfuscator = { obfuscate: text => text.replace(/first[\s\S]*second/g, "[REDACTED]") };
		expect(render([user("first", 1), user("second", 2)], { obfuscator: crossChunk })).toBeNull();
	});
});
