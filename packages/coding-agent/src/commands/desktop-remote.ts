import { getAgentDir } from "@oh-my-pi/pi-utils";
import { Command } from "@oh-my-pi/pi-utils/cli";
import { runDesktopRemoteStdio } from "../desktop-remote/backend";

/** Private stdio service used by the Qt desktop application's RemoteClient. */
export default class DesktopRemote extends Command {
	static description = "Internal OMP Desktop Remote client service";
	static hidden = true;
	static args = {};
	static flags = {};

	async run(): Promise<void> {
		await runDesktopRemoteStdio(getAgentDir());
	}
}
