import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { structuredPatchHunks } from "@oh-my-pi/pi-natives";
import { isEnoent, isEnotdir, prompt } from "@oh-my-pi/pi-utils";
import contextUpdateTemplate from "../prompts/system/context-update.md" with { type: "text" };

export interface ContextSourceSnapshot {
	key: string;
	label: string;
	content: string;
	audience: "main" | "advisor" | "both";
	advisorName?: string;
}

export function contextFileSources(
	files: readonly { path: string; content: string }[],
	audience: ContextSourceSnapshot["audience"] = "both",
): ContextSourceSnapshot[] {
	return files.map(file => ({
		key: `context:${path.resolve(file.path)}`,
		label: file.path,
		content: file.content,
		audience,
	}));
}

export function stickyRuleSources(
	rules: readonly { path: string; content: string; alwaysApply?: boolean }[],
): ContextSourceSnapshot[] {
	return rules
		.filter(rule => path.basename(rule.path) === "RULES.md" && rule.alwaysApply === true)
		.map(rule => ({
			key: `rule:${path.resolve(rule.path)}`,
			label: rule.path,
			content: rule.content,
			audience: "main",
		}));
}

export function watchdogContextSources(files: readonly { path: string; content: string }[]): ContextSourceSnapshot[] {
	return files.map(file => ({
		key: `watchdog:${path.resolve(file.path)}`,
		label: file.path,
		content: file.content,
		audience: "advisor",
	}));
}

export function watchdogConfigSources(config: {
	sharedInstructions?: string;
	advisors: readonly { name: string; instructions?: string }[];
}): ContextSourceSnapshot[] {
	const sources: ContextSourceSnapshot[] = [];
	if (config.sharedInstructions?.trim()) {
		sources.push({
			key: "watchdog-config:shared",
			label: "WATCHDOG.yml shared instructions",
			content: config.sharedInstructions.trim(),
			audience: "advisor",
		});
	}
	for (const advisor of config.advisors) {
		if (!advisor.instructions?.trim()) continue;
		sources.push({
			key: `watchdog-config:advisor:${advisor.name}`,
			label: `WATCHDOG.yml instructions for ${advisor.name}`,
			content: advisor.instructions.trim(),
			audience: "advisor",
			advisorName: advisor.name,
		});
	}
	return sources;
}

export function memoryDocumentSources(
	snapshot: { global: string; project: string },
	globalPath: string,
	projectPath: string,
	audience: ContextSourceSnapshot["audience"] = "both",
): ContextSourceSnapshot[] {
	return [
		{
			key: `memory:global:${path.resolve(globalPath)}`,
			label: `global memory (${globalPath})`,
			content: snapshot.global,
			audience,
		},
		{
			key: `memory:project:${path.resolve(projectPath)}`,
			label: `project memory (${projectPath})`,
			content: snapshot.project,
			audience,
		},
	].filter(source => source.content.length > 0);
}

export function contextSourceStateValue(source: ContextSourceSnapshot, _audience: "main" | "advisor"): string {
	return contextSourceFingerprint(source.content);
}

/** Main context/rule baselines are retained once so resumed updates stay cumulative. */
export function contextSourceBaselineValue(source: ContextSourceSnapshot, audience: "main" | "advisor"): string {
	return audience === "main" &&
		!source.key.startsWith("memory:") &&
		!source.key.startsWith("watchdog:") &&
		!source.key.startsWith("system-template:")
		? source.content
		: contextSourceFingerprint(source.content);
}

/** Compact source patch used in the durable event's provider-facing content. */
export function renderContextSourceDelta(source: string, before: string | null, after: string | null): string {
	if (before === after) return prompt.render(contextUpdateTemplate, { source, reset: true, delta: "" }).trim();
	if (after === null) return prompt.render(contextUpdateTemplate, { source, removed: true, delta: "" }).trim();
	const hunks = structuredPatchHunks(before ?? "", after, 2);
	const delta = hunks
		.map(
			hunk =>
				`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join("\n")}`,
		)
		.join("\n…\n");
	const text =
		delta || (before === null ? after : "The source changed only in its final newline or other formatting.");
	return prompt.render(contextUpdateTemplate, { source, delta: text }).trim();
}

/** Stable, non-secret marker for sources whose complete contents need not persist. */
export function contextSourceFingerprint(content: string): string {
	return Bun.hash(content).toString(16);
}

export interface ContextRefreshWatchPaths {
	cwd: string;
	agentDir: string;
	promptPreset: string;
	extraContextNames?: readonly string[];
	additionalRoots?: readonly string[];
	disabledExtensions?: readonly string[];
	observedFiles?: Iterable<string>;
	memoryFiles?: Iterable<string>;
	promptFiles?: Iterable<string | undefined>;
}

