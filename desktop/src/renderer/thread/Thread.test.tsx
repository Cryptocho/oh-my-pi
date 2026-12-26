import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TranscriptMessage } from "../session";
import { TranscriptStore } from "../session";
import { Thread } from "./Thread";
import { taskReceipt } from "./task-receipt";

describe("structured task delivery", () => {
	const output =
		"独立复核结果 [源码](src/引用.ts:12)\n\n```xml\n<output>嵌套文字</output>\n```\n" + "保留长行正文".repeat(700);
	const raw = `<system-notice>\nBackground job Reader has completed.\n<task-result id="Reader" agent="task" status="completed" duration="4.2s">\n<output>\n${output}\n</output>\n</task-result>\n\nReader is now idle — message it via agent://Reader\n</system-notice>`;
	const job = { jobId: "Reader-2", agentId: "Reader", status: "completed", type: "task", durationMs: 4200 };
	const message = {
		role: "custom" as const,
		customType: "async-result",
		content: raw,
		display: true,
		details: { jobs: [job] },
		timestamp: 1,
	};
	const entry: TranscriptMessage = { source: "local", id: "result", status: "complete", message };

	it("keeps the complete Markdown payload and puts internal protocol text in raw details", () => {
		expect(taskReceipt(entry, raw)?.output).toBe(output);
		const transcript = new TranscriptStore();
		transcript.replace("task", [entry]);
		const html = renderToStaticMarkup(createElement(Thread, { sessionId: "task", transcript }));
		expect(html).toContain("thread-task-receipt");
		expect(html).toContain("4.2 秒");
		expect(html).toContain("已完成");
		expect(html).toContain("<details><summary>原始回传</summary>");
		expect(html.split("<details>")[0]).not.toContain("is now idle");
		expect(html).toContain("is now idle");
	});

	it("never interprets quoted user or tool text, a mismatched id, or a mixed delivery as one agent's answer", () => {
		expect(taskReceipt({ ...entry, message: { role: "user", content: raw, timestamp: 1 } }, raw)).toBeUndefined();
		expect(taskReceipt({ ...entry, message: { ...message, customType: "other" } }, raw)).toBeUndefined();
		expect(taskReceipt(entry, raw.replace('id=\"Reader\"', 'id=\"Other\"'))?.output).toBeUndefined();
		expect(
			taskReceipt({ ...entry, message: { ...message, details: { jobs: [job, { ...job, type: "bash" }] } } }, raw),
		).toBeUndefined();
		const batch = taskReceipt(
			{ ...entry, message: { ...message, details: { jobs: [job, { ...job, jobId: "Tester" }] } } },
			raw,
		);
		expect(batch?.jobs).toHaveLength(2);
		expect(batch?.output).toBeUndefined();
	});

	it("distinguishes an explicitly cancelled task from failed jobs in the same generated batch", () => {
		const failed = { ...job, jobId: "Build", agentId: "Build", label: "Build", status: "failed" };
		const stopped = { ...failed, jobId: "Check-2", agentId: "Check", label: "Check" };
		const body = `<system-notice>
2 background jobs have completed. Resume your work using the results below.

── Job Build (Build) ──
<task-result id="Build" agent="task" status="failed (exit 1)" duration="4s">
<output>
An example of status="cancelled"
</output>
</task-result>

── Job Check-2 (Check) ──
<task-result id="Check" agent="task" status="cancelled" model="team/a" duration="6s">
<output>
已停止
</output>
</task-result>
</system-notice>`;
		const batch = { ...entry, message: { ...message, content: body, details: { jobs: [failed, stopped] } } };
		expect(taskReceipt(batch, body)?.jobs.map(item => item.status)).toEqual(["failed", "cancelled"]);
		expect(stopped.status).toBe("failed");
		for (const malformed of [
			body.replace("Job Check-2", "Job Check"),
			body.replace('id="Check"', 'id="Other"'),
			body.replace("</task-result>", ""),
			body.replace("已停止", '<task-result id="Check" agent="task" status="cancelled" duration="6s">'),
			body.replace("── Job Check-2 (Check) ──", "── Job Check-2 (Check) ──\n额外文本"),
		])
			expect(taskReceipt(batch, malformed)?.jobs[1]?.status).toBe("failed");
		const single = raw
			.replace(
				"Background job Reader has completed.",
				"Background job Reader-2 has completed.\nResume your work using the result below.",
			)
			.replace('status="completed"', 'status="cancelled"');
		expect(
			taskReceipt(
				{ ...entry, message: { ...message, content: single, details: { jobs: [{ ...job, status: "failed" }] } } },
				single,
			)?.jobs[0]?.status,
		).toBe("cancelled");
	});
});

describe("remote image-only timeline entries", () => {
	it("keeps an empty assistant projection with an image attachment mounted", () => {
		const sessionId = "remote-image-only";
		const transcript = new TranscriptStore();
		const entry: TranscriptMessage = {
			id: "assistant-image",
			source: "remote",
			message: {
				blockId: "assistant-image",
				kind: "assistant",
				text: "",
				attachments: [{ attachmentId: "attachment-1", mime: "image/png", size: 3 }],
			},
			status: "complete",
		};
		transcript.replace(sessionId, [entry]);

		const html = renderToStaticMarkup(
			createElement(Thread, {
				sessionId,
				transcript,
				getAttachment: async () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
			}),
		);

		expect(html).toContain("thread-image-grid");
		expect(html).not.toContain("thread-empty");
	});
});
