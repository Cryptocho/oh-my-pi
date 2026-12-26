import { afterEach, beforeEach, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";

const ENV_KEYS = ["HOME", "USERPROFILE", "OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR"] as const;

/** Drop filesystem reads between tests that share a temporary home. */
export function clearDiscoveryCaches(): void {
	clearFsCache();
}

/**
 * Registers hooks giving each test a fresh realpath'd temp HOME (env + os.homedir)
 * and an agent dir at `<home>/.omp/agent`, restoring env, dirs and caches afterwards.
 */
export function useTempHome(prefix: string): { readonly home: string } {
	const state = { home: "" };
	const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
	beforeEach(async () => {
		clearDiscoveryCaches();
		for (const key of ENV_KEYS) saved[key] = process.env[key];
		state.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
		process.env.HOME = state.home;
		process.env.USERPROFILE = state.home;
		vi.spyOn(os, "homedir").mockReturnValue(state.home);
		setAgentDir(path.join(state.home, ".omp", "agent"));
	});
	afterEach(async () => {
		clearDiscoveryCaches();
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) {
			const value = saved[key];
			if (value === undefined) {
				delete process.env[key];
				delete Bun.env[key];
			} else {
				process.env[key] = value;
				Bun.env[key] = value;
			}
		}
		__resetDirsFromEnvForTests();
		await removeWithRetries(state.home);
	});
	return state;
}

/** Writes each `relative path → content` under `root`, creating parent directories. */
export async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
	await Promise.all(Object.entries(files).map(([rel, content]) => Bun.write(path.join(root, rel), content)));
}

/** SKILL.md text with the given frontmatter lines (or name/description pair). */
export function skillMd(frontmatter: string, body = "Body"): string {
	return `---\n${frontmatter}\n---\n${body}\n`;
}
