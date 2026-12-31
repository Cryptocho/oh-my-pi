import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AGENT_TRACE_FILENAME,
	AgentTraceRecorder,
	type AgentTraceEntry,
} from "@oh-my-pi/pi-coding-agent/session/agent-trace-recorder";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

let dir: string;
let sessionFile: string;
let traceFile: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-trace-"));
	sessionFile = path.join(dir, "fixture-session.jsonl");
	traceFile = path.join(dir, "fixture-session", AGENT_TRACE_FILENAME);
});

afterEach(() => removeWithRetries(dir));

async function readTrace(): Promise<AgentTraceEntry[]> {
	return (await Bun.file(traceFile).text())
		.trim()
		.split("\n")
		.map(line => JSON.parse(line) as AgentTraceEntry);
}

describe("AgentTraceRecorder", () => {
	it("keeps exact redacted model evidence and correlated outcomes in a session-linked sidecar", async () => {
		const resolveSessionFile = () => sessionFile;
		const advisor = new AgentTraceRecorder(resolveSessionFile);
		const memory = new AgentTraceRecorder(resolveSessionFile);

		advisor.record({
			agent: "advisor",
			agentId: "reviewer",
			event: "model.request",
			traceId: "decision-1",
			details: {
				requestId: "request-1",
				model: { provider: "fixture", id: "fixture-model" },
				systemPrompt: "redacted advisor rules",
				userPrompt: "redacted review fixture",
			},
		});
		advisor.record({
			agent: "advisor",
			agentId: "reviewer",
			event: "model.response",
			traceId: "decision-1",
			details: {
				requestId: "request-1",
				status: "succeeded",
				visibleOutput: "fixture advice",
				usage: { input: 17, output: 4, totalTokens: 21 },
			},
		});
		memory.record({
			agent: "memory",
			agentId: "memory-worker",
			event: "queue.commit",
			traceId: "batch-1",
			parentTraceId: "source-session-1",
			details: { outcome: "applied", sourceSessionIds: ["source-session-1"] },
		});
		advisor.record({
			agent: "advisor",
			agentId: "reviewer",
			event: "delivery.accepted",
			traceId: "decision-1",
			details: { deliveryId: "delivery-1", target: "main" },
		});

		await Promise.all([advisor.close(), memory.close()]);

		const records = await readTrace();
		expect(records.map(({ agent, event, traceId }) => ({ agent, event, traceId }))).toEqual([
			{ agent: "advisor", event: "model.request", traceId: "decision-1" },
			{ agent: "advisor", event: "model.response", traceId: "decision-1" },
			{ agent: "memory", event: "queue.commit", traceId: "batch-1" },
			{ agent: "advisor", event: "delivery.accepted", traceId: "decision-1" },
		]);
		expect(records[0]).toMatchObject({
			schemaVersion: 1,
			sessionFile: "fixture-session.jsonl",
			agentId: "reviewer",
			details: {
				systemPrompt: "redacted advisor rules",
				userPrompt: "redacted review fixture",
			},
		});
		expect(records[1]).toMatchObject({
			traceId: "decision-1",
			details: { requestId: "request-1", status: "succeeded", visibleOutput: "fixture advice" },
		});
		expect(JSON.stringify(records)).not.toContain(dir);
	});

	it("does not create an unlinked trace when there is no session file", async () => {
		const recorder = new AgentTraceRecorder(() => undefined);
		recorder.record({
			agent: "advisor",
			agentId: "reviewer",
			event: "decision.skipped",
			traceId: "decision-no-session",
			details: { reason: "no-session" },
		});
		await recorder.close();

		expect(await Bun.file(traceFile).exists()).toBe(false);
	});
});
