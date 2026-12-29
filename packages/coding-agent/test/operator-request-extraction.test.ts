import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	ACTIVE_OPERATOR_REQUEST_START_ENTRY_TYPE,
	activeOperatorRequestStartedAt,
	extractActiveOperatorRequests,
} from "@oh-my-pi/pi-coding-agent/session/messages";

function timestamp(ms: number): string {
	return new Date(ms).toISOString();
}

function userEntry(
	id: string,
	text: string,
	ms: number,
	options?: { attribution?: "user" | "agent"; synthetic?: boolean },
): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: timestamp(ms),
		message: {
			role: "user",
			content: text,
			attribution: options?.attribution ?? "user",
			synthetic: options?.synthetic,
			timestamp: ms,
		} as AgentMessage,
	};
}

describe("active operator request extraction", () => {
	it("restores the durable task boundary, includes corrections and /skill, and excludes unrelated/meta messages", () => {
		const entries: SessionEntry[] = [
			userEntry("old-task", "Summarize the old change.", 900),
			{
				type: "custom",
				id: "task-start",
				parentId: "old-task",
				timestamp: timestamp(1_000),
				customType: ACTIVE_OPERATOR_REQUEST_START_ENTRY_TYPE,
				data: { startedAt: 1_000 },
			},
			userEntry("request", "Fix the failing test.", 1_001),
			userEntry("correction", "Also preserve the old command behavior.", 1_002),
			userEntry("synthetic", "Injected worker context.", 1_003, { synthetic: true }),
			userEntry("agent-authored", "Agent reminder, not operator input.", 1_004, { attribution: "agent" }),
			{
				type: "custom_message",
				id: "skill",
				parentId: "agent-authored",
				timestamp: timestamp(1_005),
				customType: "skill-prompt",
				content: "Expanded skill instructions.",
				display: false,
				attribution: "user",
				details: { name: "test-fix", prompt: "/skill:test-fix --focused" },
			},
			{
				type: "custom_message",
				id: "meta",
				parentId: "skill",
				timestamp: timestamp(1_006),
				customType: "session-meta",
				content: "Internal metadata.",
				display: false,
				attribution: "agent",
			},
		];

		expect(activeOperatorRequestStartedAt(entries, 1)).toBe(1_000);
		expect(extractActiveOperatorRequests(entries, 1)).toEqual({
			startIndex: 1,
			requests: ["Fix the failing test.", "Also preserve the old command behavior.", "/skill:test-fix --focused"],
		});
	});

	it("honors an explicit generation boundary and the active reset", () => {
		const entries: SessionEntry[] = [
			userEntry("before-clear", "Do not include this.", 900),
			userEntry("after-clear", "Keep this request.", 2_001),
			userEntry("correction", "Keep this correction too.", 2_002),
		];

		expect(extractActiveOperatorRequests(entries, 1, 2_002)).toEqual({
			startIndex: 2,
			requests: ["Keep this correction too."],
		});
	});

	it("does not fall back to a prior task when a newer prompt has not been journaled", () => {
		const entries: SessionEntry[] = [
			userEntry("old-request", "Do not reuse this request.", 1_001),
			{
				type: "custom",
				id: "old-task-start",
				parentId: "old-request",
				timestamp: timestamp(1_002),
				customType: ACTIVE_OPERATOR_REQUEST_START_ENTRY_TYPE,
				data: { startedAt: 1_000 },
			},
		];

		expect(extractActiveOperatorRequests(entries, 0, 2_000)).toBeUndefined();
	});

	it("uses journal order for a queued task even when timestamps collide", () => {
		const entries: SessionEntry[] = [
			userEntry("old-request", "Old task A.", 2_000),
			{
				type: "custom",
				id: "queued-task-start",
				parentId: "old-request",
				timestamp: timestamp(2_001),
				customType: ACTIVE_OPERATOR_REQUEST_START_ENTRY_TYPE,
				data: { startedAt: 2_000, includePreviousRequest: false },
			},
			userEntry("queued-request", "New task B.", 2_000),
		];

		expect(extractActiveOperatorRequests(entries, 0, 2_000)).toEqual({
			startIndex: 1,
			requests: ["New task B."],
		});
	});
});
