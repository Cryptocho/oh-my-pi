import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, getMemoriesDir, isEnoent } from "@oh-my-pi/pi-utils";
import {
	getMemoryRoot,
	listStoredProjectMemories,
	memoryDocumentPath,
	readStoredProjectMemory,
} from "../memories/documents";
import memoryDoc from "../prompts/internal-urls/memory.md" with { type: "text" };
import { AgentRegistry } from "../registry/agent-registry";
import { type AgentSessionHandle, isLocalAgentSession } from "../session/agent-session-handle";
import { cfgMemoryBackend } from "../memory-backend/settings";
import {
	buildDirectoryResource,
	containedRealPath,
	contentTypeForPath,
	ensureCreatableWithinRoot,
	validateRelativePath,
} from "./filesystem-resource";
import type {
	InternalResource,
	InternalUrl,
	LocateOptions,
	ProtocolHandler,
	ResolveContext,
	SchemeHost,
	SchemeSpec,
	UrlCompletion,
} from "./types";

const PROJECT_NAMESPACE = "root";
const GLOBAL_NAMESPACE = "global";
const PROJECTS_NAMESPACE = "projects";

interface ProjectMemoryRoot {
	cwd: string;
	root: string;
}

function projectMemoryRootsFromRegistry(agentDir = getAgentDir()): ProjectMemoryRoot[] {
	const roots = new Map<string, ProjectMemoryRoot>();
	for (const ref of AgentRegistry.global().list()) {
		const cwd = ref.session?.sessionManager.getCwd();
		if (!cwd) continue;
		const documentPath = memoryDocumentPath(agentDir, cwd, "project");
		if (!roots.has(documentPath)) roots.set(documentPath, { cwd, root: getMemoryRoot(agentDir, cwd) });
	}
	return [...roots.values()];
}

function projectMemoryRootsForContext(
	context: ResolveContext | undefined,
	caller: AgentSessionHandle | undefined,
	agentDir: string,
): ProjectMemoryRoot[] {
	const cwd = context?.cwd ?? caller?.sessionManager.getCwd();
	return cwd ? [{ cwd, root: getMemoryRoot(agentDir, cwd) }] : projectMemoryRootsFromRegistry(agentDir);
}

function findCallerSession(context: ResolveContext): AgentSessionHandle | undefined {
	const refs = (context.agentRegistry ?? AgentRegistry.global()).list();
	if (context.sessionFile !== undefined) {
		const byFile = refs.find(ref => ref.session?.sessionFile === context.sessionFile)?.session;
		if (byFile) return byFile;
	}
	if (context.sessionId !== undefined) {
		const byId = refs.find(ref => ref.session?.sessionManager.getSessionId() === context.sessionId)?.session;
		if (byId) return byId;
	}
	if (context.sessionFile !== undefined || context.sessionId !== undefined || context.cwd === undefined)
		return undefined;
	const sameCwd = refs.filter(ref => ref.session?.sessionManager.getCwd() === context.cwd);
	return sameCwd.length === 1 ? (sameCwd[0]?.session ?? undefined) : undefined;
}

interface MemoryCaller {
	session: AgentSessionHandle | undefined;
	backend: string | undefined;
}

function resolveMemoryCaller(context?: ResolveContext): MemoryCaller {
	if (!context) return { session: undefined, backend: undefined };
	const session = context.session?.getAgentSession?.() ?? findCallerSession(context);
	if (session && isLocalAgentSession(session)) {
		const settings = session.settings ?? context.settings;
		return { session, backend: settings ? cfgMemoryBackend.get(settings) : undefined };
	}
	if (session) return { session, backend: context.settings ? cfgMemoryBackend.get(context.settings) : undefined };
	if (context.sessionFile !== undefined || context.sessionId !== undefined) {
		return { session: undefined, backend: "off" };
	}
	return { session: undefined, backend: context.settings ? cfgMemoryBackend.get(context.settings) : undefined };
}

function resolveMemoryUrlToPath(url: InternalUrl, root: string, defaultFile: string, global = false): string {
	const namespace = url.rawHost || url.hostname;
	if (!namespace) throw new Error("Memory URL requires a namespace: memory://root or memory://global");

	const rawPathname = url.rawPathname ?? url.pathname;
	if (!rawPathname || rawPathname === "/") return path.resolve(root, defaultFile);
	let relativePath: string;
	try {
		relativePath = decodeURIComponent(rawPathname.slice(1));
	} catch {
		throw new Error(`Invalid URL encoding in memory path: ${url.href}`);
	}
	validateRelativePath(relativePath, "memory");
	if (global && relativePath !== defaultFile) {
		throw new Error(`Global memory only exposes ${defaultFile}: ${url.href}`);
	}
	return path.resolve(root, relativePath);
}

