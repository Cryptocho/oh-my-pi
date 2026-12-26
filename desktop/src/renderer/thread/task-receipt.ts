import type { AsyncResultDetails } from "../../../../packages/coding-agent/src/session/async-job-delivery";
import type { TranscriptMessage } from "../session";

/** A cancelled task throws TaskJobError, so its enclosing job can report "failed".
 * Only the generated task header immediately inside this job can refine that outcome. */
function deliveryJobs(jobs: AsyncResultDetails["jobs"], raw: string) {
	if (!jobs.some(job => job.status === "failed")) return jobs;
	const lines = raw.trimEnd().split("\n");
	if (lines[0] !== "<system-notice>" || lines.at(-1) !== "</system-notice>") return jobs;
	const batch = jobs.length > 1;
	const markers = lines.flatMap((line, i) =>
		line.startsWith("── Job ") || line.startsWith("<task-result ") || line === "</task-result>" ? [i] : [],
	);
	if (markers.length !== jobs.length * (batch ? 3 : 2) || new Set(jobs.map(job => job.jobId)).size !== jobs.length)
		return jobs;
	if (!batch) {
		if (
			lines[1] !== `Background job ${jobs[0]!.jobId} has completed.` ||
			lines[2] !== "Resume your work using the result below." ||
			markers[0] !== 3
		)
			return jobs;
	} else {
		if (lines[1] !== `${jobs.length} background jobs have completed. Resume your work using the results below.`)
			return jobs;
	}
	const result = jobs.slice();
	let at = 0;
	for (const [i, job] of jobs.entries()) {
		if (batch) {
			const heading = `── Job ${job.jobId}${job.label ? ` (${job.label})` : ""} ──`;
			const index = markers[at++]!;
			if (lines[index] !== heading || markers[at] !== index + 1) return jobs;
		}
		const header = lines[markers[at++]!]!;
		if (lines[markers[at++]!] !== "</task-result>") return jobs;
		const match =
			/^<task-result id="([^"]+)" agent="[^"]+" status="([^"]+)"(?: model="[^"]+")?(?: fallback="true")? duration="[^"]+">$/.exec(
				header,
			);
		if (!match || match[1] !== (job.agentId || job.jobId)) return jobs;
		if (job.status === "failed" && match[2] === "cancelled") result[i] = { ...job, status: "cancelled" };
	}
	return result;
}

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
	return { jobs: deliveryJobs(jobs, raw), output };
}
