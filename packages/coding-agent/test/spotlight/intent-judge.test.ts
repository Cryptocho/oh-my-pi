import { expect, test } from "bun:test";
import { SHAPE_INTENT_PROBE, SHAPE_PROBE } from "../../src/spotlight/shape/shape";
import { RecordingScorer } from "@oh-my-pi/pi-coding-agent/spotlight/scorer";
import { resolveToolCallIntent } from "@oh-my-pi/pi-coding-agent/job-widgets/intent";
import { buildCallContext } from "@oh-my-pi/pi-coding-agent/spotlight/context";
import type { CallContext } from "@oh-my-pi/pi-coding-agent/spotlight/types";
import type {
	SpotlightJudgeUsage,
	SpotlightRankReply,
	SpotlightRankRequest,
} from "@oh-my-pi/pi-coding-agent/spotlight/judge";

function fakeRanker(requests: SpotlightRankRequest[]) {
	const usage: SpotlightJudgeUsage = {
		calls: 0,
		failures: 0,
		attempts: 0,
		failedAttempts: 0,
		ms: 0,
		tokens: 0,
		outputTokens: 0,
		costUsd: 0,
	};
	return {
		model: "test/judge",
		usage,
		async rank(request: SpotlightRankRequest): Promise<SpotlightRankReply> {
			requests.push(request);
			usage.calls++;
			usage.ms++;
			usage.tokens += 5;
			return {
				scores: { line: request.items.map(() => 0.5) },
				ms: 1,
				requests: 1,
				failedRequests: 0,
				inputTokens: 5,
				outputTokens: 1,
				costUsd: 0.00001,
			};
		},
	};
}

const context = (intent: string): CallContext => ({
	task: "Inspect the worker logs",
	commands: ["tail worker.log"],
	said: "The request drops after reconnect.",
	intent,
	source: "tail worker.log",
});

test("tool-call intent reaches the batched judge state, and absent intent uses the generic probe", async () => {
	const requests: SpotlightRankRequest[] = [];
	const scorer = new RecordingScorer(fakeRanker(requests));
	const intent = "Why did the worker drop the reconnecting request?";

	await scorer.score(["connection closed by peer"], context(intent));
	await scorer.score(["connection closed by peer"], context(""));

	expect(requests).toHaveLength(2);
	expect(requests[0]).toMatchObject({
		state: {
			task: "Inspect the worker logs",
			commands: ["tail worker.log"],
			said: "The request drops after reconnect.",
			intent,
		},
		source: "tail worker.log",
		items: ["connection closed by peer"],
		questions: { line: SHAPE_INTENT_PROBE },
	});
	expect(requests[1]).toMatchObject({
		state: { intent: "" },
		questions: { line: SHAPE_PROBE },
	});
});

test("the shared judge context carries the task, call text, trimmed intent, and last three prior commands", () => {
	const toolCall = (id: string, command: string) => ({
		type: "toolCall" as const,
		id,
		name: "bash",
		arguments: { command },
	});
	const fullIntent = "Checking retry timing: Does http.py:42 honor Retry-After?";
	const messages = [
		{ role: "user", content: "fix the flaky test", timestamp: 0 },
		{ role: "assistant", content: [toolCall("a", "ls"), toolCall("b", "git status")] },
		{ role: "user", content: [{ type: "text", text: "steer" }], timestamp: 0 },
		{ role: "assistant", content: [{ type: "text", text: "Running it." }, toolCall("c", "bun test")] },
		{
			role: "assistant",
			content: [
				toolCall("d", "cat log"),
				{ type: "text", text: "Now the suite." },
				{ ...toolCall("now", "bun test --rerun"), intent: `  ${fullIntent}  ` },
				toolCall("later", "echo after"),
			],
		},
	] as never;

	const context = buildCallContext(messages, "now", "bun test --rerun", resolveToolCallIntent(messages, "now"));

	expect(context).toEqual({
		task: "fix the flaky test",
		said: "Now the suite.",
		intent: fullIntent,
		commands: ["git status", "bun test", "cat log"],
		source: "bun test --rerun",
	});
});
