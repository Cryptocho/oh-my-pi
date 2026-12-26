import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getConfigDirPaths } from "../config";

/** Turns raw file content (from `filePath`) into a config, or `null` to skip the file. */
export type ConfigFileAdapter<T> = (content: string, filePath: string) => T | null;

/** One entry of a config stack; `read` yields `null` for unreadable or rejected files. */
export interface ConfigFileSource<T> {
	read(): T | null;
}

/**
 * Read one JSON/YAML config file through `adapt`. Reading, parsing and rejecting
 * all happen inside one guard so an unreadable, malformed, or irrelevant file is
 * skipped instead of thrown. `adapt` receives the raw content because the YAML/JSON
 * split lives with the config files that consume this walk, not here.
 */
export function readConfigFile<T>(filePath: string, adapt: ConfigFileAdapter<T>): T | null {
	try {
		const content = fs.readFileSync(filePath, "utf-8");
		return adapt(content, filePath);
	} catch {
		return null;
	}
}

export interface ConfigFileSourcesOptions {
	/** Include project sources: cwd files and project config dirs. Default true. */
	project?: boolean;
}

/**
 * Config sources for base name `base` in priority order: cwd files, project
 * config dirs, user config dirs, then home-directory files. Lowest priority
 * comes last, so callers merge over a reversed list.
 */
export function configFileSources<T>(
	base: string,
	cwd: string,
	adapt: ConfigFileAdapter<T>,
	options: ConfigFileSourcesOptions = {},
): ConfigFileSource<T>[] {
	const filenames = [`${base}.json`, `.${base}.json`, `${base}.yaml`, `.${base}.yaml`, `${base}.yml`, `.${base}.yml`];
	const sources: ConfigFileSource<T>[] = [];
	const addDir = (dir: string): void => {
		for (const filename of filenames) {
			sources.push({ read: () => readConfigFile(path.join(dir, filename), adapt) });
		}
	};

	const project = options.project ?? true;
	if (project) {
		addDir(cwd);
		for (const dir of getConfigDirPaths("", { user: false, project: true, cwd })) addDir(dir);
	}

	for (const dir of getConfigDirPaths("", { user: true, project: false })) addDir(dir);

	addDir(os.homedir());

	return sources;
}
