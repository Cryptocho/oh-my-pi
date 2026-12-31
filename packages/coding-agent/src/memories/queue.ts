import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDbPath, logger } from "@oh-my-pi/pi-utils";

import { AGENT_TRACE_FILENAME, AgentTraceRecorder, type AgentTraceValue } from "../session/agent-trace-recorder";
import { redactMemorySecrets } from "../memory-backend/redact";
import {
	COMPACT_MEMORY_DOCUMENT_CHARS,
	memoryDocumentPath,
	normalizeMemoryName,
	readMemoryDocument,
	sanitizeMemoryChange,
} from "./documents";

export type MemoryScope = "global" | "project";

export interface MemoryQueueOptions {
	/** Named global document; absent selects the legacy global.md. */
	memoryName?: string;
	/** Whether this runner also owns the calling project's document. */
	includeProject?: boolean;
	/** Whether an existing oversized document is automatically compacted at startup. */
	compactOnStart?: boolean;
	trace?: AgentTraceRecorder;
	agentId?: string;
	traceSessionFile?: () => string | undefined;
}

export interface MemoryChangeSource {
	sessionId?: string;
	sessionFile?: string;
	toolCallId?: string;
}

export interface MemoryBatchSource extends MemoryChangeSource {
	changeId: number;
	traceId?: string;
}

export interface MemoryBatchContext {
	batchId: string;
	attempt: number;
	sources: readonly MemoryBatchSource[];
	trace?: AgentTraceRecorder;
	traceSuppressed?: boolean;
}

export interface MemoryChange {
	memory: string;
	context?: string;
}

export type MemoryEditor = (
	scope: MemoryScope,
	current: string,
	changes: readonly MemoryChange[],
	signal: AbortSignal,
	memoryName?: string,
	batch?: MemoryBatchContext,
) => Promise<string>;

type QueueDocumentScope = MemoryScope | `global:${string}`;

const MAX_ATTEMPTS = 3;
const LEASE_MS = 2 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
const PENDING_WAKE_MS = 10 * 1000;
const MAX_BATCH_CHANGES = 64;
const MAX_BATCH_CHARS = 16_000;
const COMPACTION_CHANGE: MemoryChange = {
	memory: "",
	context:
		"Compact the existing document: deduplicate and condense it while preserving all distinct critical facts. Do not add new facts.",
};

const QUEUE_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_queue_documents (
	document_path TEXT PRIMARY KEY,
	scope TEXT NOT NULL,
	cwd TEXT NOT NULL,
	owner_token TEXT,
	lease_until INTEGER,
	attempts INTEGER NOT NULL DEFAULT 0,
	blocked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS memory_queue_changes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	document_path TEXT NOT NULL,
	memory TEXT NOT NULL,
	context TEXT,
	created_at INTEGER NOT NULL,
	source_session_id TEXT,
	source_session_file TEXT,
	source_tool_call_id TEXT,
	trace_id TEXT
);
CREATE INDEX IF NOT EXISTS memory_queue_changes_document_id
	ON memory_queue_changes(document_path, id);
