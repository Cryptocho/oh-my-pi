import * as fs from "node:fs";
import * as path from "node:path";
import { FileType, glob } from "@oh-my-pi/pi-natives";
import { CONFIG_DIR_NAME, logger, parseFrontmatter, relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";
import type { ContextFile } from "../capability/context-file";
import { readFile } from "../capability/fs";
import {
	MAIN_AGENT_RULE_NAME,
	parseRuleAgents,
	parseRuleConditionAndScope,
	type Rule,
	type RuleFrontmatter,
	SUB_AGENT_RULE_NAME,
} from "../capability/rule";
import type { Skill, SkillFrontmatter } from "../capability/skill";
import type { LoadContext, LoadResult, SourceMeta } from "../capability/types";
import type { MCPRequestIdFormat } from "../mcp/types";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import { parseConfiguredThinkingLevel } from "../thinking/levels";
import { normalizeToolNames } from "../tools/builtin-names";

/**
 * Project config directory of each config source.
 */
export const SOURCE_PATHS = {
	native: { projectDir: CONFIG_DIR_NAME },
	claude: { projectDir: ".claude" },
	codex: { projectDir: ".codex" },
	opencode: { projectDir: ".opencode" },
} as const;

export type SourceId = keyof typeof SOURCE_PATHS;

/**
 * Get project-level path for a source (cwd only).
 */
export function getProjectPath(ctx: LoadContext, source: SourceId, subpath: string): string {
	return path.join(ctx.cwd, SOURCE_PATHS[source].projectDir, subpath);
}

/**
 * Create source metadata for an item.
 */
export function createSourceMeta(
	provider: string,
	filePath: string,
	level: "user" | "project",
	origin?: string,
	pluginName?: string,
): SourceMeta {
	return {
		provider,
		providerName: "", // Filled in by registry
		path: path.resolve(filePath),
		level,
		...(origin !== undefined && { origin }),
		...(pluginName !== undefined && { pluginName }),
	};
}

export function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") return true;
		if (normalized === "false") return false;
	}
	return undefined;
}

/**
 * Parse an MCP `requestIdFormat` value. Unrecognized values are dropped so a typo
 * degrades to the default integer ids rather than reaching a transport.
 */
export function parseRequestIdFormat(value: unknown): MCPRequestIdFormat | undefined {
	if (value === "string" || value === "number") return value;
	return undefined;
}

/** `process.platform` values an MCP server's `platforms` list may name. */
const MCP_PLATFORMS: Record<NodeJS.Platform, true> = {
	aix: true,
	android: true,
	cygwin: true,
	darwin: true,
	freebsd: true,
	haiku: true,
	linux: true,
	netbsd: true,
	openbsd: true,
	sunos: true,
	win32: true,
};

/**
 * Parse an MCP `platforms` list. Anything but an array of known `process.platform`
 * values is dropped, so a typo such as `"windows"` cannot hide the server everywhere.
 */
export function parseMcpPlatforms(value: unknown): NodeJS.Platform[] | undefined {
	if (
		!Array.isArray(value) ||
		!value.every(entry => typeof entry === "string" && Object.hasOwn(MCP_PLATFORMS, entry))
	) {
		return undefined;
	}
	return value as NodeJS.Platform[];
}

/**
 * Parse a comma-separated string into an array of trimmed, non-empty strings.
 */
export function parseCSV(value: string): string[] {
	return value
		.split(",")
		.map(s => s.trim())
		.filter(Boolean);
}

/**
 * Parse a value that may be an array of strings or a comma-separated string.
 * Returns undefined if the result would be empty.
 */
export function parseArrayOrCSV(value: unknown): string[] | undefined {
	if (Array.isArray(value)) {
		const filtered = value.filter((item): item is string => typeof item === "string");
		return filtered.length > 0 ? filtered : undefined;
	}
	if (typeof value === "string") {
		const parsed = parseCSV(value);
		return parsed.length > 0 ? parsed : undefined;
	}
	return undefined;
}

interface RuleMarkdownOptions {
	ruleName?: string;
	stripNamePattern?: RegExp;
}

