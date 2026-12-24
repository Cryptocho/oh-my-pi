import { describe, expect, it } from "bun:test";
import { sessionSpend } from "../src/session/session-spend";

describe("session spend", () => {
	it("adds the session and active subagent tree without double-counting completed task results", () => {
		const spend = sessionSpend(12, 4, 8);

		// The session cost includes $4 from a completed task. The $8 tree also
		// includes that task plus active subagent work, so the tree is authoritative.
		expect(spend.own + spend.subagents).toBe(16);
	});

	it("retains completed task cost when the tree snapshot is lower", () => {
		const spend = sessionSpend(12, 4, 3);

		expect(spend.own + spend.subagents).toBe(12);
	});

	it("reports zero when neither the session nor its subagents have spend", () => {
		const spend = sessionSpend(0, 0, 0);

		expect(spend.own + spend.subagents).toBe(0);
	});
});