`;

interface QueueChangeRow {
	id: number;
	memory: string;
	context: string | null;
	source_session_id: string | null;
	source_session_file: string | null;
	source_tool_call_id: string | null;
	trace_id: string | null;
}

interface MemoryClaim {
	documentPath: string;
	scope: QueueDocumentScope;
	cwd: string;
	ownerToken: string;
	attempt: number;
	changes: MemoryChange[];
	sources: MemoryBatchSource[];
	batchId: string;
	trace?: AgentTraceRecorder;
	traceSessionFile?: string;
	traceSuppressed?: boolean;
	terminalOutcome?: "applied" | "no-op" | "cancelled" | "error";
	lastChangeId: number;
	latestChangeId: number;
}

interface QueueRunner {
	agentDir: string;
	cwd: string;
	edit: MemoryEditor;
	memoryName?: string;
	includeProject: boolean;
	compactOnStart: boolean;
	trace?: AgentTraceRecorder;
	agentId?: string;
	traceSessionFile?: () => string | undefined;
	stopped: boolean;
	claims: Map<AbortController, MemoryClaim>;
	wakeTimer?: NodeJS.Timeout;
}

const runnersByDb = new Map<string, Set<QueueRunner>>();

function openQueueDb(agentDir: string): Database {
	const dbPath = getAgentDbPath(agentDir);
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new Database(dbPath, { create: true });
	try {
		// Install the busy handler before any statement that can take a lock.
		db.exec("PRAGMA busy_timeout = 5000");
		db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
		db.exec(QUEUE_SCHEMA);
		const changeColumns = new Set(
			(db.prepare("PRAGMA table_info(memory_queue_changes)").all() as { name: string }[]).map(column => column.name),
		);
		for (const [column, sqlType] of [
			["source_session_id", "TEXT"],
			["source_session_file", "TEXT"],
			["source_tool_call_id", "TEXT"],
			["trace_id", "TEXT"],
		] as const) {
			if (!changeColumns.has(column)) {
				try {
					db.exec(`ALTER TABLE memory_queue_changes ADD COLUMN ${column} ${sqlType}`);
				} catch (error) {
					if (!String(error).includes("duplicate column name")) throw error;
				}
			}
		}
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

function withImmediateTransaction<T>(db: Database, fn: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = fn();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

function documentPaths(
	agentDir: string,
	cwd: string,
	memoryName?: string,
	includeProject = true,
): Map<string, QueueDocumentScope> {
	const globalScope: QueueDocumentScope =
		memoryName === undefined ? "global" : `global:${normalizeMemoryName(memoryName)}`;
	const documents = new Map<string, QueueDocumentScope>([
		[memoryDocumentPath(agentDir, cwd, "global", memoryName), globalScope],
	]);
	if (includeProject) documents.set(memoryDocumentPath(agentDir, cwd, "project"), "project");
	return documents;
}

function memoryNameForQueueScope(scope: QueueDocumentScope): string | undefined {
	return scope === "global" || scope === "project" ? undefined : normalizeMemoryName(scope.slice("global:".length));
}

function editorScope(scope: QueueDocumentScope): MemoryScope {
	return scope === "project" ? "project" : "global";
}

function kickRunner(runner: QueueRunner): void {
	if (runner.stopped) return;
	if (runner.wakeTimer) {
		clearTimeout(runner.wakeTimer);
		runner.wakeTimer = undefined;
	}
	try {
		while (!runner.stopped) {
			const claim = claimNext(runner);
			if (!claim) {
				schedulePendingWake(runner);
				return;
			}
			void processClaim(runner, claim);
		}
	} catch (error) {
		logger.warn("Memory queue claim failed", { error: String(error) });
	}
}

function schedulePendingWake(runner: QueueRunner): void {
	if (runner.stopped || runner.wakeTimer) return;
	const paths = [...documentPaths(runner.agentDir, runner.cwd, runner.memoryName, runner.includeProject).keys()];
	const documentPathsForRunner = [paths[0]!, paths[1] ?? paths[0]!];
	const db = openQueueDb(runner.agentDir);
	try {
		const rows = db
			.prepare(`
SELECT d.document_path
FROM memory_queue_documents d
WHERE d.document_path IN (?, ?)
	AND d.blocked = 0 AND d.attempts < ?
	AND d.owner_token IS NOT NULL AND d.lease_until > ?
	AND EXISTS (SELECT 1 FROM memory_queue_changes c WHERE c.document_path = d.document_path)
