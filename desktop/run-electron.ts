import * as fs from "node:fs/promises";
import * as path from "node:path";

const desktopRoot = import.meta.dir;
const electronRoot = path.join(desktopRoot, "node_modules", "electron");
const installedBinary = (await Bun.file(path.join(electronRoot, "path.txt")).text()).trim();
if (!installedBinary || path.isAbsolute(installedBinary) || installedBinary.split(/[\\/]/).includes("..")) {
	throw new Error("Electron is not installed. Run `bun install --frozen-lockfile` in desktop/.");
}

const electronBinary = path.join(electronRoot, "dist", installedBinary);
await fs.access(electronBinary);
const args = process.argv.slice(2);
const appArguments = args[0] === "--" ? args.slice(1) : args;
const child = Bun.spawn([electronBinary, desktopRoot, "--", ...appArguments], {
	cwd: desktopRoot,
	env: process.env,
	stdin: "inherit",
	stdout: "inherit",
	stderr: "inherit",
});
process.exitCode = await child.exited;
