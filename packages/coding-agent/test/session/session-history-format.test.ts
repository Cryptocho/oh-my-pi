/**
 * Contracts: history:// transcript serializer (rework-contracts.md §5).
 *
 * - `## user` / `## assistant` headers carry full text.
 * - Thinking blocks are elided entirely.
 * - Each toolCall collapses with its toolResult into ONE `→ name(…) ⇒ …`
 *   line (ok and error variants); result bodies are never dumped.
 * - Custom messages render as one-liners (`[irc] from → me: …`).
 * - No system prompt / tool catalog sections.
 */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { renderAdvisorDeltaChunks } from "@oh-my-pi/pi-coding-agent/advisor/delta-split";
import {
	collectRenderedAdvisorIrcToolCallIds,
	formatSessionHistoryMarkdown,
} from "@oh-my-pi/pi-coding-agent/session/session-history-format";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";

/** An assistant tool call and its paired result; `result` overrides result fields (isError, details). */
function toolPair(name: string, args: Record<string, unknown>, text: string, result: object = {}): unknown[] {
	return [
		{ role: "assistant", content: [{ type: "toolCall", id: "c1", name, arguments: args }], timestamp: 1 },
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: name,
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 2,
			...result,
		},
	];
}

function bashExecution(command: string): Record<string, unknown> {
	return { role: "bashExecution", command, output: "", exitCode: 0, cancelled: false, truncated: false, timestamp: 2 };
}

