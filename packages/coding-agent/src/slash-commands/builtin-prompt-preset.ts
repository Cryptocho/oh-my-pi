import { hasPromptPreset, isPromptPresetName, listPromptPresets } from "../prompt-presets";
import type { SlashCommandSpec } from "./types";

const PROMPT_PRESET_USAGE = "Usage: /promptpreset [name]";

export const BUILTIN_PROMPT_PRESET_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "promptpreset",
		icon: "settings",
		description: "Show or switch this session's user prompt preset",
		allowArgs: true,
		inlineHint: "[name]",
		handle: async (command, runtime) => {
			const name = command.args.trim();
			if (!name) {
				const presets = await listPromptPresets(runtime.settings.getAgentDir());
				await runtime.output(
					`Prompt preset: ${runtime.session.promptPreset}\nAvailable presets: ${presets.join(", ")}`,
				);
				return;
			}
			if (!isPromptPresetName(name) || !(await hasPromptPreset(runtime.settings.getAgentDir(), name))) {
				await (runtime.warn ?? runtime.output)(
					isPromptPresetName(name)
						? `Unknown prompt preset "${name}". ${PROMPT_PRESET_USAGE}`
						: `Invalid prompt preset name. ${PROMPT_PRESET_USAGE}`,
				);
				return;
			}
			try {
				await runtime.session.setPromptPreset(name);
				await runtime.output(`Prompt preset: ${name}`);
			} catch (error) {
				await (runtime.warn ?? runtime.output)(
					`Failed to switch prompt preset: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		},
	},
];