function buildRule(
	name: string,
	body: string,
	frontmatter: RuleFrontmatter,
	filePath: string,
	source: SourceMeta,
	options?: RuleMarkdownOptions,
): Rule {
	const { condition, astCondition, question, scope } = parseRuleConditionAndScope(frontmatter);

	let globs: string[] | undefined;
	if (Array.isArray(frontmatter.globs)) {
		globs = frontmatter.globs.filter((item): item is string => typeof item === "string");
	} else if (typeof frontmatter.globs === "string") {
		globs = [frontmatter.globs];
	}

	const resolvedName = options?.ruleName ?? name.replace(options?.stripNamePattern ?? /\.(md|mdc)$/, "");
	const rawMode = frontmatter.interruptMode;
	const interruptMode: Rule["interruptMode"] =
		rawMode === "never" || rawMode === "prose-only" || rawMode === "tool-only" || rawMode === "always"
			? rawMode
			: undefined;
	const rawRepeat = frontmatter.repeatMode;
	const repeatMode: Rule["repeatMode"] =
		rawRepeat === "once" || rawRepeat === "after-gap" || rawRepeat === "always" ? rawRepeat : undefined;
	return {
		name: resolvedName,
		path: filePath,
		content: body,
		globs,
		alwaysApply: frontmatter.alwaysApply === true,
		description: typeof frontmatter.description === "string" ? frontmatter.description : undefined,
		condition,
		astCondition,
		question,
		scope,
		agents: parseRuleAgents(frontmatter.agents),
		interruptMode,
		repeatMode,
		_source: source,
	};
}

/** Build a canonical rule from Markdown, including explicitly loaded disabled files. */
export function buildRuleFromMarkdown(
	name: string,
	content: string,
	filePath: string,
	source: SourceMeta,
	options?: RuleMarkdownOptions,
): Rule {
	const { frontmatter, body } = parseFrontmatter(content, { source: filePath });
	return buildRule(name, body, frontmatter as RuleFrontmatter, filePath, source, options);
}

/** Build a discovered rule from Markdown, returning null when its frontmatter disables it. */
export function discoverRuleFromMarkdown(
	name: string,
	content: string,
	filePath: string,
	source: SourceMeta,
	options?: RuleMarkdownOptions,
): Rule | null {
	const { frontmatter, body } = parseFrontmatter(content, { source: filePath });
	if (frontmatter.enabled === false) return null;
	return buildRule(name, body, frontmatter as RuleFrontmatter, filePath, source, options);
}

/**
 * Parse model field into a prioritized list.
 */
export function parseModelList(value: unknown): string[] | undefined {
	const parsed = parseArrayOrCSV(value);
	if (!parsed) return undefined;
	const normalized = parsed.map(entry => entry.trim()).filter(Boolean);
	return normalized.length > 0 ? normalized : undefined;
}

/**
 * An agent's MCP server declaration, from frontmatter `mcp:` or `task.agentMcp`: absent, `*` or
 * `true` → every server (`undefined`); `none`, `false` or `[]` → none; else the named servers. Any
 * other value, YAML-null (an empty `mcp:` or a list commented out) and malformed values included,
 * grants no server rather than widening access.
 */
export function parseAgentMcp(raw: unknown): string[] | undefined {
	const flag = parseBoolean(raw);
	const keyword = typeof raw === "string" ? raw.trim() : undefined;
	if (raw === undefined || flag === true || keyword === "*") return undefined;
	if (flag === false || keyword === "none") return [];
	return (
		parseArrayOrCSV(raw)
			?.map(s => s.trim())
			.filter(Boolean) ?? []
	);
}

/** Parsed agent fields from frontmatter (excludes source/filePath/systemPrompt) */
export interface ParsedAgentFields {
	name: string;
	description: string;
	tools?: string[];
	spawns?: string[] | "*";
	/** MCP servers the agent's sessions see: absent = every server, empty = none. */
	mcp?: string[];
	model?: string[];
	output?: unknown;
	thinkingLevel?: ConfiguredThinkingLevel;
	autoloadSkills?: string[];
	skills?: string[];
	readSummarize?: boolean;
	memory?: boolean;
	blocking?: boolean;
	/** `true` = keep the output schema (and with it `yield`) when `task.structured` is off. */
	structured?: boolean;
	/** `true` = advise with the default advisor-role model; string = advise with that model pattern. */
	advisor?: boolean | string;
}

