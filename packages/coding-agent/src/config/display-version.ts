import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";

export let DISPLAY_VERSION = VERSION;

/** Resolve the source checkout's HEAD when a startup or version display needs it. */
export async function refreshDisplayVersion(): Promise<string> {
	try {
		const head = await vcs.git(import.meta.dir)?.headSha();
		DISPLAY_VERSION = head?.match(/^[0-9a-f]{10,}$/i) ? head.slice(0, 10) : VERSION;
	} catch {
		DISPLAY_VERSION = VERSION;
	}
	return DISPLAY_VERSION;
}

export function welcomeVersion(version: string): string {
	return version === VERSION ? DISPLAY_VERSION : `v${version}`;
}
