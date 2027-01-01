import { prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { cfgMemoriesSummaryInjectionTokenLimit } from "./settings";
import type { Settings } from "../config/settings";
import { AgentTraceRecorder } from "../session/agent-trace-recorder";
import { createMemoryEditor } from "./editor";
import { clearMemoryQueue, startMemoryQueue } from "./queue";
import { getMemoryRoot, memoryDocumentPath, normalizeMemoryName, readMemoryDocument } from "./documents";
import type { MemoryScope } from "./queue";
import readPathTemplate from "../prompts/memories/read-path.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";

export {
	getMemoryRoot,
	listStoredProjectMemories,
	memoryDocumentPath,
	readMemoryDocument,
	readStoredProjectMemory,
} from "./documents";
export type { StoredProjectMemory } from "./documents";
export { sanitizeMemoryChange } from "./documents";
export { normalizeMemoryName } from "./documents";
export { enqueueMemoryChange, clearMemoryQueue, startMemoryQueue } from "./queue";
export type { MemoryChange, MemoryScope } from "./queue";

interface MemoryInstructionSession {
	promptPresetMemory?: string;
	sessionManager: Pick<
		AgentSession["sessionManager"],
		"getSessionFile" | "getBranch" | "appendCustomEntry" | "getSessionId"
	>;
}

export interface MemoryDocumentSnapshot {
	global: string;
	project: string;
}

interface CachedMemoryInstructions {
	key: MemoryCacheKey;
	snapshot: MemoryDocumentSnapshot;
	value: string | undefined;
}

interface MemoryCacheKey {
	sessionFile: string | undefined;
	projectRoot: string;
	globalDocumentPath: string;
	sessionId: string;
}

interface PersistedMemoryDocumentSnapshot extends MemoryDocumentSnapshot {
	root: string;
	globalDocumentPath?: string;
}

const MEMORY_SNAPSHOT_ENTRY_TYPE = "local-memory-document-snapshot";
const memoryInstructionsBySession = new WeakMap<MemoryInstructionSession, CachedMemoryInstructions>();

function getMemoryCacheKey(
	session: MemoryInstructionSession,
	projectRoot: string,
	globalDocumentPath: string,
): MemoryCacheKey {
	return {
		sessionFile: session.sessionManager.getSessionFile() ?? undefined,
		projectRoot,
		globalDocumentPath,
		sessionId: session.sessionManager.getSessionId(),
	};
}

function selectedMemoryName(
	session: MemoryInstructionSession | undefined,
	fallback: string | undefined,
): string | undefined {
	if (session && "promptPresetMemory" in session) return session.promptPresetMemory;
	return fallback;
}

function sameMemoryCacheKey(a: MemoryCacheKey, b: MemoryCacheKey): boolean {
	return (
		a.sessionFile === b.sessionFile &&
		a.projectRoot === b.projectRoot &&
		a.globalDocumentPath === b.globalDocumentPath &&
		a.sessionId === b.sessionId
	);
}

function readPersistedMemoryDocumentSnapshot(
	session: MemoryInstructionSession,
	projectRoot: string,
	globalDocumentPath: string,
	defaultGlobalDocument: boolean,
): MemoryDocumentSnapshot | undefined {
	const branch = session.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "custom" || entry.customType !== MEMORY_SNAPSHOT_ENTRY_TYPE) continue;
		const value: unknown = entry.data;
		if (!isPersistedMemoryDocumentSnapshot(value) || value.root !== projectRoot) return undefined;
		if (value.globalDocumentPath !== undefined) {
			if (value.globalDocumentPath !== globalDocumentPath) return undefined;
		} else if (!defaultGlobalDocument) {
			return undefined;
		}
		return { global: value.global, project: value.project };
	}
	return undefined;
}

function isPersistedMemoryDocumentSnapshot(value: unknown): value is PersistedMemoryDocumentSnapshot {
	if (typeof value !== "object" || value === null) return false;
	const snapshot = value as {
		root?: unknown;
		global?: unknown;
		project?: unknown;
		globalDocumentPath?: unknown;
	};
	return (
		typeof snapshot.root === "string" &&
		typeof snapshot.global === "string" &&
		typeof snapshot.project === "string" &&
		(snapshot.globalDocumentPath === undefined || typeof snapshot.globalDocumentPath === "string")
	);
}

async function readMemoryDocumentSnapshot(
	agentDir: string,
	cwd: string,
	settings: Settings,
	memoryName?: string,
): Promise<MemoryDocumentSnapshot> {
	const [global, project] = await Promise.all([
		readMemoryDocument(agentDir, cwd, "global", memoryName),
		readMemoryDocument(agentDir, cwd, "project"),
	]);
	return fitMemoryDocuments(global, project, cfgMemoriesSummaryInjectionTokenLimit.get(settings));
}