/**
 * Return only candidate source paths. Statting them before each model step is
 * cheap and notices edits, atomic replacement, creation, removal, and preset
 * override changes without rereading or parsing unchanged documents.
 */
export function contextRefreshWatchPaths(options: ContextRefreshWatchPaths): string[] {
	const projectNames = new Set([
		"AGENTS.md",
		"CLAUDE.md",
		"SYSTEM.md",
		"SYSTEM_TEMPLATE.md",
		"APPEND_SYSTEM.md",
		"WATCHDOG.md",
		"WATCHDOG.yml",
		"WATCHDOG.yaml",
		...(options.extraContextNames ?? []),
	]);
	if (options.disabledExtensions?.includes("claude-md")) projectNames.delete("CLAUDE.md");
	const providerNames = new Map([
		[
			".omp",
			[
				"AGENTS.md",
				"RULES.md",
				"SYSTEM.md",
				"SYSTEM_TEMPLATE.md",
				"APPEND_SYSTEM.md",
				"WATCHDOG.md",
				"WATCHDOG.yml",
				"WATCHDOG.yaml",
			],
		],
	]);
	if (!options.disabledExtensions?.includes("agents")) {
		providerNames.set(".agent", ["AGENTS.md"]);
		providerNames.set(".agents", ["AGENTS.md"]);
	}
	if (!options.disabledExtensions?.includes("claude")) providerNames.set(".claude", ["CLAUDE.md"]);
	const candidates = new Set<string>();
	const add = (file: string): void => {
		candidates.add(path.resolve(file));
	};
	const addRoot = (root: string): void => {
		const resolved = path.resolve(root);
		for (const name of projectNames) {
			add(path.join(resolved, name));
		}
		for (const [providerDirectory, names] of providerNames) {
			for (const name of names) {
				add(path.join(resolved, providerDirectory, name));
			}
		}
	};
	const addAncestors = (directory: string): void => {
		const home = path.resolve(os.homedir());
		let current = path.resolve(directory);
		while (true) {
			addRoot(current);
			if (current === home || path.dirname(current) === current) return;
			current = path.dirname(current);
		}
	};

	addAncestors(options.cwd);
	for (const root of options.additionalRoots ?? []) addAncestors(root);
	addRoot(options.agentDir);
	for (const preset of new Set([options.promptPreset, "default"])) {
		for (const name of ["SYSTEM_TEMPLATE.md", "RULES.md", "WATCHDOG.md", "preset.yml"]) {
			add(path.join(options.agentDir, "prompts", preset, name));
		}
	}
	for (const file of options.observedFiles ?? []) add(file);
	for (const file of options.memoryFiles ?? []) add(file);
	for (const file of options.promptFiles ?? []) {
		if (file) add(file);
	}
	return [...candidates].sort();
}

/** Snapshot file metadata only; content is read only when a signature changes. */
export async function contextPathSignatures(paths: readonly string[]): Promise<Map<string, string>> {
	const signatures = new Map<string, string>();
	for (const file of paths) {
		try {
			const stat = await fs.stat(file, { bigint: true });
			signatures.set(file, `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`);
		} catch (error) {
			if (isEnoent(error) || isEnotdir(error)) {
				signatures.set(file, "missing");
				continue;
			}
			const code =
				typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
					? error.code
					: undefined;
			if (code === "EACCES" || code === "EPERM" || code === "ELOOP") {
				signatures.set(file, `unreadable:${code}`);
				continue;
			}
			throw error;
		}
	}
	return signatures;
}

export function changedContextPaths(
	previous: ReadonlyMap<string, string> | undefined,
	current: ReadonlyMap<string, string>,
): string[] {
	if (!previous) return [...current.keys()];
	const changed: string[] = [];
	for (const file of new Set([...previous.keys(), ...current.keys()])) {
		if (previous.get(file) !== current.get(file)) changed.push(file);
	}
	return changed;
}

/** Keep paths discovered during a scan dirty so edits racing their first read get another pass. */
export function settleContextPathSignatures(
	started: ReadonlyMap<string, string>,
	completed: ReadonlyMap<string, string>,
): { signatures: Map<string, string>; unstable: boolean } {
	const signatures = new Map(completed);
	let unstable = false;
	for (const [file, startedWith] of started) {
		if (completed.get(file) === startedWith) continue;
		signatures.set(file, `dirty:${startedWith ?? "unobserved"}`);
		unstable = true;
	}
	for (const file of completed.keys()) {
		if (started.has(file)) continue;
		signatures.set(file, "dirty:unobserved");
		unstable = true;
	}
	return { signatures, unstable };
}