`)
			.all(documentPathsForRunner[0], documentPathsForRunner[1], MAX_ATTEMPTS, Date.now()) as {
			document_path: string;
		}[];
		const locallyClaimed = new Set([...runner.claims.values()].map(claim => claim.documentPath));
		if (!rows.some(row => !locallyClaimed.has(row.document_path))) return;
		runner.wakeTimer = setTimeout(() => {
			runner.wakeTimer = undefined;
			kickRunner(runner);
		}, PENDING_WAKE_MS).unref();
	} finally {
		db.close();
	}
}

function kickActiveRunners(agentDir: string): void {
	const runners = runnersByDb.get(getAgentDbPath(agentDir));
	if (!runners) return;
	for (const runner of runners) kickRunner(runner);
}

/** Persist a change before waking any active processor. */
export function enqueueMemoryChange(
	agentDir: string,
	cwd: string,
	scope: MemoryScope,
	change: MemoryChange,
	memoryName?: string,
	source?: MemoryChangeSource,
): { changeId: number; traceId?: string } | undefined {
	const safeChange = sanitizeMemoryChange(change);
	if (!safeChange.memory && !safeChange.context) return undefined;
	const documentScope =
		scope === "global" && memoryName !== undefined ? `global:${normalizeMemoryName(memoryName)}` : scope;
	const documentPath = memoryDocumentPath(agentDir, cwd, scope, memoryName);
	const traceId = source?.sessionFile?.endsWith(".jsonl") ? crypto.randomUUID() : undefined;
	const db = openQueueDb(agentDir);
	try {
		const changeId = withImmediateTransaction(db, () => {
			db.prepare(`
INSERT INTO memory_queue_documents (document_path, scope, cwd, attempts, blocked)
VALUES (?, ?, ?, 0, 0)
ON CONFLICT(document_path) DO UPDATE SET
	scope = excluded.scope,
	cwd = excluded.cwd,
	attempts = 0,
	blocked = 0
`).run(documentPath, documentScope, cwd);
			db.prepare(`