/**
 * Parse agent fields from frontmatter.
 * Returns null if required fields (name, description) are missing.
 */
export function parseAgentFields(frontmatter: Record<string, unknown>): ParsedAgentFields | null {
	const name = typeof frontmatter.name === "string" ? frontmatter.name : undefined;
	const description = typeof frontmatter.description === "string" ? frontmatter.description : undefined;

	if (!name || !description) {
		return null;
	}
	// "main" is the sentinel `agentName` for the top-level session (see
	// MAIN_AGENT_RULE_NAME); "sub" is the fallback `agentName` for a subagent
	// session with no explicit name (see SUB_AGENT_RULE_NAME / sdk.ts). A
	// custom agent definition sharing either name would resolve to the same
	// sentinel value, letting it load rules scoped `agents: [main]` or
	// `agents: [sub]` that are documented to target only that session kind.
	const normalizedName = name.trim().toLowerCase();
	if (normalizedName === MAIN_AGENT_RULE_NAME || normalizedName === SUB_AGENT_RULE_NAME) {
		return null;
	}

	// Only absent or null tools select defaults; malformed restrictions must not widen access.
	const rawTools = frontmatter.tools;
	let tools = rawTools == null ? undefined : (parseArrayOrCSV(rawTools) ?? []);
	if (tools?.length === 0 && !(Array.isArray(rawTools) && rawTools.length === 0)) {
		const valueType = Array.isArray(rawTools) ? "array" : typeof rawTools;
		logger.warn("Agent tools declaration names no tools; using an empty built-in allowlist", {
			agent: name,
			valueType,
		});
	}
	if (tools) tools = normalizeToolNames(tools);

	// Parse spawns field (array, "*", or CSV)
	let spawns: string[] | "*" | undefined;
	if (frontmatter.spawns === "*") {
		spawns = "*";
	} else if (typeof frontmatter.spawns === "string") {
		const trimmed = frontmatter.spawns.trim();
		if (trimmed === "*") {
			spawns = "*";
		} else {
			spawns = parseArrayOrCSV(trimmed);
		}
	} else {
		spawns = parseArrayOrCSV(frontmatter.spawns);
	}

	// Backward compat: infer spawns: "*" when tools includes "task"
	if (spawns === undefined && tools?.includes("task")) {
		spawns = "*";
	}

	const output = frontmatter.output !== undefined ? frontmatter.output : undefined;
	const rawThinkingLevel =
		typeof frontmatter.thinkingLevel === "string"
			? frontmatter.thinkingLevel
			: typeof frontmatter.thinking === "string"
				? frontmatter.thinking
				: undefined;

	const thinkingLevel = parseConfiguredThinkingLevel(rawThinkingLevel);
	const model = parseModelList(frontmatter.model);
	const blocking = parseBoolean(frontmatter.blocking);
	const structured = parseBoolean(frontmatter.structured);
	const readSummarize = parseBoolean(frontmatter.readSummarize);
	const memory = parseBoolean(frontmatter.memory);
	// advisor: true → advise with the default advisor-role model; "<pattern>" → custom advisor model.
	let advisor: boolean | string | undefined = parseBoolean(frontmatter.advisor);
	if (advisor === undefined && typeof frontmatter.advisor === "string") {
		const trimmed = frontmatter.advisor.trim();
		if (trimmed) advisor = trimmed;
	}
	const mcp = parseAgentMcp(frontmatter.mcp);
	const autoloadSkills = parseArrayOrCSV(frontmatter.autoloadSkills)
		?.map(s => s.trim())
		.filter(Boolean);
	// Only an absent or null field inherits the parent's skills; any other declaration, empty or malformed
	// included, is an allowlist and never widens to every skill.
	const skills =
		frontmatter.skills == null
			? undefined
			: (parseArrayOrCSV(frontmatter.skills)
					?.map(s => s.trim())
					.filter(Boolean) ?? []);
	return {
		name,
		description,
		tools,
		spawns,
		mcp,
		model,
		output,
		thinkingLevel,
		blocking,
		structured,
		autoloadSkills,
		skills,
		readSummarize,
		memory,
		advisor,
	};
}

