/**
 * Helper for wiring the `getCommands` action of {@link ExtensionAPI}.
 *
 * Centralizes the union over the three slash-command sources the runtime
 * exposes so the five wiring sites (interactive UI, ACP, RPC, print, child
 * task executor) cannot drift:
 *   - built-in extension commands (`source: "extension"`)
 *   - bundled command implementations and MCP prompts (`source: "prompt"`)
 *   - skill commands derived from `session.skills`, gated on
 *     `skillsSettings.enableSkillCommands` (`source: "skill"`)
 *
 * Built-in slash commands are intentionally excluded; `getCommands()` is the
 * surface builtins use to discover dynamic commands they did not register
 * themselves. Each frontend (interactive-mode, ACP) prepends its own builtins.
 */
import type { SkillsSettings } from "../settings";
import type * as BuiltinRegistry from "../../slash-commands/builtin-registry";
import type { LoadedCustomCommand } from "../custom-commands";
import { getSkillSlashCommandName, type Skill } from "../skills";
import type { SlashCommandInfo } from "../slash-commands";
import type { ExtensionRunner } from "./runner";

interface CommandsCapableSession {
	readonly customCommands: ReadonlyArray<LoadedCustomCommand>;
	readonly skills: ReadonlyArray<Skill>;
	readonly skillsSettings?: SkillsSettings;
}

export function getSessionSlashCommands(
	session: CommandsCapableSession,
	runner: ExtensionRunner | undefined,
): SlashCommandInfo[] {
	const out: SlashCommandInfo[] = [];

	if (runner) {
		// Wiring this callback does not need command implementations; listing commands does.
		const {
			BUILTIN_SLASH_COMMAND_RESERVED_NAMES,
		}: typeof BuiltinRegistry = require("../../slash-commands/builtin-registry");
		for (const cmd of runner.getRegisteredCommands(BUILTIN_SLASH_COMMAND_RESERVED_NAMES)) {
			out.push({
				name: cmd.name,
				description: cmd.description,
				source: "extension",
			});
		}
	}

	for (const cmd of session.customCommands) {
		out.push({
			name: cmd.command.name,
			description: cmd.command.description,
			source: "prompt",
			path: cmd.resolvedPath,
		});
	}

	if (session.skillsSettings?.enableSkillCommands) {
		for (const skill of session.skills) {
			out.push({
				name: getSkillSlashCommandName(skill),
				description: skill.description || undefined,
				source: "skill",
				path: skill.filePath,
			});
		}
	}

	return out;
}