const numberedLines = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(4, "0")}`);

const messages = [
	{ role: "user", content: "Please read the config.", timestamp: 1 },
	{
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "SECRET-THOUGHT about the approach" },
			{ type: "text", text: "Reading it now." },
			{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "src/config.ts" } },
			{ type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "bun test" } },
		],
		stopReason: "toolUse",
		timestamp: 2,
	},
	{
		role: "toolResult",
		toolCallId: "tc-1",
		toolName: "read",
		content: [{ type: "text", text: "const a = 1;\nb\nc" }],
	},
	{
		role: "toolResult",
		toolCallId: "tc-2",
		toolName: "bash",
		content: [{ type: "text", text: "FAIL: 1 test failed" }],
		isError: true,
	},
	{
		role: "custom",
		customType: "irc:incoming",
		content: "full rendered irc prompt that must not appear",
		details: { from: "Main", message: "status update please" },
		timestamp: 5,
	},
];

describe("formatSessionHistoryMarkdown", () => {
	it("shows structured display-only compaction markers to readers without changing advisor input", () => {
		const history = [
			{ role: "compactionSummary", summary: "resume point", method: "remote", tokensBefore: 720, timestamp: 1 },
			{
				role: "custom",
				customType: "idle-compaction-marker",
				content: "\uF017 stale label",
				display: true,
				excludeFromContext: true,
				details: { method: "spotlight", trigger: "cold-resume", tokensBefore: 720, tokensAfter: 320 },
				timestamp: 2,
			},
		];
		const display = formatSessionHistoryMarkdown(history, { audience: "human" });
		expect(display).toContain("[☁️ Server compacted] resume point");
		expect(display).toContain("🔦 Spotlit ❄️ · 720 → 320 tokens");
		expect(display).not.toContain("stale label");
		expect(formatSessionHistoryMarkdown(history).trim()).toBe("[compaction] resume point");
	});

	it("omits context-update events from every generic history audience", () => {
		const mainUpdate: AgentMessage = {
			role: "custom",
			customType: "context-update",
			content: "main-only context delta",
			display: false,
			details: { key: "rules:/workspace/RULES.md", audience: "main" },
			timestamp: 2,
		};
		const sharedUpdate: AgentMessage = {
			role: "custom",
			customType: "context-update",
			content: "shared memory delta",
			display: false,
			details: { key: "memory:global", audience: "both" },
			timestamp: 3,
		};
		const history = [mainUpdate, sharedUpdate];

		for (const options of [undefined, { audience: "human" as const }, { audience: "advisor" as const }]) {
			const rendered = formatSessionHistoryMarkdown(history, options);
			expect(rendered).not.toContain("main-only context delta");
			expect(rendered).not.toContain("shared memory delta");
		}
	});

	it("renders role headers, collapses tool pairs to one line, and elides thinking", () => {
		const output = formatSessionHistoryMarkdown(messages);

		expect(output).toContain("## user\n\nPlease read the config.");
		expect(output).toContain("## assistant\n\nReading it now.");
		expect(output).not.toContain("SECRET-THOUGHT");
		// Tool call + result collapse to one line each; bodies are not dumped.
		expect(output).toContain("→ read(src/config.ts) ⇒ ok · 3 lines");
		expect(output).not.toContain("const a = 1;");
		expect(output).toContain("→ bash(bun test) ⇒ error · 1 line — FAIL: 1 test failed");
		// Consumed toolResults do not render a second orphan line.
		expect(output.split("\n").filter(line => line.startsWith("→ "))).toHaveLength(2);
		expect(output).toContain("[irc] Main → me: status update please");
		expect(output).not.toContain("full rendered irc prompt");
		expect(output).not.toContain("System Prompt");
		expect(output).not.toContain("Available Tools");
	});

	it("shows agent coordination bodies only in advisor transcripts", () => {
		const assignment = {
			context: "Shared context:\nUse the existing parser.",
			wake: "all",
			tasks: [
				{
					name: "inspect-parser",
					agent: "scout",
					task: "Read parser.ts and report the edge cases.",
					solutionSpace: "Do not edit files.",
					effort: "med",
					outputSchema: { type: "object", properties: { findings: { type: "string" } } },
					schemaMode: "strict",
					tools: ["read", "grep"],
					model: "test-model",
					isolated: true,
					wake: "each",
				},
				{ name: "follow-up", agent: "task", steps: ["Check the tests.", "Report failures."] },
			],
		};
		const taskMessages = [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "task-1", name: "task", arguments: assignment }],
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "task-1",
				toolName: "task",
				content: [
					{ type: "text", text: "<task-result>completed\nAgent output:\nParser handles CRLF.</task-result>" },
				],
				isError: false,
				details: { meta: { truncation: true } },
				timestamp: 2,
			},
		];
		const writeMessages = [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "write-1",
						name: "write",
						arguments: {
							path: "agent://Reviewer",
							content: "Please review the parser.\nCheck the error boundary.",
						},
					},
				],
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "write-1",
				toolName: "write",
				content: [{ type: "text", text: "Message delivered." }],
				timestamp: 4,
			},
		];
		const ordinaryWriteMessages = [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "write-2",
						name: "write",
						arguments: { path: "src/ordinary.txt", content: "ordinary file body remains summarized" },
					},
				],
				timestamp: 4,
			},
			{
				role: "toolResult",
				toolCallId: "write-2",
				toolName: "write",
				content: [{ type: "text", text: "File written." }],
				timestamp: 5,
			},
		];
		const coordinationMessages = [
			{
				role: "custom",
				customType: "irc:incoming",
				content: "prompt wrapper must not be treated as message body",
				display: false,
				details: { from: "Reviewer", message: "I found a parser issue.\nThe quoted input is malformed." },
				attribution: "agent",
				timestamp: 5,
			},
			{
				role: "custom",
				customType: "irc:relay",
				content: "[IRC relay card]",
				details: { from: "Reviewer", to: "Scout", body: "Please check line 42.\nThe parser state resets there." },
				attribution: "agent",
				timestamp: 6,
			},
			{
				role: "custom",
				customType: "async-result",
				content: "<system-notice>Background job completed.\nResult:\nFound two edge cases.</system-notice>",
				details: { jobs: [{ jobId: "job-7", label: "parser audit" }] },
				attribution: "agent",
				timestamp: 7,
			},
		];

		const advisor = formatSessionHistoryMarkdown(
			[...taskMessages, ...writeMessages, ...ordinaryWriteMessages, ...coordinationMessages],
			{
				audience: "advisor",
				expandToolIO: true,
				watchedRoles: true,
			},
		);
		for (const text of [
			'"context": "Shared context:\\nUse the existing parser."',
			'"solutionSpace": "Do not edit files."',
			'"outputSchema":',
			'"schemaMode": "strict"',
			'"tools": [',
			'"isolated": true',
			'"steps": [',
			"Tool result (the tool itself truncated its output):",
			"Parser handles CRLF.",
			"Agent message to agent://Reviewer",
			"Please review the parser.",
			"Check the error boundary.",
			"[agent IRC] Reviewer → primary",
			"I found a parser issue.",
			"The quoted input is malformed.",
			"[agent IRC relay] Reviewer → Scout",
			"Please check line 42.",
			"The parser state resets there.",
			"[agent async-result delivery] parser audit",
			"Found two edge cases.",
		]) {
			expect(advisor).toContain(text);
		}
		expect(advisor).toContain("→ write(src/ordinary.txt) ⇒ ok · 1 line");
		expect(advisor).not.toContain("ordinary file body remains summarized");
		expect(advisor).not.toContain("prompt wrapper must not be treated as message body");

		const humanHistory = formatSessionHistoryMarkdown(
			[...writeMessages, ...ordinaryWriteMessages, ...coordinationMessages],
			{ audience: "human" },
		);
		expect(humanHistory).not.toContain("[irc] Reviewer → me");
		expect(humanHistory).not.toContain("Check the error boundary.");
		expect(humanHistory).not.toContain("[agent IRC relay]");
		expect(humanHistory).not.toContain("Found two edge cases.");
		expect(humanHistory).not.toContain("Agent message to agent://Reviewer");
	});

	it("redacts task string values before JSON escaping and keeps their preview out of the tool head", () => {
		const secret = 'PRIVATE\n"quoted" task text';
		const output = formatSessionHistoryMarkdown(
			[
				{
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "task-redact",
							name: "task",
							arguments: {
								context: `Review this request: ${secret}`,
								tasks: [{ agent: "reviewer", task: `Investigate ${secret}` }],
							},
						},
					],
				},
			],
			{
				audience: "advisor",
				expandToolIO: true,
				transformExpandedToolIO: text => text.replaceAll(secret, "[REDACTED]"),
			},
		);
		expect(output).toContain("→ task(assignment) ⇒ pending");
		expect(output).toContain("[REDACTED]");
		expect(output).not.toContain(secret);
		expect(output).not.toContain('PRIVATE\\n\\"quoted\\"');
	});

	it("renders complete advisor tool details and keeps a matching IRC body only once", () => {
		const secret = "PRIVATE_FULL_DETAIL";
		const placeholder = "$$IMG42$$";
		const intent = `Deliver the complete review ${"with context ".repeat(16)}\nwithout shortening it.`;
		const body = `IRC_BODY_START ${secret} ${placeholder}\n${"body-line ".repeat(1_400)}IRC_BODY_END`;
		const resultText = `TOOL_RESULT_START ${secret} ${placeholder}\n${"result-line ".repeat(1_400)}TOOL_RESULT_END`;
		const delta = [
			...toolPair("write", { path: "agent://Reviewer", content: body, [INTENT_FIELD]: intent }, resultText),
			{
				role: "custom",
				customType: "irc:outgoing",
				content: "The UI copy is not source evidence.",
				display: false,
				details: { id: "irc-42", toolCallId: "c1", from: "Main", to: "Reviewer", message: body },
				attribution: "agent",
				timestamp: 3,
			},
		] as AgentMessage[];
		const output = formatSessionHistoryMarkdown(delta, {
			audience: "advisor",
			includeToolIntent: true,
			expandToolIO: true,
			expandFullToolDetails: true,
			transformExpandedToolIO: text => text.replaceAll(secret, "[REDACTED]"),
		});

		expect(output).toContain(`→ write ⇒ ok · ${resultText.split("\n").length} lines`);
		expect(output).toContain("Tool arguments:");
		expect(output).toContain("Tool intent:");
		expect(output).toContain(intent);
		expect(output.match(/Deliver the complete review/g)).toHaveLength(1);
		expect(output).not.toContain('"i":');
		expect(output).toContain("IRC_BODY_END");
		expect(output).toContain("TOOL_RESULT_END");
		expect(output).toContain("[REDACTED]");
		expect(output).toContain(placeholder);
		expect(output).toContain("[agent IRC outgoing id=irc-42 toolCallId=c1] primary → Reviewer");
		expect(output).toContain("body already shown for this agent:// call");
		expect(output.match(/IRC_BODY_START/g)).toHaveLength(1);
		expect(output).not.toContain(secret);
		expect(output).not.toContain("Agent message to agent://Reviewer");
		expect(output).not.toContain("truncated here");

		const chunks = renderAdvisorDeltaChunks(delta, {
			wip: false,
			includeThinking: false,
			advisorRegexSecretValues: new Set(),
			obfuscator: { obfuscate: text => text.replaceAll(secret, "[REDACTED]") },
		});
		const chunked = (chunks ?? [])
			.map(chunk => (chunk as { content: { text: string }[] }).content[0].text)
			.join("\n");
		expect(chunked).toContain("[agent IRC outgoing id=irc-42 toolCallId=c1] primary → Reviewer");
		expect(chunked.match(/IRC_BODY_START/g)).toHaveLength(1);
		expect(chunked).not.toContain(secret);

		const ordinary = formatSessionHistoryMarkdown(delta);
		expect(ordinary).toContain("→ write(agent://Reviewer) ⇒ ok");
		expect(ordinary).not.toContain("IRC_BODY_END");

		expect(collectRenderedAdvisorIrcToolCallIds(delta).has("c1")).toBe(true);

		const previousBatch = renderAdvisorDeltaChunks(delta.slice(0, 2), {
			wip: false,
			includeThinking: false,
			advisorRegexSecretValues: new Set(),
			previouslyRenderedIrcToolCallIds: new Set(["c1"]),
		});
		const previousBatchText = (previousBatch ?? [])
			.map(chunk => (chunk as { content: { text: string }[] }).content[0].text)
			.join("\n");
		expect(previousBatchText).not.toContain("IRC_BODY_START");
		expect(previousBatchText).toContain("Agent message body for tool call c1 was already shown");
		expect(previousBatchText).toContain("Tool intent:");
		expect(previousBatchText).toContain("TOOL_RESULT_END");

		const laterEvent = renderAdvisorDeltaChunks([delta[2]], {
			wip: false,
			includeThinking: false,
			advisorRegexSecretValues: new Set(),
			previouslyRenderedIrcToolCallIds: new Set(["c1"]),
		});
		const laterEventText = (laterEvent ?? [])
			.map(chunk => (chunk as { content: { text: string }[] }).content[0].text)
			.join("\n");
		expect(laterEventText).toContain("[agent IRC outgoing id=irc-42 toolCallId=c1]");
		expect(laterEventText).not.toContain("IRC_BODY_START");

		const eventFirst = renderAdvisorDeltaChunks([delta[2]], {
			wip: false,
			includeThinking: false,
			advisorRegexSecretValues: new Set(),
		});
		const eventFirstText = (eventFirst ?? [])
			.map(chunk => (chunk as { content: { text: string }[] }).content[0].text)
			.join("\n");
		const seenFromEvent = collectRenderedAdvisorIrcToolCallIds([delta[2]]);
		expect(eventFirstText).toContain("IRC_BODY_START");
		expect(seenFromEvent.has("c1")).toBe(true);
		const laterCall = renderAdvisorDeltaChunks(delta.slice(0, 2), {
			wip: false,
			includeThinking: false,
			advisorRegexSecretValues: new Set(),
			previouslyRenderedIrcToolCallIds: seenFromEvent,
		});
		const laterCallText = (laterCall ?? [])
			.map(chunk => (chunk as { content: { text: string }[] }).content[0].text)
			.join("\n");
		expect(laterCallText).not.toContain("IRC_BODY_START");
		expect(laterCallText).toContain("Agent message body for tool call c1 was already shown");

		const distinctSend = {
			...delta[2],
			details: { id: "irc-43", toolCallId: "c2", from: "Main", to: "Reviewer", message: body },
		} as AgentMessage;
		const repeatedBodyOutput = formatSessionHistoryMarkdown([...delta.slice(0, 2), distinctSend], {
			audience: "advisor",
			expandFullToolDetails: true,
		});
		expect(repeatedBodyOutput.match(/IRC_BODY_START/g)).toHaveLength(2);
	});

	it("keeps full incoming IRC and async evidence bodies while preserving IDs and job labels", () => {
		const ircBody = `INCOMING_BODY_START ${"irc-line ".repeat(1_300)}INCOMING_BODY_END`;
		const asyncBody = `<system-notice>ASYNC_BODY_START ${"async-line ".repeat(1_300)}ASYNC_BODY_END</system-notice>`;
		const messages = [
			{
				role: "user",
				content: ircBody,
				parentIrc: { id: "irc-in-7", from: "Reviewer", body: ircBody },
				attribution: "agent",
				timestamp: 1,
			},
			{
				role: "custom",
				customType: "irc:incoming",
				content: "rendered prompt wrapper",
				display: false,
				details: { id: "irc-in-7", replyTo: "irc-parent-2", from: "Reviewer", message: ircBody },
				attribution: "agent",
				timestamp: 2,
			},
			{
				role: "custom",
				customType: "irc:relay",
				content: "relay wrapper",
				details: { id: "irc-relay-9", from: "Reviewer", to: "Scout", body: ircBody },
				attribution: "agent",
				timestamp: 3,
			},
			{
				role: "custom",
				customType: "irc:incoming",
				content: "another distinct incoming record",
				details: { id: "irc-in-8", from: "Reviewer", message: ircBody },
				attribution: "agent",
				timestamp: 3.5,
			},
			{
				role: "custom",
				customType: "async-result",
				content: asyncBody,
				details: { jobs: [{ jobId: "job-71", label: "long audit" }] },
				attribution: "agent",
				timestamp: 4,
			},
		] as AgentMessage[];
		const output = formatSessionHistoryMarkdown(messages, {
			audience: "advisor",
			expandFullToolDetails: true,
		});

		expect(output).toContain("[agent IRC id=irc-in-7 replyTo=irc-parent-2] Reviewer → primary");
		expect(output).toContain("[agent IRC relay id=irc-relay-9] Reviewer → Scout");
		expect(output).toContain("[agent async-result delivery] long audit (job-71)");
		expect(output).toContain("INCOMING_BODY_END");
		expect(output).toContain("ASYNC_BODY_END");
		expect(output.match(/INCOMING_BODY_START/g)).toHaveLength(3);
		expect(output).not.toContain("rendered prompt wrapper");
	});

	it("keeps async-result labels redacted and within the existing one-line cap", () => {
		const secret = "ASYNC_PRIVATE_LABEL";
		const label = `${secret} ${"label ".repeat(40)}`;
		const output = formatSessionHistoryMarkdown(
			[
				{
					role: "custom",
					customType: "async-result",
					content: "<system-notice>Job completed.\nOutput captured.</system-notice>",
					display: true,
					details: { jobs: [{ jobId: "job-8", label }] },
					attribution: "agent",
				},
			],
			{
				audience: "advisor",
				transformExpandedToolIO: text => text.replaceAll(secret, "[REDACTED]"),
			},
		);
		expect(output).not.toContain(secret);
		expect(output).toContain("[agent async-result delivery] [REDACTED]");
		expect(output).toContain("Job completed.");
		expect(output.split("\n", 1)[0]?.length).toBeLessThan(160);
	});

	it("redacts advisor coordination bodies before applying the existing output cap", () => {
		const secret = "PRIVATE_AGENT_MESSAGE_123";
		const body = `${"safe\n".repeat(1_900)}${secret}${"tail\n".repeat(200)}`;
		const output = formatSessionHistoryMarkdown(
			[
				{
					role: "custom",
					customType: "irc:relay",
					content: "untrusted display content",
					details: { from: "Reviewer", to: "Scout", body },
					attribution: "agent",
				},
			],
			{
				audience: "advisor",
				transformExpandedToolIO: text => text.replaceAll(secret, "[REDACTED]"),
			},
		);
		expect(output).not.toContain(secret);
		expect(output).toContain("truncated here");
		expect(output).toContain("[…");
	});

	it("prefixes an H1 title and renders watched roles as bold labels instead of headers", () => {
		expect(formatSessionHistoryMarkdown(messages, { title: "Spawnling (idle)" })).toStartWith("# Spawnling (idle)\n");
		const watched = formatSessionHistoryMarkdown(messages, { watchedRoles: true });
		expect(watched).toContain("**user**:");
		expect(watched).toContain("**agent**:");
		expect(watched).not.toContain("## user");
		expect(watched).not.toContain("## assistant");
	});

	it("renders an orphan toolResult (truncated history) as its own line", () => {
		const orphan = toolPair("grep", {}, "one match").slice(1);
		expect(formatSessionHistoryMarkdown(orphan)).toContain("→ grep() ⇒ ok · 1 line");
	});

	// Severity precedes note on purpose: the note is picked, not insertion order.
	it.each([
		["glob", { path: "src/**/*.ts" }, "→ glob(src/**/*.ts) ⇒ ok · 1 line"],
		["grep", { pattern: "KEYS", path: "src/s" }, "→ grep(KEYS @ src/s) ⇒ error · 1 line — out"],
		["ast_grep", { pat: "f($$$)", path: "src/**" }, "→ ast_grep(f($$$)) ⇒ ok · 1 line"],
		["ast_edit", { ops: [{ pat: "old($$$A)", out: "new($$$A)" }], paths: ["src/**"] }, "old($$$A)"],
		["advise", { severity: "concern", note: "Avoid it." }, "→ advise(concern: Avoid it.) ⇒ ok · 1 line"],
	])("summarizes a %s call by its primary argument", (name, args, expected) => {
		// grep fails to cover the error variant.
		expect(formatSessionHistoryMarkdown(toolPair(name, args, "out", { isError: name === "grep" }))).toContain(
			expected,
		);
	});

	it("renders a flattened, truncated tool intent comment before the call line only when includeToolIntent", () => {
		const intent = "reading config file with a very very long and descriptive intent that will exceed\nthe limit";
		const pair = toolPair("read", { path: "src/config.ts", [INTENT_FIELD]: intent }, "ok");

		expect(formatSessionHistoryMarkdown(pair, { includeToolIntent: true })).toContain(
			"// reading config file with a very very long and descriptive intent that will exce…\n→ read(src/config.ts) ⇒ ok · 1 line",
		);
		const withoutIntent = formatSessionHistoryMarkdown(pair);
		expect(withoutIntent).not.toContain("// reading config file");
		expect(withoutIntent).toContain("→ read(src/config.ts) ⇒ ok · 1 line");
	});

	it("attributes user bang executions to the user, with a role label only in watched mode", () => {
		const python = { role: "pythonExecution", code: "print(1)", output: "1", exitCode: 0, timestamp: 3 };
		const delta = [
			{ role: "assistant", content: [{ type: "text", text: "I'd run `rm -rf .wt/foo` but will stop here." }] },
			bashExecution("rm -rf .wt/foo"),
			python,
		];
		const bashLine = "→ user-bash! rm -rf .wt/foo ⇒ ok · 0 lines";
		const output = formatSessionHistoryMarkdown(delta, { watchedRoles: true });

		// Under a `**user**:` label after the agent block, so the advisor cannot read it as an agent action.
		const agentIdx = output.indexOf("**agent**:");
		const userIdx = output.indexOf("**user**:");
		expect(agentIdx).toBeGreaterThanOrEqual(0);
		expect(userIdx).toBeGreaterThan(agentIdx);
		expect(output.indexOf(bashLine)).toBeGreaterThan(userIdx);
		expect(output).toContain("→ user-python! print(1) ⇒ ok · 1 line");

		const plain = formatSessionHistoryMarkdown(delta);
		expect(plain).toContain(`## assistant\n\nI'd run`);
		expect(plain).toContain(bashLine);
		expect(plain).not.toContain("**user**:");
	});

	it("middle-truncates an oversized expanded diff but leaves small and mid-size ones byte-identical", () => {
		const renderDiff = (diff: string): string =>
			formatSessionHistoryMarkdown(toolPair("edit", { path: "big.ts" }, "ok", { details: { diff } }), {
				expandEditDiffs: true,
				watchedRoles: true,
			});
		const diffOf = (rows: string[]) => ["--- a/big.ts", "+++ b/big.ts", "@@ -1 +1 @@", ...rows].join("\n");

		const big = renderDiff(diffOf(numberedLines("+row-", 400)));
		expect(big).toContain("```diff");
		expect(big).toContain("+row-0001");
		expect(big).toContain("+row-0400");
		expect(big).not.toContain("+row-0200");
		expect(big).toMatch(/\[…\d+ln elided…\]/);
		// Small, and past the 80-line tool-output cap but inside the diff's own 300-line cap.
		for (const diff of [diffOf(["-const x = 1;", "+const x = 2;"]), diffOf(numberedLines("+row-", 200))]) {
			expect(renderDiff(diff)).toContain(`\`\`\`diff\n${diff}\n\`\`\``);
		}
	});

	it("keeps transformed structured diffs uncapped in full Advisor details without duplicating result text", () => {
		const secret = "PRIVATE_STRUCTURED_DIFF";
		const diff = ["--- a/big.ts", "+++ b/big.ts", "@@ -1 +1 @@", `-${secret}`, ...numberedLines("+row-", 400)].join(
			"\n",
		);
		const output = formatSessionHistoryMarkdown(
			toolPair("edit", { path: "big.ts" }, "Edited file.", { details: { diff } }),
			{
				audience: "advisor",
				expandEditDiffs: true,
				expandFullToolDetails: true,
				transformExpandedToolIO: text => text.replaceAll(secret, "[REDACTED]"),
			},
		);
		expect(output).toContain("Tool diff (structured detail):");
		expect(output).toContain(`\`\`\`diff\n${diff.replace(secret, "[REDACTED]")}\n\`\`\``);
		expect(output).not.toContain(secret);
		expect(output).not.toContain("truncated here");

		const diffAlreadyInResult = formatSessionHistoryMarkdown(
			toolPair("edit", { path: "big.ts" }, diff, { details: { diff } }),
			{ audience: "advisor", expandEditDiffs: true, expandFullToolDetails: true },
		);
		expect(diffAlreadyInResult).not.toContain("Tool diff (structured detail):");
		expect(diffAlreadyInResult.match(/\+row-0001/g)).toHaveLength(1);
	});

	it("transforms one-line tool previews before truncating them", () => {
		const secret = `SECRET_${"x".repeat(80)}`;
		const args = { command: `${"p".repeat(100)}${secret}`, [INTENT_FIELD]: `${"i".repeat(65)}${secret}` };
		const output = formatSessionHistoryMarkdown(toolPair("bash", args, "ok"), {
			includeToolIntent: true,
			transformExpandedToolIO: text => text.replace(secret, "[redacted]"),
		});
		expect(output).toContain("[redacted]");
		expect(output).not.toContain(secret.slice(0, 16));
	});

	it("redacts secrets that cross the preview cut at a space or past 8 KiB", () => {
		// Reviewer repro: a two-word secret straddling the 120-char cut, plus a
		// single token longer than any fixed scan window.
		const spaced = "SECRETONE SECRETTWO";
		const long = `LONGSECRET_${"z".repeat(9 * 1024)}`;
		const spacedCommand = `${"p".repeat(105)}${spaced} suffix`;
		const call = (id: string, command: string) => ({ type: "toolCall", id, name: "bash", arguments: { command } });
		const output = formatSessionHistoryMarkdown(
			[
				bashExecution(spacedCommand),
				{ role: "assistant", content: [call("c1", spacedCommand), call("c2", `${"q".repeat(100)}${long}`)] },
			],
			{ transformExpandedToolIO: text => text.replaceAll(spaced, "[redacted]").replaceAll(long, "[redacted]") },
		);

		expect(output).not.toContain("SECRETONE");
		expect(output).not.toContain("LONGSECRET");
		expect(output.match(/\[redacted\]/g)).toHaveLength(3);
	});

	// Current sessions record the submitted draft as `prompt`; older ones carry only `args`.
	const args = "Now explain closures in your own words, focusing on the counter example";
	it.each([
		["submitted draft", { prompt: `/skill:in-your-own-words ${args}` }],
		["legacy args", {}],
	])("preserves a skill-prompt's user text past the 120-char body cap (%s)", (_label, extra) => {
		const body = "Instruction line filling the skill body. ".repeat(20);
		const skillPrompt = {
			role: "custom",
			customType: "skill-prompt",
			content: `[IMPORTANT: User invoked the "in-your-own-words" skill.]\n\n${body}\n\n---\n\nUser: ${args}`,
			display: true,
			attribution: "user",
			details: { name: "in-your-own-words", path: "/skills/in-your-own-words/SKILL.md", args, ...extra },
			timestamp: 1,
		};
		const output = formatSessionHistoryMarkdown([skillPrompt], { watchedRoles: true });
		expect(output).toContain("[skill:in-your-own-words]");
		expect(output).toContain("counter example");
	});
});