export interface ScanSkillsFromDirOptions {
	dir: string;
	providerId: string;
	level: "user" | "project";
	requireDescription?: boolean;
}

// Stable ordering used for skill lists in prompts: name (case-insensitive), then name, then path.
export function compareSkillOrder(aName: string, aPath: string, bName: string, bPath: string): number {
	const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
	const lowerCompare = cmp(aName.toLowerCase(), bName.toLowerCase());
	if (lowerCompare !== 0) return lowerCompare;
	const nameCompare = cmp(aName, bName);
	if (nameCompare !== 0) return nameCompare;
	return cmp(aPath, bPath);
}

export async function scanSkillsFromDir(
	_ctx: LoadContext,
	options: ScanSkillsFromDirOptions,
): Promise<LoadResult<Skill>> {
	const items: Skill[] = [];
	const warnings: string[] = [];
	const { dir, level, providerId, requireDescription = false } = options;

	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			warnings.push(`Failed to read skills directory: ${dir} (${String(error)})`);
		}
		return { items, warnings };
	}
	const loadSkill = async (skillPath: string) => {
		try {
			const content = await readFile(skillPath);
			if (!content) return;
			const { frontmatter, body } = parseFrontmatter(content, { source: skillPath });
			if (frontmatter.enabled === false) {
				return;
			}
			if (requireDescription && !frontmatter.description) {
				return;
			}
			const skillDirName = path.basename(path.dirname(skillPath));
			const rawName = frontmatter.name;
			const name = typeof rawName === "string" ? rawName.trim() || skillDirName : skillDirName;
			// `/` is reserved for collision namespaces (`<namespace>/<name>`) and
			// path resolution in skill:// URLs; a raw name must never claim one.
			if (/[\\/]/.test(name)) {
				warnings.push(`Skill name "${name}" contains a path separator, skipping: ${skillPath}`);
				return;
			}
			items.push({
				name,
				path: skillPath,
				content: body,
				frontmatter: frontmatter as SkillFrontmatter,
				level,
				_source: createSourceMeta(providerId, skillPath, level),
			});
		} catch {
			warnings.push(`Failed to read skill file: ${skillPath}`);
		}
	};

	const work: Promise<void>[] = [];
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		const skillPath = path.join(dir, entry.name, "SKILL.md");
		if (fs.existsSync(skillPath)) {
			work.push(loadSkill(skillPath));
		}
	}
	await Promise.all(work);

	// Deterministic ordering: async file reads complete nondeterministically, so sort after loading.
	items.sort((a, b) => compareSkillOrder(a.name, a.path, b.name, b.path));

	return { items, warnings };
}

/**
 * Resolve a placeholder name against `extraEnv`, then the ambient environment.
 *
 * Inherited members of either map (`__proto__`, `constructor`, `toString`, …)
 * are never substitutable: `extraEnv` is consulted by own property only, and
 * `Bun.env`'s getter falls through to `Object.prototype`, so `${constructor}`
 * would otherwise stringify into the value as `function Object() { [native
 * code] }`. Every real variable is a string, so a non-string ambient hit means
 * the name resolved to a prototype member and counts as unset.
 */
function lookupEnvValue(varName: string, extraEnv?: Record<string, string>): string | undefined {
	if (extraEnv !== undefined && Object.hasOwn(extraEnv, varName)) return extraEnv[varName];
	const ambient = Bun.env[varName];
	return typeof ambient === "string" ? ambient : undefined;
}

/**
 * Expand environment variables in a string.
 * Supports ${VAR} and ${VAR:-default} syntax.
 */
