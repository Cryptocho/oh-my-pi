import { describe, expect, it } from "bun:test";
import { asyncResultRows } from "../src/ui/transcript/messages/async-cards";

describe("async-result rows (#21357)", () => {
	it("marks each job by how it ended", () => {
		const rows = asyncResultRows({
			jobs: [
				{ jobId: "bg_16", type: "bash", status: "completed", durationMs: 1000 },
				{ jobId: "bg_17", type: "bash", status: "failed", durationMs: 600_000 },
				{ jobId: "bg_18", type: "bash", status: "cancelled", durationMs: 2000 },
			],
		});
		const heads = rows.map(row => {
			const head = row.parts[0]?.text ?? "";
			return [head.slice(head.indexOf(" ") + 1), row.parts[0]?.color, row.native.tone];
		});
		expect(heads).toEqual([
			["Background job completed", "success", "success"],
			["Background job failed", "error", "error"],
			["Background job cancelled", "warning", "warning"],
		]);
	});
});
