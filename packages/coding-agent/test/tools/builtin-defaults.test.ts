import { expect, test } from "bun:test";
import { resolveBuiltinToolPlan } from "@oh-my-pi/pi-coding-agent/tools";
import { BUILTIN_TOOL_HELP, BUILTIN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import { toolSession } from "../helpers/tcodingagen12";

// `omp --help` groups tools by this map; it must match what a default session actually gets.
test("matches the tools a top-level session allows under default settings", async () => {
	const plan = await resolveBuiltinToolPlan(toolSession({ hasUI: true }));
	// `detected` tools depend on host capabilities, such as judge availability.
	const settled = BUILTIN_TOOL_NAMES.filter(name => BUILTIN_TOOL_HELP[name].defaultState !== "detected");
	const actual = Object.fromEntries(settled.map(name => [name, plan.isAllowed(name) ? "on" : "off"]));
	const declared = Object.fromEntries(settled.map(name => [name, BUILTIN_TOOL_HELP[name].defaultState]));
	expect(actual).toEqual(declared);
});

test("makes the goal tool available to the top-level default without widening explicit or child lists", async () => {
	const defaults = await resolveBuiltinToolPlan(toolSession({ hasUI: true }));
	expect(defaults.names).toContain("goal");

	const explicit = await resolveBuiltinToolPlan(toolSession({ hasUI: true }), ["read"]);
	expect(explicit.names).not.toContain("goal");

	const child = await resolveBuiltinToolPlan(toolSession({ hasUI: true, restrictToolNames: true }), ["read", "goal"]);
	expect(child.names).not.toContain("goal");

	const unrestrictedChild = await resolveBuiltinToolPlan(toolSession({ hasUI: true, taskDepth: 1 }), ["read", "goal"]);
	expect(unrestrictedChild.names).not.toContain("goal");

	const prefixOnlyChild = await resolveBuiltinToolPlan(toolSession({ hasUI: true, isSubagentSession: true }), [
		"read",
		"goal",
	]);
	expect(prefixOnlyChild.names).not.toContain("goal");
});