function expandEnvVars(value: string, extraEnv?: Record<string, string>): string {
	return value.replace(/\$\{([^}:]+)(?::-([^}]*))?\}/g, (_, varName: string, defaultValue?: string) => {
		const envValue = lookupEnvValue(varName, extraEnv);
		// `${VAR:-default}` follows POSIX `:-`: the default applies when the
		// variable is unset OR empty. Plain `${VAR}` keeps the value verbatim
		// (even an empty one) and stays literal when unset.
		if (envValue !== undefined && (defaultValue === undefined || envValue !== "")) return envValue;
		if (defaultValue !== undefined) return defaultValue;
		return `\${${varName}}`;
	});
}

/**
 * Recursively expand environment variables in an object.
 */
export function expandEnvVarsDeep<T>(obj: T, extraEnv?: Record<string, string>): T {
	if (typeof obj === "string") {
		return expandEnvVars(obj, extraEnv) as T;
	}
	if (Array.isArray(obj)) {
		return obj.map(item => expandEnvVarsDeep(item, extraEnv)) as T;
	}
	if (obj !== null && typeof obj === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(obj)) {
			result[key] = expandEnvVarsDeep(value, extraEnv);
		}
		return result as T;
	}
	return obj;
}

/** Concatenate per-root load results in order; warnings are always an array. */
export function mergeLoadResults<T>(results: readonly LoadResult<T>[]): LoadResult<T> {
	return {
		items: results.flatMap(r => r.items),
		warnings: results.flatMap(r => r.warnings ?? []),
	};
}

/**
 * Load files from a directory matching extensions.
 * Uses native glob for fast filesystem scanning with gitignore support.
 */
export async function loadFilesFromDir<T>(
	_ctx: LoadContext,
	dir: string,
	provider: string,
	level: "user" | "project",
	options: {
		/** File extensions to match (without dot) */
		extensions?: string[];
		/** Transform file to item (return null to skip) */
		transform: (name: string, content: string, path: string, source: SourceMeta) => T | null;
		/** Whether to recurse into subdirectories (default: false) */
		recursive?: boolean;
	},
): Promise<LoadResult<T>> {
	const items: T[] = [];
	const warnings: string[] = [];
	// Build glob pattern based on extensions and recursion
	const { extensions, recursive = false } = options;

	let pattern: string;
	if (extensions && extensions.length > 0) {
		const extPattern = extensions.length === 1 ? extensions[0] : `{${extensions.join(",")}}`;
		pattern = recursive ? `**/*.${extPattern}` : `*.${extPattern}`;
	} else {
		pattern = recursive ? "**/*" : "*";
	}

	// Use native glob for fast scanning with gitignore support
	let matches: Array<{ path: string }>;
	try {
		const result = await glob({
			pattern,
			path: dir,
			gitignore: true,
			hidden: false,
			fileType: FileType.File,
			// Thread the caller's non-recursive intent explicitly: the native glob
			// defaults `recursive` to true and rewrites `*.{ts,js}` -> `**/*.{ts,js}`,
			// which would walk the entire subtree (e.g. a venv's site-packages under
			// a tools dir) and import arbitrary frontend assets as tools (#8552).
			recursive,
		});
		matches = result.matches;
	} catch {
		// Directory doesn't exist or isn't readable
		return { items, warnings };
	}

	// Read all matching files in parallel
	const fileResults = await Promise.all(
		matches.map(async match => {
			const filePath = path.join(dir, match.path);
			const content = await readFile(filePath);
			return { filePath, content };
		}),
	);

	for (const { filePath, content } of fileResults) {
		if (content === null) {
			warnings.push(`Failed to read file: ${filePath}`);
			continue;
		}

		const name = path.basename(filePath);
		const source = createSourceMeta(provider, filePath, level);

		try {
			const item = options.transform(name, content, filePath, source);
			if (item !== null) {
				items.push(item);
			}
		} catch (err) {
			warnings.push(`Failed to parse ${filePath}: ${err}`);
		}
	}
	return { items, warnings };
}

