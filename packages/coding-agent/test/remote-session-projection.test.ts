import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { projectRemoteMessages } from "../src/remote/session-projection";

function assistantCalls(calls: Array<{ id: string; arguments: Record<string, unknown> }>): AgentMessage {
	return {
		role: "assistant",
		content: calls.map(call => ({
			type: "toolCall",
			id: call.id,
			name: "goal",
			arguments: call.arguments,
		})),
		timestamp: 1,
		stopReason: "toolUse",
	} as unknown as AgentMessage;
}

function goalResult(id: string, details: Record<string, unknown>): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "goal",
		content: [{ type: "text", text: "Goal tool finished." }],
		details,
		isError: false,
		timestamp: 2,
	} as unknown as AgentMessage;
}

describe("remote goal tool summaries", () => {
	test("shows each localized operation without requiring an objective", () => {
		const calls = [
			{ id: "create", arguments: { op: "create" } },
			{ id: "update", arguments: { op: "update" } },
			{ id: "get", arguments: { op: "get" } },
			{ id: "pause", arguments: { op: "pause", objective: "ignored because pause does not change the objective" } },
			{ id: "resume", arguments: { op: "resume" } },
			{ id: "complete", arguments: { op: "complete" } },
			{ id: "drop", arguments: { op: "drop" } },
		];
		const projection = projectRemoteMessages({
			sessionId: "goal-summary",
			messages: [assistantCalls(calls)],
		});

		expect(projection.blocks.map(block => block.summary)).toEqual([
			"启动目标",
			"更新目标",
			"查看目标",
			"暂停目标",
			"恢复目标",
			"完成目标",
			"放弃目标",
		]);
	});

	test("previews only the objective in live and rebuilt rows, redacting sensitive text", () => {
		const secret = "GOAL_OBJECTIVE_SECRET_73";
		const rawArgument = "GOAL_RAW_ARGUMENT_SECRET_29";
		const obfuscator = new SecretObfuscator([
			{ type: "plain", content: secret },
			{ type: "plain", content: rawArgument },
		]);
		const assistant = assistantCalls([
			{
				id: "create",
				arguments: {
					op: "create",
					objective: `Inspect the auth flow and ${secret} without changing behavior`,
					token_budget: 90_000,
					private_context: rawArgument,
				},
			},
			{ id: "pause", arguments: { op: "pause", objective: "ignored because pause does not change the objective" } },
		]);
		const live = projectRemoteMessages({
			sessionId: "goal-summary",
			messages: [assistant],
			obfuscator,
			streaming: true,
			runningToolCallIds: new Set(["create", "pause"]),
		});

		expect(live.blocks[0]?.summary).toStartWith("启动目标：");
		expect(live.blocks[1]?.summary).toBe("暂停目标");
		expect(live.blocks[0]?.summary).toContain("Inspect the auth flow");
		expect(live.blocks.map(block => block.state)).toEqual(["running", "running"]);
		expect(JSON.stringify(live.blocks)).not.toContain(secret);
		expect(JSON.stringify(live.blocks)).not.toContain(rawArgument);
		expect(JSON.stringify(live.blocks)).not.toContain("90000");
		expect(Array.from(live.blocks[0]?.summary ?? "").length).toBeLessThanOrEqual(48);

		const rebuilt = projectRemoteMessages({
			sessionId: "goal-summary",
			messages: [
				assistant,
				goalResult("create", { op: "create", goal: { objective: `Inspect auth and ${secret}`, status: "active" } }),
				goalResult("pause", { op: "pause", goal: { objective: "Keep the migration safe", status: "paused" } }),
			],
			obfuscator,
		});

		expect(rebuilt.blocks[0]?.summary).toStartWith("启动目标：");
		expect(rebuilt.blocks[1]?.summary).toStartWith("暂停目标：");
		expect(rebuilt.blocks[1]?.summary).toContain("Keep the migration safe");
		expect(JSON.stringify(rebuilt.blocks)).not.toContain(secret);
		expect(JSON.stringify(rebuilt.blocks)).not.toContain(rawArgument);
	});
});
