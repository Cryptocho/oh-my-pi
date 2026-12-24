import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { APP_NAME, VERSION } from "@oh-my-pi/pi-utils/dirs";

const STABLE_RELEASE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function isEmbeddedExecutable(): boolean {
	// isCompiledBinary() also trusts PI_COMPILED from the runtime environment,
	// which would let source execution spoof this release identity.
	const url = import.meta.url;
	return url.includes("$bunfs") || url.includes("~BUN") || url.includes("%7EBUN");
}

/** Version identity compiled into a standalone release, independent of package VERSION. */
export function standaloneReleaseVersion(): string | undefined {
	if (!isEmbeddedExecutable()) return undefined;
	const version = process.env.OMP_RELEASE_VERSION;
	return version && STABLE_RELEASE_VERSION.test(version) ? version : undefined;
}

export let DISPLAY_VERSION = standaloneReleaseVersion() ?? VERSION;

/** Resolve the source checkout's HEAD when a startup or version display needs it. */
export async function refreshDisplayVersion(): Promise<string> {
	const releaseVersion = standaloneReleaseVersion();
	if (releaseVersion) {
		DISPLAY_VERSION = releaseVersion;
		return `${APP_NAME}/${releaseVersion}`;
	}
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