function globalMemoryDocument(
	agentDir: string,
	context: ResolveContext | undefined,
	session: AgentSessionHandle | undefined,
): string {
	return path.basename(
		memoryDocumentPath(
			agentDir,
			context?.cwd ?? session?.sessionManager.getCwd() ?? "",
			"global",
			session?.promptPresetMemory,
		),
	);
}

async function locateInRoot(
	url: InternalUrl,
	root: string,
	defaultFile: string,
	global: boolean,
	directory: boolean,
): Promise<{ root: string; target: string; real: string | undefined } | undefined> {
	let resolvedRoot: string;
	try {
		resolvedRoot = await fs.realpath(path.resolve(root));
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	const target =
		directory && isBareMemoryUrl(url) && !global
			? resolvedRoot
			: resolveMemoryUrlToPath(url, resolvedRoot, defaultFile, global);
	return { root: resolvedRoot, target, real: await containedRealPath(target, resolvedRoot, "memory", url.href) };
}

function isBareMemoryUrl(url: InternalUrl): boolean {
	const rawPathname = url.rawPathname ?? url.pathname;
	return !rawPathname || rawPathname === "/";
}

async function tryResolveInRoot(
	url: InternalUrl,
	root: string,
	defaultFile: string,
	global: boolean,
): Promise<InternalResource | undefined> {
	const realTargetPath = (await locateInRoot(url, root, defaultFile, global, false))?.real;
	if (realTargetPath === undefined) return undefined;
	const stat = await fs.stat(realTargetPath);
	if (stat.isDirectory()) return buildDirectoryResource(url.href, realTargetPath);
	if (!stat.isFile()) throw new Error(`Memory URL must resolve to a file or directory: ${url.href}`);
	const content = await Bun.file(realTargetPath).text();
	return {
		url: url.href,
		content,
		contentType: contentTypeForPath(realTargetPath),
		size: Buffer.byteLength(content, "utf-8"),
		sourcePath: realTargetPath,
		notes: [],
	};
}

function unknownNamespaceError(namespace: string): Error {
	return new Error(`Unknown memory namespace: ${namespace}. Supported: ${PROJECT_NAMESPACE}, ${GLOBAL_NAMESPACE}.`);
}

function unavailableProjectError(): Error {
	return new Error("Project memory is not available. Start a session with memory.backend=local first.");
}

function projectMemoryIndexId(url: InternalUrl): string | undefined {
	if (url.search || url.hash) throw new Error(`Invalid project memory URL: ${url.href}`);
	const rawPathname = url.rawPathname ?? url.pathname;
	if (!rawPathname || rawPathname === "/") return undefined;
	const rawId = rawPathname.slice(1);
	if (rawId.includes("/")) throw new Error(`Invalid project memory id: ${url.href}`);
	let id: string;
	try {
		id = decodeURIComponent(rawId);
	} catch {
		throw new Error(`Invalid URL encoding in project memory URL: ${url.href}`);
	}
	if (id.split("/").length !== 2) throw new Error(`Invalid project memory id: ${url.href}`);
	return id;
}

export class MemoryProtocolHandler implements ProtocolHandler {
	readonly scheme = "memory";
	readonly spec: SchemeSpec = {
		backing: "file",
		selectors: "lines",
		immutable: true,
		linkable: true,
	};

	promptDoc(host: SchemeHost): string | undefined {
		return host.memoryBackend === "local" ? memoryDoc.trim() : undefined;
	}

	async locate(url: InternalUrl, context?: ResolveContext, options?: LocateOptions): Promise<string | null> {
		const namespace = url.rawHost || url.hostname;
		if (!namespace) throw new Error("Memory URL requires a namespace: memory://root or memory://global");
		if (namespace === PROJECTS_NAMESPACE) return null;
		if (namespace !== PROJECT_NAMESPACE && namespace !== GLOBAL_NAMESPACE) return null;
		const caller = resolveMemoryCaller(context);
		if (caller.backend === "off") return null;
		const global = namespace === GLOBAL_NAMESPACE;
		const agentDir = context?.memoryAgentDir ?? getAgentDir();
		const roots = global
			? [
					{
						root: getMemoriesDir(agentDir),
						defaultFile: globalMemoryDocument(agentDir, context, caller.session),
					},
				]
			: projectMemoryRootsForContext(context, caller.session, agentDir).map(project => ({
					root: project.root,
					defaultFile: path.basename(memoryDocumentPath(agentDir, project.cwd, "project")),
				}));
		let wouldBe: { root: string; target: string } | undefined;
		for (const entry of roots) {
			const located = await locateInRoot(url, entry.root, entry.defaultFile, global, options?.directory === true);
			if (located?.real !== undefined) return located.real;
			wouldBe ??= located ?? {
				root: path.resolve(entry.root),
				target: resolveMemoryUrlToPath(url, path.resolve(entry.root), entry.defaultFile, global),
			};
		}
		if (!options?.create || !wouldBe || global) return null;
		await ensureCreatableWithinRoot(wouldBe.target, wouldBe.root, "memory", url.href);
		return wouldBe.target;
	}

	locateSync(url: InternalUrl, context?: ResolveContext): string | undefined {
		try {
			const namespace = url.rawHost || url.hostname;
			const caller = resolveMemoryCaller(context);
			const agentDir = context?.memoryAgentDir ?? getAgentDir();
			if (namespace === GLOBAL_NAMESPACE) {
				return resolveMemoryUrlToPath(
					url,
					getMemoriesDir(agentDir),
					globalMemoryDocument(agentDir, context, caller.session),
					true,
				);
			}
			if (namespace === PROJECTS_NAMESPACE) return undefined;
			if (namespace !== PROJECT_NAMESPACE) return undefined;
			for (const project of projectMemoryRootsForContext(context, caller.session, agentDir)) {
				const defaultFile = path.basename(memoryDocumentPath(agentDir, project.cwd, "project"));
				const target = resolveMemoryUrlToPath(url, project.root, defaultFile);
				return target;
			}
		} catch {
			return undefined;
		}
		return undefined;
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const caller = resolveMemoryCaller(context);
		if (caller.backend === "off") throw new Error("Unknown protocol: memory://");
		const namespace = url.rawHost || url.hostname;
		if (!namespace) throw new Error("Memory URL requires a namespace: memory://root or memory://global");
		if (namespace === PROJECTS_NAMESPACE) {
			if (!context?.isImagineMode?.()) {
				throw new Error("Cross-project memory is only available in Imagine mode.");
			}
			if (caller.backend !== "local") {
				throw new Error("Cross-project memory requires memory.backend=local.");
			}
			const memoryAgentDir = context?.memoryAgentDir ?? (context?.session ? undefined : getAgentDir());
			if (!memoryAgentDir) throw new Error("Project memory storage is not available for this session.");
			const id = projectMemoryIndexId(url);
			if (!id) {
				const memories = await listStoredProjectMemories(memoryAgentDir);
				const content = memories.length
					? memories
							.map(
								memory =>
									`- ${memory.context} — ${memory.preview} — memory://projects/${encodeURIComponent(memory.id)}`,
							)
							.join("\n")
					: "No stored local project memories.";
				return {
					url: url.href,
					content,
					contentType: "text/markdown",
					size: Buffer.byteLength(content, "utf-8"),
					notes: [],
				};
			}
			const content = await readStoredProjectMemory(memoryAgentDir, id);
			if (content === undefined) throw new Error(`Project memory not found: ${url.href}`);
			return {
				url: url.href,
				content,
				contentType: "text/markdown",
				size: Buffer.byteLength(content, "utf-8"),
				notes: [],
			};
		}
		if (namespace !== PROJECT_NAMESPACE && namespace !== GLOBAL_NAMESPACE) throw unknownNamespaceError(namespace);
		const global = namespace === GLOBAL_NAMESPACE;
		const agentDir = context?.memoryAgentDir ?? getAgentDir();
		const roots = global
			? [
					{
						root: getMemoriesDir(agentDir),
						defaultFile: globalMemoryDocument(agentDir, context, caller.session),
					},
				]
			: projectMemoryRootsForContext(context, caller.session, agentDir).map(project => ({
					root: project.root,
					defaultFile: path.basename(memoryDocumentPath(agentDir, project.cwd, "project")),
				}));
		if (roots.length === 0) throw unavailableProjectError();
		let anyRootExists = false;
		for (const entry of roots) {
			try {
				await fs.stat(entry.root);
				anyRootExists = true;
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			const result = await tryResolveInRoot(url, entry.root, entry.defaultFile, global);
			if (result) return result;
		}
		if (!anyRootExists && !global) throw unavailableProjectError();
		throw new Error(`Memory file not found: ${url.href}`);
	}

	async complete(_query?: string, context?: ResolveContext): Promise<UrlCompletion[]> {
		const backend = resolveMemoryCaller(context).backend;
		if (backend === "off") return [];
		const suggestions: UrlCompletion[] = [
			{ value: PROJECT_NAMESPACE, description: "Project memory document" },
			{ value: GLOBAL_NAMESPACE, description: "Global memory document" },
		];
		if (context?.isImagineMode?.() && backend === "local") {
			suggestions.push({ value: PROJECTS_NAMESPACE, description: "Stored project memories" });
		}
		return suggestions;
	}
}
