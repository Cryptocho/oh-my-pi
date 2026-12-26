/**
 * Session listeners must see provider events in emission order, including an
 * instant classifier refusal whose start and end arrive in one tick.
 */
import { expect, it } from "bun:test";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

it("delivers message_start before message_end", async () => {
	const { session } = h.create({
		mock: {
			responses: [
				{
					stopReason: "error",
					stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
					errorMessage: "Refusal (cyber): Declined.",
				},
			],
		},
		settings: {
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
		},
		defaultRole: true,
	});
	const order: string[] = [];
	session.subscribe(event => {
		if (event.type === "message_start" || event.type === "message_end")
			order.push(`${event.type}:${event.message.role}`);
	});

	await session.prompt("Trigger instant refusal");
	await session.waitForIdle();

	for (const role of ["user", "assistant"]) {
		const startIndex = order.indexOf(`message_start:${role}`);
		expect(startIndex).toBeGreaterThanOrEqual(0);
		expect(order.indexOf(`message_end:${role}`)).toBeGreaterThan(startIndex);
	}
});

it("preserves every completion from a batch of exclusive todo calls", async () => {
	const tasks = ["one", "two", "three", "four", "five", "six"];
	const calls: ToolCall[] = tasks.map((task, index) => ({
		type: "toolCall",
		id: `todo-${index}`,
		name: "todo",
		arguments: { op: "done", task },
	}));
	const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "tools.commands": false });
	const ref: { session?: AgentSession } = {};
	const todo = new TodoTool({
		cwd: h.dir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings,
		getTodoPhases: () => ref.session?.getTodoPhases() ?? [],
		setTodoPhases: phases => ref.session?.setTodoPhases(phases),
	});
	const created = h.create({
		tools: [todo],
		mock: { responses: [{ content: calls }, { content: ["Done"] }] },
		settings,
		defaultRole: true,
	});
	const session = created.session;
	ref.session = session;
	session.setTodoPhases([
		{
			name: "Execution",
			tasks: tasks.map((content, index) => ({ content, status: index === 0 ? "in_progress" : "pending" })),
		},
	]);

	await session.prompt("Complete every task");
	await session.waitForIdle();

	const toolResults = created.agent.state.messages.filter(message => message.role === "toolResult");
	expect(toolResults.map(result => result.toolName)).toEqual(tasks.map(() => "todo"));
	expect(session.getTodoPhases()[0]?.tasks.map(task => task.status)).toEqual(tasks.map(() => "completed"));
});
