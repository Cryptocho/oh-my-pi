import { expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgGoalEnabled } from "@oh-my-pi/pi-coding-agent/goals/settings";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";

it.each([[true], [false]])("enables the goal tool at startup or after launch (#9444; startup: %s)", async atStartup => {
	const state = beginSettingsTest();
	try {
		await using kit = new LeanSessionKit("omp-goal-", { keys: ["anthropic"] });
		const settings = await Settings.init({ inMemory: true, cwd: kit.dir.path() });
		cfgGoalEnabled.set(settings, atStartup);
		const session = await kit.start({ settings, model: getBundledModel("anthropic", "claude-sonnet-4-5") });
		expect(session.getEnabledToolNames().includes("goal")).toBe(atStartup);
		if (!atStartup) {
			cfgGoalEnabled.set(settings, true);
			await session.reconcileBuiltinTools();
		}

		expect(session.getEnabledToolNames()).toContain("goal");
		const goal = session.agent.state.tools.find(tool => tool.name === "goal");
		if (!goal) throw new Error("Goal missing from the unrestricted top-level tool set");
		const result = await goal.execute("goal-create", { op: "create", objective: "test goal" });
		expect(result.isError ?? false).toBe(false);
		expect(result.content).toContainEqual({ type: "text", text: expect.stringContaining("test goal") });
		cfgGoalEnabled.set(settings, false);
		await session.reconcileBuiltinTools();
		expect(session.getEnabledToolNames()).not.toContain("goal");
		expect(session.getGoalModeState()).toMatchObject({ enabled: false, goal: { status: "paused" } });
		cfgGoalEnabled.set(settings, true);
		await session.reconcileBuiltinTools();
		expect(session.getEnabledToolNames()).toContain("goal");
		await goal.execute("goal-drop", { op: "drop" });
		expect(session.getEnabledToolNames()).toContain("goal");
		const replacement = await goal.execute("goal-recreate", { op: "create", objective: "next goal" });
		expect(replacement.details).toMatchObject({ goal: { objective: "next goal", status: "active" } });
		await goal.execute("goal-complete", { op: "complete" });
		expect(session.getEnabledToolNames()).toContain("goal");
		const afterComplete = await goal.execute("goal-after-complete", { op: "create", objective: "another goal" });
		expect(afterComplete.details).toMatchObject({ goal: { objective: "another goal", status: "active" } });
	} finally {
		restoreSettingsTestState(state);
	}
});

it("does not expose goal to an unrestricted child session", async () => {
	const state = beginSettingsTest();
	try {
		await using kit = new LeanSessionKit("omp-goal-child-", { keys: ["anthropic"] });
		const settings = await Settings.init({ inMemory: true, cwd: kit.dir.path() });
		const session = await kit.start({
			settings,
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			taskDepth: 1,
			toolNames: ["read", "goal"],
		});

		expect(session.getEnabledToolNames()).not.toContain("goal");
		expect(session.agent.state.tools.map(tool => tool.name)).not.toContain("goal");
	} finally {
		restoreSettingsTestState(state);
	}
});

it("does not expose goal to a prefix-only unrestricted child session", async () => {
	const state = beginSettingsTest();
	try {
		await using kit = new LeanSessionKit("omp-goal-prefix-child-", { keys: ["anthropic"] });
		const settings = await Settings.init({ inMemory: true, cwd: kit.dir.path() });
		const session = await kit.start({
			settings,
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			parentTaskPrefix: "root-task",
			toolNames: ["read", "goal"],
		});

		expect(session.getEnabledToolNames()).not.toContain("goal");
		expect(session.agent.state.tools.map(tool => tool.name)).not.toContain("goal");
	} finally {
		restoreSettingsTestState(state);
	}
});
