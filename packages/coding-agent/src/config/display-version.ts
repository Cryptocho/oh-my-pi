import { VERSION } from "@oh-my-pi/pi-utils/dirs";

export const DISPLAY_VERSION = "lts";

export function welcomeVersion(version: string): string {
	return version === VERSION ? DISPLAY_VERSION : `v${version}`;
}
