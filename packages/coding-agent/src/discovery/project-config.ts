import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	getBaseConfigRoot,
	getConfigDirName,
	normalizePathForComparison,
} from "@oh-my-pi/pi-utils";

/** Resolve the project config directory for managed per-project resources. */
export async function resolveProjectConfigDir(cwd: string): Promise<string | undefined> {
	const ceilings = getProjectDiscoveryCeilings();
	const projectDir = await resolveProjectConfigRoot(path.resolve(cwd), ceilings);
	if (projectDir) return projectDir;

	const resolvedCwd = path.resolve(cwd);
	if (
		ceilings.has(normalizePathForComparison(resolvedCwd)) ||
		isUserConfigRoot(resolvedCwd) ||
		(await isForeignUserConfigRoot(resolvedCwd, CONFIG_DIR_NAME))
	) {
		return undefined;
	}
	return projectConfigDir(resolvedCwd);
}

export function getProjectDiscoveryCeilings(): ReadonlySet<string> {
	const ceilings = new Set<string>();
	ceilings.add(normalizePathForComparison(os.homedir()));
	ceilings.add(normalizePathForComparison(os.tmpdir()));
	if (process.platform !== "win32") {
		ceilings.add(normalizePathForComparison("/tmp"));
		ceilings.add(normalizePathForComparison("/var/tmp"));
	}
	return ceilings;
}

export function isUserConfigRoot(root: string): boolean {
	const configDir = normalizePathForComparison(path.join(root, CONFIG_DIR_NAME));
	return configDir === normalizePathForComparison(getBaseConfigRoot());
}

export async function isForeignUserConfigRoot(root: string, configDirName: string): Promise<boolean> {
	try {
		const agentDir = path.join(root, configDirName, "agent");
		const stat = await fs.stat(agentDir);
		return stat.isDirectory() && normalizePathForComparison(agentDir) !== normalizePathForComparison(getAgentDir());
	} catch {
		return false;
	}
}

async function resolveProjectConfigRoot(cwd: string, ceilings: ReadonlySet<string>): Promise<string | null> {
	let nearestGitRoot: string | null = null;
	let gitAnchor: string | null = null;
	let dir = cwd;
	while (!ceilings.has(normalizePathForComparison(dir))) {
		try {
			await fs.stat(path.join(dir, ".git"));
			nearestGitRoot ??= dir;
			if (!isUserConfigRoot(dir)) {
				gitAnchor = dir;
				break;
			}
		} catch {
			// No .git entry at this level.
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}

	let aboveGitRoot = nearestGitRoot === null;
	dir = cwd;
	while (!ceilings.has(normalizePathForComparison(dir))) {
		try {
			const stat = await fs.stat(path.join(dir, CONFIG_DIR_NAME));
			if (
				stat.isDirectory() &&
				!isUserConfigRoot(dir) &&
				(!aboveGitRoot || !(await isForeignUserConfigRoot(dir, CONFIG_DIR_NAME)))
			) {
				return projectConfigDir(dir);
			}
		} catch {
			// No project config directory at this level.
		}

		const legacy = await legacyProjectConfigDir(dir);
		if (legacy && !isUserConfigRoot(dir)) return legacy;
		if (dir === nearestGitRoot) aboveGitRoot = true;
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}

	return gitAnchor ? projectConfigDir(gitAnchor) : null;
}

async function projectConfigDir(root: string): Promise<string> {
	const current = path.join(root, CONFIG_DIR_NAME);
	if (await hasProjectSkillsInstallState(current)) return current;
	return (await legacyProjectConfigDir(root)) ?? current;
}

async function legacyProjectConfigDir(root: string): Promise<string | undefined> {
	const name = getConfigDirName();
	if (name === CONFIG_DIR_NAME) return undefined;
	const dir = path.join(root, name);
	const relative = path.relative(root, dir);
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
	if (normalizePathForComparison(dir) === normalizePathForComparison(getBaseConfigRoot())) return undefined;
	return (await hasProjectSkillsInstallState(dir)) ? dir : undefined;
}

async function hasProjectSkillsInstallState(configDir: string): Promise<boolean> {
	for (const file of ["skills.json", "skills.lock.json"]) {
		try {
			await fs.access(path.join(configDir, file));
			return true;
		} catch {
			// Check the next Skillshare manifest file.
		}
	}
	return false;
}
