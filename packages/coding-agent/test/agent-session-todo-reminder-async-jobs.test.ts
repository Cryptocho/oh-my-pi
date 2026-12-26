import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import { assistantMessage, emitTurnEnd, useSessionHarness } from "./helpers/agent-session-8";

/**
 * A background async job owned by this agent re-wakes the run when its result is delivered, so a
 * text-only stop with such a job in flight pauses the run instead of ending it. The todo reminder
 * (`#checkTodoCompletion`) must stay silent until the job completes and its delivery drains.
 * Jobs of other agents do not defer.
 *
 * Negative assertions rely on `waitForIdle()`: the `agent_end` handler and anything it schedules
 * register as tracked post-prompt tasks before their first await, so once it resolves the settle has
 * decided whether to fire the stop-time passes.
 */
describe("AgentSession todo reminder async-job deferral", () => {
	const harness = useSessionHarness();
	let manager: AsyncJobManager;
	const gates: Array<PromiseWithResolvers<string>> = [];

	afterEach(async () => {
		for (const gate of gates.splice(0)) gate.resolve("done");
		manager.cancelAll();
		await manager.dispose();
	});

	function setup() {
		manager = new AsyncJobManager({});
		const settings = { "todo.enabled": true, "todo.reminders": true, "todo.remindersMax": 3 };
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const todo = new TodoTool({
			cwd: harness.cwd,
			hasUI: false,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(settings),
		});
		const { session } = harness.create({
			settings,
			sessionManager,
			tools: [todo],
			config: { agentId: "Main", asyncJobManager: manager },
		});
		// No-op sink: these tests exercise the async-wake deferral gates, not result injection.
		manager.registerDeliverySink("Main", () => {});
		session.setTodoPhases([{ name: "Pending review", tasks: [{ content: "Slice 81", status: "pending" }] }]);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		const reminderAttempts: number[] = [];
		/** `yielded` of every `agent_pause`. */
		const pauses: boolean[] = [];
		let agentEnds = 0;
		session.subscribe(event => {
			if (event.type === "todo_reminder") reminderAttempts.push(event.attempt);
			if (event.type === "agent_pause") pauses.push(event.yielded);
			if (event.type === "agent_end") agentEnds++;
		});

		return {
			session,
			continueSpy,
			reminderAttempts,
			pauses,
			agentEnds: () => agentEnds,
			/** Registers a job that keeps running until the returned drain completes it and its delivery. */
			startJob(ownerId: string) {
				const gate = Promise.withResolvers<string>();
				gates.push(gate);
				manager.register("bash", `gated job owned by ${ownerId}`, async () => await gate.promise, { ownerId });
				return async () => {
					gate.resolve("done");
					await manager.waitForAll();
					await manager.drainDeliveries();
				};
			},
			async stop() {
				emitTurnEnd(session.agent, assistantMessage("paused at your instruction"));
				await session.waitForIdle();
			},
		};
	}

	it("defers the reminder while an owned job runs and fires it once the job's delivery drains", async () => {
		const t = setup();
		const drain = t.startJob("Main");

		await t.stop();
		expect(t.reminderAttempts).toEqual([]);
		expect(t.continueSpy).not.toHaveBeenCalled();
		// The model yielded and only the job's result can resume the run: it pauses, open.
		expect(t.pauses).toEqual([true]);
		expect(t.agentEnds()).toBe(0);
		expect(t.session.isRunActive).toBe(true);
		expect(t.session.wakeSources?.jobs).toHaveLength(1);
		await drain();
		await t.stop();
		expect(t.reminderAttempts).toEqual([1]);
	});

	it("does not defer for a running job owned by a different agent", async () => {
		const t = setup();
		t.startJob("OtherAgent");

		await t.stop();
		expect(t.reminderAttempts).toEqual([1]);
		// The reminder is the agent's own continuation: the loop pauses without yielding; the mocked
		// continue never starts a loop, so the run ends once.
		expect(t.pauses).toEqual([false]);
		expect(t.agentEnds()).toBe(1);
	});
});