function fitMemoryDocuments(global: string, project: string, tokenLimit: number): MemoryDocumentSnapshot {
	const totalChars = Number.isFinite(tokenLimit) ? Math.max(0, Math.floor(tokenLimit)) * 4 : 0;
	if (totalChars === 0) return { global: "", project: "" };
	if (global.length + project.length <= totalChars) return { global: global.trim(), project: project.trim() };

	let globalChars = global && project ? Math.floor(totalChars / 2) : global ? totalChars : 0;
	let projectChars = project ? totalChars - globalChars : 0;
	if (global.length < globalChars) {
		projectChars += globalChars - global.length;
		globalChars = global.length;
	}
	if (project.length < projectChars) {
		globalChars = Math.min(global.length, globalChars + projectChars - project.length);
		projectChars = project.length;
	}
	return {
		global: truncateDocument(global, globalChars),
		project: truncateDocument(project, projectChars),
	};
}

function truncateDocument(text: string, maxChars: number): string {
	const value = text.trim();
	if (maxChars <= 0 || !value) return "";
	if (value.length <= maxChars) return value;
	const marker = "\n[truncated]";
	if (maxChars <= marker.length) return value.slice(0, maxChars);
	let prefix = value.slice(0, maxChars - marker.length);
	if (/[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
	return `${prefix}${marker}`;
}

function renderMemoryDocumentSnapshot(snapshot: MemoryDocumentSnapshot): string | undefined {
	if (!snapshot.global && !snapshot.project) return undefined;
	return prompt.render(readPathTemplate, {
		global_memory: snapshot.global,
		project_memory: snapshot.project,
	});
}

function cacheMemoryInstructions(
	session: MemoryInstructionSession,
	key: MemoryCacheKey,
	snapshot: MemoryDocumentSnapshot,
): string | undefined {
	const value = renderMemoryDocumentSnapshot(snapshot);
	memoryInstructionsBySession.set(session, { key, snapshot, value });
	return value;
}

/**
 * Read the snapshot this session currently uses for its prompt. On resume this
 * may intentionally be older than disk; the next context refresh compares it
 * before replacing it so an edit made while the process was down is not lost.
 */
export async function getMemoryDocumentSnapshot(
	agentDir: string,
	cwd: string,
	settings: Settings,
	session: MemoryInstructionSession,
	memoryName?: string,
): Promise<MemoryDocumentSnapshot> {
	const resolvedMemoryName = selectedMemoryName(session, memoryName);
	const projectRoot = getMemoryRoot(agentDir, cwd);
	const globalDocumentPath = memoryDocumentPath(agentDir, cwd, "global", resolvedMemoryName);
	const key = getMemoryCacheKey(session, projectRoot, globalDocumentPath);
	const cached = memoryInstructionsBySession.get(session);
	if (cached && sameMemoryCacheKey(cached.key, key)) return cached.snapshot;
	const persisted = readPersistedMemoryDocumentSnapshot(
		session,
		projectRoot,
		globalDocumentPath,
		resolvedMemoryName === undefined,
	);
	return persisted ?? (await readMemoryDocumentSnapshot(agentDir, cwd, settings, resolvedMemoryName));
}

/** Read the first prompt snapshot on the current branch, for cumulative context diffs after resume. */
export async function getInitialMemoryDocumentSnapshot(
	agentDir: string,
	cwd: string,
	settings: Settings,
	session: MemoryInstructionSession,
	memoryName?: string,
): Promise<MemoryDocumentSnapshot> {
	const resolvedMemoryName = selectedMemoryName(session, memoryName);
	const projectRoot = getMemoryRoot(agentDir, cwd);
	const globalDocumentPath = memoryDocumentPath(agentDir, cwd, "global", resolvedMemoryName);
	const branch = session.sessionManager.getBranch();
	let start = 0;
	for (let index = branch.length - 1; index >= 0; index--) {
		if (branch[index]?.type === "reset_boundary") {
			start = index + 1;
			break;
		}
	}
	for (let index = start; index < branch.length; index++) {
		const entry = branch[index];
		if (entry?.type !== "custom" || entry.customType !== MEMORY_SNAPSHOT_ENTRY_TYPE) continue;
		if (!isPersistedMemoryDocumentSnapshot(entry.data) || entry.data.root !== projectRoot) continue;
		if (
			entry.data.globalDocumentPath !== undefined
				? entry.data.globalDocumentPath !== globalDocumentPath
				: resolvedMemoryName !== undefined
		) {
			continue;
		}
		return { global: entry.data.global, project: entry.data.project };
	}
	return getMemoryDocumentSnapshot(agentDir, cwd, settings, session, memoryName);
}

/** Read and budget the current files on disk without changing the session snapshot. */
export function readCurrentMemoryDocumentSnapshot(
	agentDir: string,
	cwd: string,
	settings: Settings,
	memoryName?: string,
): Promise<MemoryDocumentSnapshot> {
	return readMemoryDocumentSnapshot(agentDir, cwd, settings, memoryName);
}

/** Commit a refreshed source snapshot for later prompt rebuilds and process resumes. */
export function updateMemoryDocumentSnapshot(
	agentDir: string,
	cwd: string,
	session: MemoryInstructionSession,
	snapshot: MemoryDocumentSnapshot,
	memoryName?: string,
): void {
	const resolvedMemoryName = selectedMemoryName(session, memoryName);
	const projectRoot = getMemoryRoot(agentDir, cwd);
	const globalDocumentPath = memoryDocumentPath(agentDir, cwd, "global", resolvedMemoryName);
	const key = getMemoryCacheKey(session, projectRoot, globalDocumentPath);
	session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, {
		root: projectRoot,
		globalDocumentPath,
		...snapshot,
	});
	cacheMemoryInstructions(session, key, snapshot);
}

/** Invalidate this conversation’s prompt snapshot after an explicit memory clear. */
export function clearMemoryToolDeveloperInstructionsCache(session: MemoryInstructionSession | undefined): void {
	if (!session) return;
	memoryInstructionsBySession.delete(session);
	// The marker makes a resumed process reread the now-cleared document state.
	session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE);
}

