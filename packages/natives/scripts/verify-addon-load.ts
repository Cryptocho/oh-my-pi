import * as path from "node:path";

/** The closing explanation appended to a failed host-load probe. */
export const ADDON_LOAD_FAILURE_EXPLANATION =
	"The addon was produced and installed successfully, so this is a defect in the build that made it, " +
	"not in the loader that rejected it.";

/** Bound one load probe: addon initialization must not hang the native build. */
export const ADDON_LOAD_PROBE_TIMEOUT_MS = 60_000;

/** Confirm that a freshly built host addon can be loaded and reports its expected version. */
export async function verifyHostAddonLoads(
	destPath: string,
	timeoutMs: number = ADDON_LOAD_PROBE_TIMEOUT_MS,
	expectedVersion?: string,
): Promise<void> {
	const versionCheck =
		expectedVersion === undefined
			? ""
			: `const reported = typeof m.exports.__piNativesBuildVersion === "function" ? m.exports.__piNativesBuildVersion() : undefined; ` +
				`if (reported !== ${JSON.stringify(expectedVersion)}) { console.error("addon reports build version " + JSON.stringify(reported) + ", expected " + ${JSON.stringify(JSON.stringify(expectedVersion))}); process.exit(1); }`;
	const probe =
		`const m = { exports: {} }; try { process.dlopen(m, ${JSON.stringify(destPath)}); } ` +
		"catch (error) { console.error(error && error.message ? error.message : String(error)); process.exit(1); } " +
		versionCheck;
	const proc = Bun.spawn([process.execPath, "-e", probe], { stdout: "ignore", stderr: "pipe" });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill("SIGKILL");
	}, timeoutMs);
	let exitCode: number;
	let stderr: string;
	try {
		[exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	} finally {
		clearTimeout(timer);
	}
	const header = `built addon ${path.basename(destPath)} cannot be loaded on this host (${process.platform}-${process.arch})`;
	if (timedOut) {
		throw new Error(
			`${header}: loading did not finish within ${timeoutMs / 1000}s.\n${ADDON_LOAD_FAILURE_EXPLANATION}`,
		);
	}
	if (exitCode === 0) return;
	throw new Error(`${header}:\n${stderr.trim()}\n${ADDON_LOAD_FAILURE_EXPLANATION}`);
}