INSERT INTO memory_queue_changes (
	document_path, memory, context, created_at, source_session_id, source_session_file, source_tool_call_id, trace_id
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`).run(
				documentPath,
				safeChange.memory,
				safeChange.context ?? null,
				Date.now(),
				source?.sessionId ?? null,
				source?.sessionFile ?? null,
				source?.toolCallId ?? null,
				traceId ?? null,
			);
			return Number((db.query("SELECT last_insert_rowid() AS id").get() as { id: number | bigint }).id);
		});
		kickActiveRunners(agentDir);
		return { changeId, ...(traceId ? { traceId } : {}) };
	} finally {
		db.close();
	}
}

/** Start processing queued memory changes; the returned function stops this runner. */
export function startMemoryQueue(
	agentDir: string,
	cwd: string,
	edit: MemoryEditor,
	options: MemoryQueueOptions = {},
): () => void {
	const runner: QueueRunner = {
		agentDir,
		cwd,
		edit,
		memoryName: options.memoryName,
		includeProject: options.includeProject ?? true,
		compactOnStart: options.compactOnStart ?? true,
		trace: options.trace,
		agentId: options.agentId,
		traceSessionFile: options.traceSessionFile,
		stopped: false,
		claims: new Map(),
	};
	const dbPath = getAgentDbPath(agentDir);
	let runners = runnersByDb.get(dbPath);
	if (!runners) {
		runners = new Set();
		runnersByDb.set(dbPath, runners);
	}
	runners.add(runner);
	void initializeRunner(runner).catch(error => {
		if (!runner.stopped) logger.warn("Memory queue startup failed", { error: String(error) });
	});

	return () => {
		if (runner.stopped) return;
		runner.stopped = true;
		for (const [controller, claim] of runner.claims) {
			if (finishQueueClaim(runner, claim, "cancelled", { reason: "runner-stopped" })) {
				startSourceTraceLinks(runner, claim, "cancelled");
				controller.abort();
				try {
					releaseClaim(agentDir, claim);
				} catch (error) {
					logger.debug("Memory queue shutdown release failed", { error: String(error) });
				}
			}
		}
		if (runner.wakeTimer) clearTimeout(runner.wakeTimer);
		runners?.delete(runner);
		if (runners?.size === 0) runnersByDb.delete(dbPath);
		kickActiveRunners(agentDir);
	};
}

async function initializeRunner(runner: QueueRunner): Promise<void> {
	recoverExpiredClaims(runner.agentDir);
	if (runner.stopped) return;

	if (runner.compactOnStart) {
		for (const [documentPath, scope] of documentPaths(
			runner.agentDir,
			runner.cwd,
			runner.memoryName,
			runner.includeProject,
		)) {
			const current = await readMemoryDocument(
				runner.agentDir,
				runner.cwd,
				editorScope(scope),
				memoryNameForQueueScope(scope),
			);
			if (current.length >= COMPACT_MEMORY_DOCUMENT_CHARS) {
				const traceSessionFile = runner.traceSessionFile?.();
				const source = traceSessionFile?.endsWith(".jsonl")
					? { sessionId: runner.agentId, sessionFile: traceSessionFile }
					: undefined;
				if (enqueueCompactionIfNeeded(runner.agentDir, runner.cwd, scope, documentPath, source)) {
					kickActiveRunners(runner.agentDir);
				}
			}
		}
	}
	kickRunner(runner);
}

function enqueueCompactionIfNeeded(
	agentDir: string,
	cwd: string,
	scope: QueueDocumentScope,
	documentPath: string,
	source?: MemoryChangeSource,
): boolean {
	const db = openQueueDb(agentDir);
	try {
		return withImmediateTransaction(db, () => {
			const pending = db
				.prepare("SELECT 1 AS pending FROM memory_queue_changes WHERE document_path = ? LIMIT 1")
				.get(documentPath);
			if (pending) return false;
			db.prepare(`
INSERT INTO memory_queue_documents (document_path, scope, cwd, attempts, blocked)
VALUES (?, ?, ?, 0, 0)
ON CONFLICT(document_path) DO UPDATE SET
\tscope = excluded.scope,
\tcwd = excluded.cwd,
\tattempts = 0,
\tblocked = 0
`).run(documentPath, scope, cwd);
			db.prepare(`
INSERT INTO memory_queue_changes (
	document_path, memory, context, created_at, source_session_id, source_session_file
)
VALUES (?, ?, ?, ?, ?, ?)
`).run(
				documentPath,
				COMPACTION_CHANGE.memory,
				COMPACTION_CHANGE.context ?? null,
				Date.now(),
				source?.sessionId ?? null,
				source?.sessionFile ?? null,
			);
			return true;
		});
	} finally {
		db.close();
	}
}

function recoverExpiredClaims(agentDir: string): void {
	const db = openQueueDb(agentDir);
	try {
		withImmediateTransaction(db, () => {
			const now = Date.now();
			db.prepare(`
UPDATE memory_queue_documents
SET owner_token = NULL, lease_until = NULL
WHERE owner_token IS NOT NULL AND lease_until <= ? AND attempts < ?
`).run(now, MAX_ATTEMPTS);
			db.prepare(`
UPDATE memory_queue_documents
SET owner_token = NULL, lease_until = NULL, blocked = 1
WHERE owner_token IS NOT NULL AND lease_until <= ? AND attempts >= ?
`).run(now, MAX_ATTEMPTS);
		});
	} finally {
		db.close();
	}
}

function claimNext(runner: QueueRunner): MemoryClaim | undefined {
	const paths = [...documentPaths(runner.agentDir, runner.cwd, runner.memoryName, runner.includeProject).keys()];
	const documentPathsForRunner = [paths[0]!, paths[1] ?? paths[0]!];
	const db = openQueueDb(runner.agentDir);
	try {
		return withImmediateTransaction(db, () => {
			const now = Date.now();
			const candidate = db
				.prepare(
					`SELECT d.document_path, d.scope, d.cwd
FROM memory_queue_documents d
WHERE d.document_path IN (?, ?)
		AND d.blocked = 0
		AND d.attempts < ?
		AND (d.owner_token IS NULL OR d.lease_until <= ?)
		AND EXISTS (SELECT 1 FROM memory_queue_changes c WHERE c.document_path = d.document_path)
ORDER BY (SELECT MIN(c.id) FROM memory_queue_changes c WHERE c.document_path = d.document_path)
LIMIT 1`,
				)
				.get(documentPathsForRunner[0], documentPathsForRunner[1], MAX_ATTEMPTS, now) as {
				document_path: string;
				scope: QueueDocumentScope;
				cwd: string;
			} | null;
			if (!candidate) return undefined;

			const ownerToken = crypto.randomUUID();
			const claimResult = db
				.prepare(`
UPDATE memory_queue_documents
SET owner_token = ?, lease_until = ?, attempts = attempts + 1
WHERE document_path = ? AND blocked = 0 AND attempts < ?
	AND (owner_token IS NULL OR lease_until <= ?)
`)
				.run(ownerToken, now + LEASE_MS, candidate.document_path, MAX_ATTEMPTS, now);
			if (claimResult.changes !== 1) return undefined;

			const rows = db
				.prepare(`
SELECT id, memory, context, source_session_id, source_session_file, source_tool_call_id, trace_id
FROM memory_queue_changes
WHERE document_path = ?
ORDER BY id
LIMIT ?
`)
				.all(candidate.document_path, MAX_BATCH_CHANGES) as QueueChangeRow[];
			if (rows.length === 0) {
				db.prepare("DELETE FROM memory_queue_documents WHERE document_path = ? AND owner_token = ?").run(
					candidate.document_path,
					ownerToken,
				);
				return undefined;
			}
			const latestChange = db
				.prepare("SELECT MAX(id) AS id FROM memory_queue_changes WHERE document_path = ?")
				.get(candidate.document_path) as { id: number | null };
			const attempt = db
				.prepare("SELECT attempts FROM memory_queue_documents WHERE document_path = ?")
				.get(candidate.document_path) as { attempts: number };
			const traceSessionFile = runner.traceSessionFile?.();
			const batch = takeChangeBatch(rows);
			const hasUnlinkedSource = batch.sources.some(source => !source.sessionFile?.endsWith(".jsonl"));
			const traceSuppressed = runner.traceSessionFile !== undefined && (!traceSessionFile || hasUnlinkedSource);
			return {
				documentPath: candidate.document_path,
				scope: candidate.scope,
				cwd: candidate.cwd,
				ownerToken,
				attempt: attempt.attempts,
				latestChangeId: latestChange.id ?? 0,
				batchId: crypto.randomUUID(),
				traceSessionFile,
				trace: traceSuppressed
					? undefined
					: traceSessionFile
						? new AgentTraceRecorder(() => traceSessionFile)
						: runner.trace,
				traceSuppressed,
				...batch,
			};
		});
	} finally {
		db.close();
	}
}

function takeChangeBatch(rows: QueueChangeRow[]): Pick<MemoryClaim, "changes" | "sources" | "lastChangeId"> {
	const changes: MemoryChange[] = [];
	const sources: MemoryBatchSource[] = [];
	let lastChangeId = 0;
	let batchChars = 2;
	for (const row of rows) {
		const change = row.context === null ? { memory: row.memory } : { memory: row.memory, context: row.context };
		const nextChars = batchChars + (changes.length > 0 ? 1 : 0) + JSON.stringify(change).length;
		if (changes.length > 0 && nextChars > MAX_BATCH_CHARS) break;
		changes.push(change);
		sources.push({
			changeId: row.id,
			...(row.source_session_id ? { sessionId: row.source_session_id } : {}),
			...(row.source_session_file ? { sessionFile: row.source_session_file } : {}),
			...(row.source_tool_call_id ? { toolCallId: row.source_tool_call_id } : {}),
			...(row.trace_id ? { traceId: row.trace_id } : {}),
		});
		lastChangeId = row.id;
		batchChars = nextChars;
	}
	return { changes, sources, lastChangeId };
}

async function processClaim(runner: QueueRunner, claim: MemoryClaim): Promise<void> {
	const controller = new AbortController();
	runner.claims.set(controller, claim);
	const heartbeat = setInterval(() => {
		if (controller.signal.aborted || runner.stopped) return;
		try {
			refreshClaimLease(runner.agentDir, claim);
		} catch (error) {
			logger.debug("Memory queue lease refresh failed", { error: String(error) });
		}
	}, HEARTBEAT_MS);

	try {
		const memoryName = memoryNameForQueueScope(claim.scope);
		const scope = editorScope(claim.scope);
		recordQueueTrace(runner, claim, "queue.start");
		const current = await readMemoryDocument(runner.agentDir, claim.cwd, scope, memoryName);
		const output = await runner.edit(scope, current, claim.changes, controller.signal, memoryName, {
			batchId: claim.batchId,
			attempt: claim.attempt,
			sources: claim.sources,
			trace: claim.trace,
			traceSuppressed: claim.traceSuppressed,
		});
		if (controller.signal.aborted || runner.stopped || claim.terminalOutcome) {
			if (!runner.stopped) releaseClaim(runner.agentDir, claim);
			if (!claim.terminalOutcome) {
				if (finishQueueClaim(runner, claim, "cancelled", { reason: "aborted" })) {
					startSourceTraceLinks(runner, claim, "cancelled");
				}
			}
			return;
		}
		const temporaryPath = `${claim.documentPath}.memory-queue-${claim.ownerToken}.tmp`;
		try {
			await Bun.write(temporaryPath, output);
			if (controller.signal.aborted || runner.stopped || claim.terminalOutcome) {
				if (
					!claim.terminalOutcome &&
					finishQueueClaim(runner, claim, "cancelled", { reason: "aborted-during-write" })
				) {
					startSourceTraceLinks(runner, claim, "cancelled");
				}
				return;
			}
			const committed = commitOutput(runner.agentDir, claim, temporaryPath);
			const outcome = committed ? (output.trim() === current.trim() ? "no-op" : "applied") : "cancelled";
			if (
				finishQueueClaim(runner, claim, outcome, {
					...(outcome === "no-op" ? { decision: "no-change" } : {}),
					...(committed ? {} : { reason: "claim-lost-before-commit" }),
				})
			) {
				startSourceTraceLinks(runner, claim, outcome);
			}
		} finally {
			fs.rmSync(temporaryPath, { force: true });
		}
	} catch (error) {
		try {
			if (!runner.stopped) {
				if (controller.signal.aborted) releaseClaim(runner.agentDir, claim);
				else failClaim(runner.agentDir, claim);
			}
		} catch (releaseError) {
			logger.debug("Memory queue claim release failed", { error: String(releaseError) });
		}
		if (!claim.terminalOutcome && !runner.stopped) {
			const outcome = controller.signal.aborted ? "cancelled" : "error";
			if (
				finishQueueClaim(runner, claim, outcome, {
					error: redactMemorySecrets(String(error)),
				})
			) {
				startSourceTraceLinks(runner, claim, outcome);
			}
		}
		if (!controller.signal.aborted && !runner.stopped) {
			logger.warn("Memory queue edit failed", { scope: claim.scope, error: String(error) });
		}
	} finally {
		clearInterval(heartbeat);
		runner.claims.delete(controller);
		void claim.trace?.close();
		kickActiveRunners(runner.agentDir);
	}
}

function finishQueueClaim(
	runner: QueueRunner,
	claim: MemoryClaim,
	outcome: "applied" | "no-op" | "cancelled" | "error",
	extra: Record<string, AgentTraceValue> = {},
): boolean {
	if (claim.terminalOutcome) return false;
	claim.terminalOutcome = outcome;
	recordQueueTrace(runner, claim, "queue.commit", { outcome, ...extra });
	return true;
}

function startSourceTraceLinks(
	runner: QueueRunner,
	claim: MemoryClaim,
	outcome: "applied" | "no-op" | "cancelled" | "error",
): void {
	void recordSourceTraceLinks(runner, claim, outcome).catch(error => {
		logger.debug("Memory queue source trace link failed", { error: String(error) });
	});
}

async function recordSourceTraceLinks(
	runner: QueueRunner,
	claim: MemoryClaim,
	outcome: "applied" | "no-op" | "cancelled" | "error",
): Promise<void> {
	const workerSessionFile = claim.traceSessionFile;
	if (claim.traceSuppressed || !workerSessionFile?.endsWith(".jsonl")) return;
	const workerArtifactTrace = path.join(
		path.dirname(workerSessionFile),
		path.basename(workerSessionFile, ".jsonl"),
		AGENT_TRACE_FILENAME,
	);
	const bySourceFile = new Map<string, MemoryBatchSource[]>();
	for (const source of claim.sources) {
		if (!source.sessionFile || source.sessionFile === workerSessionFile) continue;
		const batch = bySourceFile.get(source.sessionFile) ?? [];
		batch.push(source);
		bySourceFile.set(source.sessionFile, batch);
	}
	await Promise.all(
		[...bySourceFile].map(async ([sourceSessionFile, sources]) => {
			const recorder = new AgentTraceRecorder(() => sourceSessionFile);
			const sourceArtifactDir = path.join(
				path.dirname(sourceSessionFile),
				path.basename(sourceSessionFile, ".jsonl"),
			);
			recorder.record({
				agent: "memory",
				agentId: runner.agentId ?? "memory",
				event: "queue.trace-link",
				traceId: claim.batchId,
				...(sources.length === 1 && sources[0]?.sessionFile && sources[0]?.traceId
					? { parentTraceId: sources[0].traceId }
					: {}),
				details: {
					outcome,
					sourceChangeIds: sources.map(source => source.changeId),
					sourceTraceIds: sources.flatMap(source => (source.traceId ? [source.traceId] : [])),
					workerTraceFile: path.relative(sourceArtifactDir, workerArtifactTrace),
				},
			});
			await recorder.close();
		}),
	);
}

function recordQueueTrace(
	runner: QueueRunner,
	claim: MemoryClaim,
	event: string,
	extra: Record<string, AgentTraceValue> = {},
): void {
	(claim.traceSuppressed ? undefined : (claim.trace ?? runner.trace))?.record({
		agent: "memory",
		agentId: runner.agentId ?? "memory",
		event,
		traceId: claim.batchId,
		...(claim.sources.length === 1 && claim.sources[0]?.sessionFile && claim.sources[0]?.traceId
			? { parentTraceId: claim.sources[0].traceId }
			: {}),
		details: {
			scope: editorScope(claim.scope),
			documentScope: claim.scope,
			documentPath: claim.documentPath,
			attempt: claim.attempt,
			sources: claim.sources.map(source => ({
				changeId: source.changeId,
				...(source.sessionId ? { sessionId: source.sessionId } : {}),
				...(source.sessionFile ? { sessionFile: source.sessionFile } : {}),
				...(source.toolCallId ? { toolCallId: source.toolCallId } : {}),
				...(source.traceId ? { traceId: source.traceId } : {}),
			})),
			...extra,
		},
	});
}

function refreshClaimLease(agentDir: string, claim: MemoryClaim): void {
	const db = openQueueDb(agentDir);
	try {
		db.prepare(`
UPDATE memory_queue_documents SET lease_until = ?
WHERE document_path = ? AND owner_token = ?
`).run(Date.now() + LEASE_MS, claim.documentPath, claim.ownerToken);
	} finally {
		db.close();
	}
}

function commitOutput(agentDir: string, claim: MemoryClaim, temporaryPath: string): boolean {
	const db = openQueueDb(agentDir);
	try {
		return withImmediateTransaction(db, () => {
			const owned = db
				.prepare("SELECT 1 AS owned FROM memory_queue_documents WHERE document_path = ? AND owner_token = ?")
				.get(claim.documentPath, claim.ownerToken);
			if (!owned) return false;

			fs.renameSync(temporaryPath, claim.documentPath);
			db.prepare("DELETE FROM memory_queue_changes WHERE document_path = ? AND id <= ?").run(
				claim.documentPath,
				claim.lastChangeId,
			);
			const hasMore = db
				.prepare("SELECT 1 AS pending FROM memory_queue_changes WHERE document_path = ? LIMIT 1")
				.get(claim.documentPath);
			if (hasMore) {
				db.prepare(`
UPDATE memory_queue_documents
SET owner_token = NULL, lease_until = NULL, attempts = 0, blocked = 0
WHERE document_path = ? AND owner_token = ?
`).run(claim.documentPath, claim.ownerToken);
			} else {
				db.prepare("DELETE FROM memory_queue_documents WHERE document_path = ? AND owner_token = ?").run(
					claim.documentPath,
					claim.ownerToken,
				);
			}
			return true;
		});
	} finally {
		db.close();
	}
}

function releaseClaim(agentDir: string, claim: MemoryClaim): void {
	const db = openQueueDb(agentDir);
	try {
		db.prepare(`
UPDATE memory_queue_documents
SET owner_token = NULL, lease_until = NULL, attempts = 0, blocked = 0
WHERE document_path = ? AND owner_token = ?
`).run(claim.documentPath, claim.ownerToken);
	} finally {
		db.close();
	}
}

function failClaim(agentDir: string, claim: MemoryClaim): void {
	const db = openQueueDb(agentDir);
	try {
		withImmediateTransaction(db, () => {
			const state = db
				.prepare(`
SELECT attempts,
	EXISTS (SELECT 1 FROM memory_queue_changes c WHERE c.document_path = d.document_path AND c.id > ?) AS has_new_changes
FROM memory_queue_documents d
WHERE document_path = ? AND owner_token = ?
`)
				.get(claim.latestChangeId, claim.documentPath, claim.ownerToken) as {
				attempts: number;
				has_new_changes: number;
			} | null;
			if (!state) return;
			if (state.has_new_changes || state.attempts !== claim.attempt) {
				db.prepare(`
UPDATE memory_queue_documents
SET owner_token = NULL, lease_until = NULL, attempts = 0, blocked = 0
WHERE document_path = ? AND owner_token = ?
`).run(claim.documentPath, claim.ownerToken);
				return;
			}
			if (state.attempts >= MAX_ATTEMPTS) {
				db.prepare(`
UPDATE memory_queue_documents SET owner_token = NULL, lease_until = NULL, blocked = 1
WHERE document_path = ? AND owner_token = ?
`).run(claim.documentPath, claim.ownerToken);
			} else {
				db.prepare(`
UPDATE memory_queue_documents SET owner_token = NULL, lease_until = NULL
WHERE document_path = ? AND owner_token = ?
`).run(claim.documentPath, claim.ownerToken);
			}
		});
	} finally {
		db.close();
	}
}

/** Clear queued changes and fence in-flight writers with an empty reset document. */
export function clearMemoryQueue(agentDir: string, cwd: string, scope: MemoryScope, memoryName?: string): void {
	const documentPath = memoryDocumentPath(agentDir, cwd, scope, memoryName);
	for (const runner of runnersByDb.get(getAgentDbPath(agentDir)) ?? []) {
		for (const [controller, claim] of runner.claims) {
			if (claim.documentPath === documentPath) controller.abort();
		}
	}

	const db = openQueueDb(agentDir);
	try {
		withImmediateTransaction(db, () => {
			db.prepare("DELETE FROM memory_queue_changes WHERE document_path = ?").run(documentPath);
			db.prepare("DELETE FROM memory_queue_documents WHERE document_path = ?").run(documentPath);
			atomicWriteDocument(documentPath, "");
		});
	} finally {
		db.close();
	}
}

function atomicWriteDocument(documentPath: string, contents: string): void {
	fs.mkdirSync(path.dirname(documentPath), { recursive: true });
	const temporaryPath = `${documentPath}.memory-queue-${crypto.randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
		fs.renameSync(temporaryPath, documentPath);
	} finally {
		fs.rmSync(temporaryPath, { force: true });
	}
}
