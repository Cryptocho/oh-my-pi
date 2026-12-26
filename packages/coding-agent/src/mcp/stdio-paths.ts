import * as path from "node:path";

/**
 * Where a relative, path-like `command` is rooted by {@link resolveMCPStdioPaths}.
 *
 * - `"config-dir"` (default): the directory of the config file that declared the
 *   server. A config can use a path-like command such as `./bin/server` and a
 *   separate working directory without changing the command's base.
 * - `"cwd"`: the rooted `cwd`, falling back to the config dir when no `cwd` is
 *   set. This matches how the OS resolves a relative command against the
 *   subprocess's working directory, which is the Codex `config.toml` contract:
 *   `cwd = "server"`, `command = "./bin/mcp"` → `<configDir>/server/bin/mcp`.
 */
export type StdioCommandBase = "config-dir" | "cwd";

/**
 * Rebase relative filesystem values in a discovered MCP stdio server config
 * against the directory of the config file (`config.toml`) that declared them.
 *
 * - relative `cwd` → resolved against `configDir`;
 * - path-like `command` (`./`, `../`, or the Windows `.\`/`..\` forms) →
 *   resolved against the base selected by `commandBase` (see {@link StdioCommandBase});
 * - bare executables (`npx`, `uvx`, …) and absolute paths are left untouched.
 */
export function resolveMCPStdioPaths(
	config: { command?: string; cwd?: string },
	configDir: string,
	commandBase: StdioCommandBase = "config-dir",
): { command?: string; cwd?: string } {
	const resolved: { command?: string; cwd?: string } = {};
	if (typeof config.cwd === "string") {
		resolved.cwd = path.isAbsolute(config.cwd) ? config.cwd : path.resolve(configDir, config.cwd);
	}
	if (config.command !== undefined) {
		const isPathLike = /^\.\.?[/\\]/.test(config.command);
		const base = commandBase === "cwd" ? (resolved.cwd ?? configDir) : configDir;
		resolved.command = isPathLike ? path.resolve(base, config.command) : config.command;
	}
	return resolved;
}