/** Build prompt instructions from a stable, budgeted snapshot of both documents. */
export async function buildMemoryToolDeveloperInstructions(
	agentDir: string,
	cwd: string,
	settings: Settings,
	session?: MemoryInstructionSession,
	memoryName?: string,
): Promise<string | undefined> {
	const resolvedMemoryName = selectedMemoryName(session, memoryName);
	if (resolvedMemoryName !== undefined) normalizeMemoryName(resolvedMemoryName);
	const projectRoot = getMemoryRoot(agentDir, cwd);
	const globalDocumentPath = memoryDocumentPath(agentDir, cwd, "global", resolvedMemoryName);
	const defaultGlobalDocument = resolvedMemoryName === undefined;
	if (!session) {
		return renderMemoryDocumentSnapshot(
			await readMemoryDocumentSnapshot(agentDir, cwd, settings, resolvedMemoryName),
		);
	}

	const key = getMemoryCacheKey(session, projectRoot, globalDocumentPath);
	const cached = memoryInstructionsBySession.get(session);
	if (cached && sameMemoryCacheKey(cached.key, key)) return cached.value;

	const persisted = readPersistedMemoryDocumentSnapshot(
		session,
		projectRoot,
		globalDocumentPath,
		defaultGlobalDocument,
	);
	const snapshot = persisted ?? (await readMemoryDocumentSnapshot(agentDir, cwd, settings, resolvedMemoryName));
	const currentMemoryName = selectedMemoryName(session, memoryName);
	const currentGlobalPath = memoryDocumentPath(agentDir, cwd, "global", currentMemoryName);
	if (!sameMemoryCacheKey(key, getMemoryCacheKey(session, projectRoot, currentGlobalPath))) {
		return buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, session, memoryName);
	}
	if (!persisted) {
		session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, {
			root: projectRoot,
			globalDocumentPath,
			...snapshot,
		});
	}
	return cacheMemoryInstructions(session, key, snapshot);
}

/** Start durable background editing and return the runner's release function. */
export function startMemoryStartupTask(options: {
	session: AgentSession;
	settings: Settings;
	modelRegistry: ModelRegistry;
	agentDir: string;
	taskDepth: number;
	memoryName?: string;
}): () => void {
	if (options.session.isDisposed) return () => {};
	const cwd = options.session.sessionManager.getCwd();
	const trace = new AgentTraceRecorder(() => options.session.sessionManager.getSessionFile?.());
	const memoryName = Object.hasOwn(options, "memoryName") ? options.memoryName : options.session.promptPresetMemory;
	const tracedEdit = createMemoryEditor({
		settings: options.settings,
		modelRegistry: options.modelRegistry,
		sessionId: options.session.sessionId,
		trace,
		agentId: options.session.sessionId,
	});
	const stop = startMemoryQueue(options.agentDir, cwd, tracedEdit, {
		memoryName,
		includeProject: options.taskDepth === 0,
		compactOnStart: options.taskDepth === 0,
		trace,
		agentId: options.session.sessionId,
		traceSessionFile: () => options.session.sessionManager.getSessionFile?.(),
	});
	return () => {
		stop();
		void trace.close();
	};
}

/** Clear one scoped editable document; legacy files remain preserved on disk. */
export function clearMemoryData(
	agentDir: string,
	cwd: string,
	scope: MemoryScope = "project",
	memoryName?: string,
): void {
	clearMemoryQueue(agentDir, cwd, scope, memoryName);
}