/**
 * Calculate depth of target directory relative to current working directory.
 * Depth is the number of directory levels from cwd to target.
 * - Positive depth: target is above cwd (parent/ancestor)
 * - Zero depth: target is cwd
 * - This uses path splitting to count directory levels
 */
export function calculateDepth(cwd: string, targetDir: string, separator: string): number {
	return cwd.split(separator).length - targetDir.split(separator).length;
}
// =============================================================================
// Standalone context-file walker (AGENTS.md, CLAUDE.md, …)
// =============================================================================

/**
 * Compare paths while tolerating Windows drive casing.
 */
function samePath(left: string, right: string): boolean {
	const normalizedLeft = path.resolve(left);
	const normalizedRight = path.resolve(right);
	return process.platform === "win32"
		? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
		: normalizedLeft === normalizedRight;
}

/**
 * Return whether `child` is at or below `parent`.
 */
function isWithin(parent: string, child: string): boolean {
	const normalizedParent = path.resolve(parent);
	const normalizedChild = path.resolve(child);
	return (
		relativePathWithinNormalizedRoot(
			process.platform === "win32" ? normalizedParent.toLowerCase() : normalizedParent,
			process.platform === "win32" ? normalizedChild.toLowerCase() : normalizedChild,
		) !== null
	);
}

/**
 * Load standalone context files (e.g. AGENTS.md, CLAUDE.md) by walking up from
 * cwd. Shared across providers whose files live in project root rather than
 * config directories (which their own providers handle).
 *
 * When a repository is nested below the user's home directory, continue past
 * the Git root to discover workspace-level files, but stop before loading the
 * home directory's own copy as project context. A repository rooted at the
 * home directory itself is not "nested below" it, so the home-level file
 * remains project context.
 *
 * Files in a directory whose name starts with `.` are skipped: those are
 * config directories (`repo/.agents/`, `~/.codex/`) owned by other providers.
 * The project root itself (the repository root, or cwd without one) is exempt,
 * so a repository cloned to `~/.dotfiles` still loads its own files.
 */
export async function loadStandaloneContextFiles(
	ctx: LoadContext,
	providerId: string,
	fileName: string,
): Promise<LoadResult<ContextFile>> {
	const items: ContextFile[] = [];
	const warnings: string[] = [];
	const home = path.resolve(ctx.home);
	const cwd = path.resolve(ctx.cwd);
	const repoRoot = ctx.repoRoot ? path.resolve(ctx.repoRoot) : null;
	const filesystemRoot = path.parse(cwd).root;
	const cwdIsUnderHome = isWithin(home, cwd);
	const repoIsHome = repoRoot !== null && samePath(home, repoRoot);
	const repoIsUnderHome = repoRoot !== null && isWithin(home, repoRoot) && !repoIsHome;
	const scanToHome = repoRoot !== null && cwdIsUnderHome && repoIsUnderHome;
	const boundary = scanToHome ? home : (repoRoot ?? (cwdIsUnderHome ? home : filesystemRoot));
	const includeBoundary = repoRoot === null ? cwdIsUnderHome : !samePath(boundary, home) || repoIsHome;
	const excludeHome = scanToHome;
	const projectRoot = repoRoot ?? cwd;

	let current = cwd;
	while (true) {
		const atBoundary = samePath(current, boundary);
		const atHome = excludeHome && samePath(current, home);
		const isConfigDir = path.basename(current).startsWith(".") && !samePath(current, projectRoot);
		if (!(atHome || isConfigDir || (atBoundary && !includeBoundary))) {
			const candidate = path.join(current, fileName);
			const content = await readFile(candidate);

			// Empty files contribute nothing and must not claim the depth scope:
			// at a priority tie, an empty first-registered file would shadow a
			// non-empty sibling (e.g. an empty AGENTS.md shadowing CLAUDE.md).
			if (content !== null && content !== "") {
				items.push({
					path: candidate,
					content,
					level: "project",
					depth: calculateDepth(cwd, current, path.sep),
					_source: createSourceMeta(providerId, candidate, "project"),
				});
			}
		}
		if (atBoundary) break;

		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}

	return { items, warnings };
}
