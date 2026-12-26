import type { AsyncResultDetails } from "../../../../packages/coding-agent/src/session/async-job-delivery";
import type { TranscriptMessage } from "../session";

/** Handle only the task delivery produced by async-job-delivery, never prose or a tool's arbitrary output. */
export function taskReceipt(entry: TranscriptMessage, raw: string) {
	const message = entry.message;
	if (
		entry.source !== "local" ||
		!("role" in message) ||
		message.role !== "custom" ||
		!message.display ||
		message.customType !== "async-result"
	)
		return;
	const jobs = (message.details as AsyncResultDetails | undefined)?.jobs;
	if (
		!Array.isArray(jobs) ||
		!jobs.length ||
		!jobs.every(
			job =>
				job?.type === "task" && typeof job.jobId === "string" && (!job.agentId || typeof job.agentId === "string"),
		)
	)
		return;

	// A batch, truncated preview, or unfamiliar wrapper is still inspectable in full.
	// The payload may itself contain code with tags: take the outer closing delimiter.
	let output: string | undefined;
	const first = jobs[0]!;
	if (jobs.length === 1 && raw.startsWith("<system-notice>")) {
		const id = first.agentId || first.jobId;
		const task = raw.indexOf("<task-result ");
		const open = "\n<output>\n";
		const start = raw.indexOf(open, task);
		const end = raw.lastIndexOf("\n</output>");
		if (
			task >= 0 &&
			raw.startsWith(`<task-result id="${id}" `, task) &&
			start > task &&
			end >= start + open.length &&
			raw.indexOf("</task-result>", end) > end
		) {
			output = raw.slice(start + open.length, end);
		}
	}
	return { jobs, output };
}
