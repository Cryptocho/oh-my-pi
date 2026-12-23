import * as fs from "node:fs/promises";
import * as path from "node:path";

export const DEFAULT_PROMPT_PRESET = "default";
export const PROMPT_PRESET_FILES = ["SYSTEM_TEMPLATE.md", "RULES.md", "WATCHDOG.md"] as const;
export type PromptPresetFile = (typeof PROMPT_PRESET_FILES)[number];

/**
 * Preset names are single directory names. Unicode names are supported, but
 * path separators and dot segments are not.
 */
export function isPromptPresetName(name: string): boolean {
	return /^[\p{L}\p{N}_-]+$/u.test(name);
}

function presetPath(agentDir: string, name: string): string | undefined {
	if (!isPromptPresetName(name)) return undefined;
	const root = path.resolve(agentDir, "prompts");
	const candidate = path.resolve(root, name);
	const relative = path.relative(root, candidate);
	if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
	return candidate;
}

async function isDirectory(directory: string): Promise<boolean> {
	try {
		return (await fs.lstat(directory)).isDirectory();
	} catch {
		return false;
	}
}

async function isRegularFile(file: string): Promise<boolean> {
	try {
		return (await fs.lstat(file)).isFile();
	} catch {
		return false;
	}
}

/** Lists available preset folders, always including the built-in `default` choice. */
export async function listPromptPresets(agentDir: string): Promise<string[]> {
	const root = path.resolve(agentDir, "prompts");
	let names: string[] = [];
	try {
		const entries = await fs.readdir(root, { withFileTypes: true });
		names = entries.filter(entry => entry.isDirectory() && isPromptPresetName(entry.name)).map(entry => entry.name);
	} catch {
		// The default choice remains valid even before the user creates its folder.
	}
	return [...new Set([DEFAULT_PROMPT_PRESET, ...names])].sort((a, b) =>
		a === DEFAULT_PROMPT_PRESET ? -1 : b === DEFAULT_PROMPT_PRESET ? 1 : a.localeCompare(b),
	);
}

/** Whether a name is selectable; `default` is the implicit empty-preset fallback. */
export async function hasPromptPreset(agentDir: string, name: string): Promise<boolean> {
	if (name === DEFAULT_PROMPT_PRESET) return true;
	const directory = presetPath(agentDir, name);
	return directory !== undefined && isDirectory(directory);
}

/**
 * Resolve one of the three supported files from a preset. Missing files inherit
 * from `default`; the legacy agent root is deliberately never consulted.
 */
export async function resolvePromptPresetFile(
	agentDir: string,
	preset: string,
	file: PromptPresetFile,
): Promise<string | undefined> {
	if (!PROMPT_PRESET_FILES.includes(file)) return undefined;
	const directory = presetPath(agentDir, preset);
	if (!directory || !(await isDirectory(directory))) return undefined;
	const candidate = path.join(directory, file);
	if (await isRegularFile(candidate)) return candidate;
	// Missing selected file inherits from default.
	if (preset === DEFAULT_PROMPT_PRESET) return undefined;
	const defaultDirectory = presetPath(agentDir, DEFAULT_PROMPT_PRESET);
	if (!defaultDirectory || !(await isDirectory(defaultDirectory))) return undefined;
	const fallback = path.join(defaultDirectory, file);
	return (await isRegularFile(fallback)) ? fallback : undefined;
}
