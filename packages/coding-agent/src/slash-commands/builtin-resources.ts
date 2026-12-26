import { clearThen } from "./helpers/spec-handlers";
import type { SlashCommandSpec } from "./types";

/** Open the TUI controls for native OMP resources. */
export const BUILTIN_RESOURCES_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "resources",
		icon: "package",
		description: "Browse and manage built-in OMP resources",
		handle: async (_command, runtime) => {
			await runtime.output(
				[
					"Native resources: built-in and managed skills, Markdown slash commands, task-agent definitions, MCP servers, rules, and themes.",
					"Use /resources in the interactive TUI to manage them; /reload refreshes built-in resources.",
				].join("\n"),
			);
		},
		handleTui: clearThen(async ctx => {
			await ctx.showResourcesDashboard();
		}),
	},
];