describe("shortening label (#12777)", () => {
	const SHORTENED_HERE = "shortened here";
	const ELIDED_HERE = `${SHORTENED_HERE}; the omitted lines were part of the result the agent received`;
	const TOOL_ITSELF = "the tool itself truncated its output";
	const complete = numberedLines("line ", 150).join("\n");
	const small = numberedLines("line ", 20).join("\n");
	const readTranscript = (text: string, details?: unknown) =>
		toolPair("read", { path: "report:raw:1-150" }, text, { details });
	const truncated = { meta: { truncation: { truncatedBy: "middle" } } };
	// Tool-side metadata (summary or meta.limits) is never read, so it makes no completeness claim.
	const limits = { meta: { limits: { matchLimit: { reached: 150, suggestion: 300 } } } };

	it.each([
		["this view's cut", complete, undefined, `Tool result (${ELIDED_HERE}):\n`],
		["this view's cut despite tool-side metadata", complete, limits, `Tool result (${ELIDED_HERE}):\n`],
		["the tool's own truncation on a small result", small, truncated, `Tool result (${TOOL_ITSELF}):\n`],
		["both cuts", complete, truncated, `Tool result (${SHORTENED_HERE}; ${TOOL_ITSELF}):\n`],
		["nothing on an unshortened result", "const a = 1;", undefined, "Tool result:\n"],
	])("labels %s", (_label, text, details, label) => {
		const output = formatSessionHistoryMarkdown(readTranscript(text, details), { expandToolIO: true });
		expect(output).toContain(label);
	});

	it("keeps the complete result on the chunked advisor path", () => {
		const chunks = renderAdvisorDeltaChunks(readTranscript(complete) as AgentMessage[], {
			wip: false,
			includeThinking: false,
			advisorRegexSecretValues: new Set(),
		});
		const text = (chunks ?? []).map(chunk => (chunk as { content: { text: string }[] }).content[0].text).join("\n");
		expect(text).toContain(`Tool result:\n\`\`\`text\n${complete}\n\`\`\``);
		expect(text).not.toContain("shortened here");
		expect(text).not.toMatch(/\[…\d+ln elided…\]/);
	});
});
