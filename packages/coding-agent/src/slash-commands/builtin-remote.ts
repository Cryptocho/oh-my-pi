import { clearSubmittedText } from "./helpers/draft";
import type { SlashCommandSpec } from "./types";

export const BUILTIN_REMOTE_SLASH_COMMANDS: readonly SlashCommandSpec[] = [
	{
		name: "remote",
		description: "Pair and manage this computer's OMP Remote connection",
		allowArgs: true,
		subcommands: [
			{ name: "setup", description: "Activate this desktop and pair a phone" },
			{ name: "pair", description: "Show a new short-lived phone pairing code" },
			{ name: "cancel", description: "Cancel the pending phone pairing code" },
			{ name: "status", description: "Show connection and active control status" },
			{ name: "enable", description: "Enable this computer's remote access" },
			{ name: "disable", description: "Disable remote access and disconnect" },
			{ name: "devices", description: "List and revoke paired devices" },
			{ name: "revoke-control", description: "Revoke an active session control grant" },
		],
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleRemoteCommand(command.args);
		},
	},
];
