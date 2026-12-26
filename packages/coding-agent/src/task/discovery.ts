/**
 * Discover native project/user and bundled agent definitions.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, getTaskAgentsCachePath, logger } from "@oh-my-pi/pi-utils";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import { findAllNearestProjectConfigDirs } from "../config";
import { loadBundledAgents } from "./agents";
import { type AgentFileCache, createAgentFileCache } from "./discovery-cache";
import type { AgentSource } from "./task-details";
import type { AgentDefinition } from "./types";

/** Result of agent discovery */
export interface DiscoveryResult {
	agents: AgentDefinition[];
	projectAgentsDir: string | null;
	/** Agent directories searched, in precedence order (for "unknown agent" diagnostics). */
	searchedDirs?: string[];
}

interface AgentDirectory {
	dir: string;
	source: AgentSource;
}

/**
 * Load agents from a directory.
 */
async function loadAgentsFromDir(
	{ dir, source }: AgentDirectory,
	cache: AgentFileCache,
): Promise<{ dir: string; agents: AgentDefinition[] }> {
	const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
	const files = entries
		.filter(entry => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md"))
		.sort((a, b) => a.name.localeCompare(b.name));
	if (files.length === 0) return { dir, agents: [] };

	const loaded = await Promise.all(
		files.map(async file => {
			const filePath = path.join(dir, file.name);
			try {
				return await cache.load(filePath, source);
			} catch (error) {
				logger.warn("Failed to read agent file", { filePath, error });
				return null;
			}
		}),
	);
	const agents = loaded.filter((agent): agent is AgentDefinition => agent !== null);
	return { dir, agents };
}

/**
 * Discover agents from filesystem and merge with bundled agents.
 * Precedence (highest wins): project `.omp/agents`, user `.omp/agent/agents`,
 * then bundled.
 * @param cwd - Current working directory for project agent discovery
 * @param home - Optional home directory for an isolated native user-agent scan.
 */
export async function discoverAgents(cwd: string, home?: string): Promise<DiscoveryResult> {
	const resolvedCwd = path.resolve(cwd);

	const agentDir = home ? path.join(home, ".omp", "agent") : getAgentDir();
	const cache = createAgentFileCache(isBunTestRuntime() ? undefined : getTaskAgentsCachePath(agentDir));

	const project = findAllNearestProjectConfigDirs("agents", resolvedCwd)[0];
	const nativeDirs: AgentDirectory[] = [];
	if (project) nativeDirs.push({ dir: project.path, source: "project" });
	nativeDirs.push({ dir: path.resolve(agentDir, "agents"), source: "user" });
	const load = (dir: AgentDirectory) => loadAgentsFromDir(dir, cache);

	const native = await Promise.all(nativeDirs.map(load));
	void cache.save();

	const directories = native;
	const seen = new Set<string>();
	const loadedAgents: AgentDefinition[] = [];
	for (const { agents } of directories) {
		for (const agent of agents) {
			if (seen.has(agent.name)) continue;
			seen.add(agent.name);
			loadedAgents.push(agent);
		}
	}

	const bundledAgents = loadBundledAgents().filter(agent => {
		if (seen.has(agent.name)) return false;
		seen.add(agent.name);
		return true;
	});

	return {
		agents: [...loadedAgents, ...bundledAgents],
		projectAgentsDir: project?.path ?? null,
		searchedDirs: directories.map(entry => entry.dir),
	};
}

/**
 * Get an agent by name from discovered agents.
 */
export function getAgent(agents: AgentDefinition[], name: string): AgentDefinition | undefined {
	return agents.find(a => a.name === name);
}
