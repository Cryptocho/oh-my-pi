import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as YAML from "yaml";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { normalizeMemoryName } from "./memories/documents";
import { PNG_SIGNATURE } from "./utils/png-encode";

export const DEFAULT_PROMPT_PRESET = "default";
export const PROMPT_PRESET_FILES = ["SYSTEM_TEMPLATE.md", "RULES.md", "WATCHDOG.md"] as const;
export type PromptPresetFile = (typeof PROMPT_PRESET_FILES)[number];

/** Optional per-preset runtime links. Unlike prompt files, this file never inherits from `default`. */
export interface PromptPresetConfig {
	modelPreset?: string;
	memory?: string;
}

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

/**
 * Read the selected preset's optional `preset.yml`. Its values are session-local;
 * a missing file means no links and is not merged with the default preset.
 */
export async function resolvePromptPresetConfig(agentDir: string, preset: string): Promise<PromptPresetConfig> {
	const directory = presetPath(agentDir, preset);
	if (!directory) throw new Error(`Invalid prompt preset name: ${preset}`);
	if (preset !== DEFAULT_PROMPT_PRESET && !(await isDirectory(directory))) {
		throw new Error(`Prompt preset not found: ${preset}`);
	}
	const file = path.join(directory, "preset.yml");
	if (!(await isRegularFile(file))) return {};

	let raw: unknown;
	try {
		raw = YAML.parse(await fs.readFile(file, "utf8"));
	} catch (error) {
		throw new Error(`Could not parse ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (raw === undefined) return {};
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error(`${file} must contain a mapping`);
	}

	const config: PromptPresetConfig = {};
	for (const field of ["modelPreset", "memory"] as const) {
		const value = (raw as Record<string, unknown>)[field];
		if (value === undefined) continue;
		if (typeof value !== "string" || value.trim() === "") {
			throw new Error(`${file}: ${field} must be a non-empty string`);
		}
		if (field === "memory") {
			try {
				config.memory = normalizeMemoryName(value);
			} catch (error) {
				throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
			}
		} else {
			config.modelPreset = value.trim();
		}
	}
	return config;
}

/** Read a preset's optional portrait without inheriting it from `default`. */
export async function resolvePromptPresetPortrait(agentDir: string, preset: string): Promise<ImageContent | undefined> {
	if (preset === DEFAULT_PROMPT_PRESET) return undefined;
	const directory = presetPath(agentDir, preset);
	if (!directory || !(await isDirectory(directory))) return undefined;
	const file = path.join(directory, "portrait.png");
	if (!(await isRegularFile(file))) return undefined;
	try {
		const data = await fs.readFile(file);
		if (
			data.length < PNG_SIGNATURE.length ||
			!data.subarray(0, PNG_SIGNATURE.length).every((byte, index) => byte === PNG_SIGNATURE[index])
		) {
			return undefined;
		}
		return { type: "image", data: data.toString("base64"), mimeType: "image/png" };
	} catch {
		return undefined;
	}
}
