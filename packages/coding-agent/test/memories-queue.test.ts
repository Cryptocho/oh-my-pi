import { describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";
import {
	clearMemoryQueue,
	enqueueMemoryChange,
	startMemoryQueue,
	type MemoryBatchContext,
	type MemoryChange,
	type MemoryScope,
} from "@oh-my-pi/pi-coding-agent/memories/queue";
import { getMemoryRoot, memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories/documents";
import { recordMemoryTrace } from "@oh-my-pi/pi-coding-agent/memories/trace";
import { AGENT_TRACE_FILENAME, AgentTraceRecorder } from "@oh-my-pi/pi-coding-agent/session/agent-trace-recorder";

interface TempProject {
	dir: TempDir;
	agentDir: string;
	cwd: string;
}

async function waitFor(condition: () => boolean | Promise<boolean>, message: string): Promise<void> {
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		if (await condition()) return;
		await Bun.sleep(10);
	}
	throw new Error(message);
}

async function readDocument(documentPath: string): Promise<string | undefined> {
	try {
		return await Bun.file(documentPath).text();
	} catch {
		return undefined;
	}
}

function tempProject(): TempProject {
	const dir = TempDir.createSync("memory-queue-");
	return { dir, agentDir: dir.join("agent"), cwd: dir.join("project") };
}

describe("local memory change queue", () => {
	it("processes global and project documents concurrently", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const scopes = new Set<MemoryScope>();
			stop = startMemoryQueue(agentDir, cwd, async (scope, _current, changes) => {
				scopes.add(scope);
				if (scopes.size === 2) started.resolve();
				await release.promise;
				return `${scope}:${changes.map(change => change.memory).join(",")}`;
			});

			enqueueMemoryChange(agentDir, cwd, "global", { memory: "global fact" });
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "project fact" });
			await started.promise;
			expect(scopes).toEqual(new Set(["global", "project"]));
			release.resolve();
			const globalPath = memoryDocumentPath(agentDir, cwd, "global");
			const projectPath = memoryDocumentPath(agentDir, cwd, "project");
			await waitFor(
				() => Bun.file(globalPath).size > 0 && Bun.file(projectPath).size > 0,
				"both scoped documents should be written",
			);
			expect(await readDocument(globalPath)).toBe("global:global fact");
			expect(await readDocument(projectPath)).toBe("project:project fact");
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("preserves source-session links when migrating an existing queue", async () => {
		const dir = TempDir.createSync("memory-queue-migration-");
		const agentDir = dir.join("agent");
		const cwd = dir.join("project");
		const sourceSessionFile = dir.join("source.jsonl");
		const workerSessionFile = dir.join("worker.jsonl");
		let stop: (() => void) | undefined;
		let trace: AgentTraceRecorder | undefined;
		try {
			fs.mkdirSync(agentDir, { recursive: true });
			const db = new Database(getAgentDbPath(agentDir), { create: true });
			try {
				db.exec(`
CREATE TABLE memory_queue_documents (
	document_path TEXT PRIMARY KEY,
	scope TEXT NOT NULL,
	cwd TEXT NOT NULL,
	owner_token TEXT,
	lease_until INTEGER,
	attempts INTEGER NOT NULL DEFAULT 0,
	blocked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE memory_queue_changes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	document_path TEXT NOT NULL,
	memory TEXT NOT NULL,
	context TEXT,
	created_at INTEGER NOT NULL
);
`);
			} finally {
				db.close();
			}

			const batch = Promise.withResolvers<MemoryBatchContext>();
			const queued = enqueueMemoryChange(agentDir, cwd, "project", { memory: "durable preference" }, undefined, {
				sessionId: "source-session",
				sessionFile: sourceSessionFile,
				toolCallId: "learn-42",
			});
			if (!queued?.traceId) throw new Error("Expected a trace ID for the persisted source");
			await recordMemoryTrace(sourceSessionFile, {
				agent: "memory",
				agentId: "source-session",
				event: "queue.enqueue",
				traceId: queued.traceId,
				details: { changeId: queued.changeId, toolCallId: "learn-42", outcome: "queued" },
			});
			trace = new AgentTraceRecorder(() => workerSessionFile);
			stop = startMemoryQueue(
				agentDir,
				cwd,
				async (_scope, _current, _changes, _signal, _name, context) => {
					batch.resolve(context!);
					return "durable preference\n";
				},
				{ trace, agentId: "worker-session", traceSessionFile: () => workerSessionFile },
			);

			const received = await batch.promise;
			expect(received.sources).toHaveLength(1);
			expect(received.sources[0]).toMatchObject({
				sessionId: "source-session",
				sessionFile: sourceSessionFile,
				toolCallId: "learn-42",
				changeId: expect.any(Number),
				traceId: expect.any(String),
			});
			await waitFor(
				async () => (await readDocument(memoryDocumentPath(agentDir, cwd, "project"))) === "durable preference\n",
				"the migrated queue should still commit",
			);
			stop?.();
			stop = undefined;
			await trace.close();
			const sourceTracePath = dir.join("source", AGENT_TRACE_FILENAME);
			await waitFor(
				async () =>
					(
						await Bun.file(sourceTracePath)
							.text()
							.catch(() => "")
					).includes('"event":"queue.trace-link"'),
				"the source session should receive a reverse trace link",
			);
			const sourceTrace = await Bun.file(sourceTracePath).text();
			expect(sourceTrace).toContain('"event":"queue.enqueue"');
			expect(sourceTrace).toContain('"event":"queue.trace-link"');
			expect(sourceTrace).toContain("../worker/__agent-trace.ndjson");
			expect(sourceTrace).not.toContain("durable preference");
			await waitFor(
				async () =>
					(
						await Bun.file(dir.join("worker", AGENT_TRACE_FILENAME))
							.text()
							.catch(() => "")
					).includes('"event":"queue.commit"'),
				"the worker session should have the final queue outcome",
			);
			const flushedWorkerTrace = await Bun.file(dir.join("worker", AGENT_TRACE_FILENAME)).text();
			expect(flushedWorkerTrace).toContain('"event":"queue.start"');
			expect(flushedWorkerTrace).toContain('"event":"queue.commit"');
			expect(flushedWorkerTrace).toContain('"outcome":"applied"');
			const commitEvents = flushedWorkerTrace
				.trim()
				.split("\n")
				.map(line => JSON.parse(line))
				.filter(record => record.event === "queue.commit" && record.traceId === received.batchId);
			expect(commitEvents.map(record => record.details.outcome)).toEqual(["applied"]);
		} finally {
			stop?.();
			await trace?.close();
			dir.removeSync();
		}
	});

	it("traces bounded edit errors and runner cancellation", async () => {
		const failed = tempProject();
		const failedSessionFile = failed.dir.join("failed-worker.jsonl");
		const failedTrace = new AgentTraceRecorder(() => failedSessionFile);
		let stopFailed: (() => void) | undefined;
		try {
			stopFailed = startMemoryQueue(
				failed.agentDir,
				failed.cwd,
				async () => {
					throw new Error("model request failed");
				},
				{ trace: failedTrace, agentId: "failed-worker" },
			);
			enqueueMemoryChange(failed.agentDir, failed.cwd, "project", { memory: "must be retained" });
			const failedTracePath = failed.dir.join("failed-worker", AGENT_TRACE_FILENAME);
			await waitFor(
				async () =>
					(
						await Bun.file(failedTracePath)
							.text()
							.catch(() => "")
					).includes('"outcome":"error"'),
				"failed edits should leave an error trace",
			);
			stopFailed();
			await failedTrace.close();
			expect(await Bun.file(failedTracePath).text()).toContain('"event":"queue.commit"');
		} finally {
			stopFailed?.();
			await failedTrace.close();
			failed.dir.removeSync();
		}

		const cancelled = tempProject();
		const cancelledSessionFile = cancelled.dir.join("cancelled-worker.jsonl");
		const cancelledTrace = new AgentTraceRecorder(() => cancelledSessionFile);
		let stopCancelled: (() => void) | undefined;
		try {
			const started = Promise.withResolvers<void>();
			stopCancelled = startMemoryQueue(
				cancelled.agentDir,
				cancelled.cwd,
				async (_scope, _current, _changes, signal) => {
					started.resolve();
					await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
					return "must not commit";
				},
				{
					trace: cancelledTrace,
					agentId: "cancelled-worker",
				},
			);
			enqueueMemoryChange(cancelled.agentDir, cancelled.cwd, "project", { memory: "cancel this batch" });
			await started.promise;
			stopCancelled();
			await cancelledTrace.close();

			const cancelledTracePath = cancelled.dir.join("cancelled-worker", AGENT_TRACE_FILENAME);
			await waitFor(
				async () =>
					(
						await Bun.file(cancelledTracePath)
							.text()
							.catch(() => "")
					).includes('"outcome":"cancelled"'),
				"the cancelled batch should leave an outcome trace",
			);
			expect(await Bun.file(cancelledTracePath).text()).toContain('"outcome":"cancelled"');
			expect(await readDocument(memoryDocumentPath(cancelled.agentDir, cancelled.cwd, "project"))).toBeUndefined();
		} finally {
			stopCancelled?.();
			await cancelledTrace.close();
			cancelled.dir.removeSync();
		}
	});

	it("does not write a sessionless batch into another session's trace", async () => {
		const { dir, agentDir, cwd } = tempProject();
		const unrelatedSessionFile = dir.join("unrelated.jsonl");
		const unrelatedTrace = new AgentTraceRecorder(() => unrelatedSessionFile);
		let stop: (() => void) | undefined;
		try {
			const started = Promise.withResolvers<void>();
			let received: MemoryBatchContext | undefined;
			stop = startMemoryQueue(
				agentDir,
				cwd,
				async (_scope, _current, _changes, _signal, _name, batch) => {
					received = batch;
					started.resolve();
					return "processed without session trace";
				},
				{
					trace: unrelatedTrace,
					agentId: "unrelated-session",
					traceSessionFile: () => unrelatedSessionFile,
				},
			);
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "sessionless change" });
			await started.promise;
			expect(received?.traceSuppressed).toBe(true);
			expect(received?.trace).toBeUndefined();
			await waitFor(
				async () =>
					(await readDocument(memoryDocumentPath(agentDir, cwd, "project"))) === "processed without session trace",
				"sessionless changes should still be processed",
			);
			await unrelatedTrace.close();
			expect(await Bun.file(dir.join("unrelated", AGENT_TRACE_FILENAME)).exists()).toBe(false);
		} finally {
			stop?.();
			await unrelatedTrace.close();
			dir.removeSync();
		}
	});

	it("keeps queued named-global edits on their own documents across preset scopes", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stopWhale: (() => void) | undefined;
		let stopReview: (() => void) | undefined;
		try {
			const whaleEditorNames: string[] = [];
			const reviewEditorNames: string[] = [];
			stopWhale = startMemoryQueue(
				agentDir,
				cwd,
				async (_scope, _current, changes, _signal, memoryName) => {
					whaleEditorNames.push(memoryName ?? "default");
					return `whale:${changes.map(change => change.memory).join(",")}`;
				},
				{ memoryName: "whale" },
			);
			stopReview = startMemoryQueue(
				agentDir,
				cwd,
				async (_scope, _current, changes, _signal, memoryName) => {
					reviewEditorNames.push(memoryName ?? "default");
					return `review:${changes.map(change => change.memory).join(",")}`;
				},
				{ memoryName: "review" },
			);
			enqueueMemoryChange(agentDir, cwd, "global", { memory: "first profile" }, "whale");
			enqueueMemoryChange(agentDir, cwd, "global", { memory: "second profile" }, "review");

			const whalePath = memoryDocumentPath(agentDir, cwd, "global", "whale");
			const reviewPath = memoryDocumentPath(agentDir, cwd, "global", "review");
			await waitFor(
				() => Bun.file(whalePath).size > 0 && Bun.file(reviewPath).size > 0,
				"both named global changes should be edited",
			);
			expect(await readDocument(whalePath)).toBe("whale:first profile");
			expect(await readDocument(reviewPath)).toBe("review:second profile");
			expect(whaleEditorNames).toEqual(["whale"]);
			expect(reviewEditorNames).toEqual(["review"]);
			expect(await readDocument(memoryDocumentPath(agentDir, cwd, "global"))).toBeUndefined();
			clearMemoryQueue(agentDir, cwd, "global", "whale");
			expect(await readDocument(whalePath)).toBe("");
			expect(await readDocument(reviewPath)).toBe("review:second profile");
		} finally {
			stopWhale?.();
			stopReview?.();
			dir.removeSync();
		}
	});

	it("keeps changes enqueued while an edit is in flight", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			const firstStarted = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			let calls = 0;
			stop = startMemoryQueue(agentDir, cwd, async (_scope, current, changes) => {
				calls++;
				if (calls === 1) {
					firstStarted.resolve();
					await releaseFirst.promise;
				}
				return `${current}[${changes.map(change => change.memory).join(",")}]`;
			});

			enqueueMemoryChange(agentDir, cwd, "project", { memory: "first" });
			await firstStarted.promise;
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "arrived during edit" });
			releaseFirst.resolve();
			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			await waitFor(
				async () => (await readDocument(documentPath))?.includes("arrived during edit") ?? false,
				"the in-flight arrival should be applied after the first edit",
			);
			expect(calls).toBe(2);
			expect(await readDocument(documentPath)).toContain("first");
			expect(await readDocument(documentPath)).toContain("arrived during edit");
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("recovers an expired persisted claim after restart", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "recover me" });
			const db = new Database(getAgentDbPath(agentDir));
			try {
				db.prepare(
					"UPDATE memory_queue_documents SET owner_token = 'expired-process', lease_until = ?, attempts = 1 WHERE scope = 'project'",
				).run(Date.now() - 1);
			} finally {
				db.close();
			}

			const recovered = Promise.withResolvers<void>();
			stop = startMemoryQueue(agentDir, cwd, async () => {
				recovered.resolve();
				return "fresh result";
			});
			await recovered.promise;
			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			await waitFor(
				async () => (await readDocument(documentPath)) === "fresh result",
				"recovered work should commit",
			);
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("releases active claims when the runner stops", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stopStale: (() => void) | undefined;
		let stopFresh: (() => void) | undefined;
		try {
			const staleStarted = Promise.withResolvers<void>();
			const releaseStale = Promise.withResolvers<void>();
			stopStale = startMemoryQueue(agentDir, cwd, async () => {
				staleStarted.resolve();
				await releaseStale.promise;
				return "stale after stop";
			});
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "restart me" });
			await staleStarted.promise;
			stopStale();

			const freshStarted = Promise.withResolvers<void>();
			stopFresh = startMemoryQueue(agentDir, cwd, async () => {
				freshStarted.resolve();
				return "fresh after stop";
			});
			await freshStarted.promise;
			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			await waitFor(
				async () => (await readDocument(documentPath)) === "fresh after stop",
				"stopped work should be reclaimed",
			);

			releaseStale.resolve();
			await Promise.resolve();
			expect(await readDocument(documentPath)).toBe("fresh after stop");
		} finally {
			stopFresh?.();
			stopStale?.();
			dir.removeSync();
		}
	});

	it("retains failed changes after bounded retries and retries them on a new arrival", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			const thirdFailure = Promise.withResolvers<void>();
			let calls = 0;
			stop = startMemoryQueue(agentDir, cwd, async (_scope, _current, changes) => {
				calls++;
				if (calls <= 3) {
					if (calls === 3) thirdFailure.resolve();
					throw new Error("temporary editor failure");
				}
				return changes.map(change => change.memory).join("|");
			});
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "retained" });
			await thirdFailure.promise;
			await waitFor(() => calls === 3, "the failed batch should stop after three attempts");
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "new arrival" });
			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			await waitFor(
				async () => (await readDocument(documentPath)) === "retained|new arrival",
				"a new arrival should re-enable and include retained changes",
			);
			expect(calls).toBe(4);
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("bounds retries when the failed batch is followed by an already-queued backlog", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			for (let index = 0; index < 65; index++) {
				enqueueMemoryChange(agentDir, cwd, "project", { memory: `old-${index}` });
			}

			const thirdFailure = Promise.withResolvers<void>();
			let calls = 0;
			stop = startMemoryQueue(agentDir, cwd, async (_scope, current, changes) => {
				calls++;
				if (calls <= 3) {
					if (calls === 3) thirdFailure.resolve();
					throw new Error("temporary editor failure");
				}
				return `${current}${current ? "|" : ""}${changes.map(change => change.memory).join("|")}`;
			});
			await thirdFailure.promise;

			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			const queueState = () => {
				const db = new Database(getAgentDbPath(agentDir));
				try {
					return db
						.prepare("SELECT attempts, blocked FROM memory_queue_documents WHERE document_path = ?")
						.get(documentPath) as { attempts: number; blocked: number } | null;
				} finally {
					db.close();
				}
			};
			await waitFor(() => queueState()?.blocked === 1, "the batch should stop after three failed attempts");
			expect(calls).toBe(3);

			enqueueMemoryChange(agentDir, cwd, "project", { memory: "new-arrival" });
			await waitFor(
				async () =>
					queueState() === null && (await readDocument(documentPath))?.includes("old-64|new-arrival") === true,
				"a genuinely new change should re-enable the retained backlog",
			);
			expect(calls).toBe(5);
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("retries a failed batch when a genuinely newer change arrives during the edit", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			for (let index = 0; index < 65; index++) {
				enqueueMemoryChange(agentDir, cwd, "project", { memory: `old-${index}` });
			}

			const firstStarted = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			let calls = 0;
			stop = startMemoryQueue(agentDir, cwd, async (_scope, current, changes) => {
				calls++;
				if (calls === 1) {
					firstStarted.resolve();
					await releaseFirst.promise;
					throw new Error("temporary editor failure");
				}
				return `${current}${current ? "|" : ""}${changes.map(change => change.memory).join("|")}`;
			});
			await firstStarted.promise;
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "arrived-during-edit" });
			releaseFirst.resolve();

			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			await waitFor(
				async () =>
					calls === 3 && (await readDocument(documentPath))?.includes("old-64|arrived-during-edit") === true,
				"the newer arrival should reset the failed batch and drain the backlog",
			);
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("fences in-flight output when a document is cleared", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			const globalPath = memoryDocumentPath(agentDir, cwd, "global");
			await Bun.write(globalPath, "global memory remains");
			const staleStarted = Promise.withResolvers<void>();
			const releaseStale = Promise.withResolvers<void>();
			const freshStarted = Promise.withResolvers<void>();
			const releaseFresh = Promise.withResolvers<void>();
			let calls = 0;
			stop = startMemoryQueue(agentDir, cwd, async () => {
				calls++;
				if (calls === 1) {
					staleStarted.resolve();
					await releaseStale.promise;
					return "must not restore cleared data";
				}
				freshStarted.resolve();
				await releaseFresh.promise;
				return "fresh after clear";
			});
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "old fact" });
			await staleStarted.promise;
			clearMemoryQueue(agentDir, cwd, "project");
			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			expect(await readDocument(documentPath)).toBe("");
			expect(await readDocument(globalPath)).toBe("global memory remains");
			releaseStale.resolve();
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "new fact" });
			await freshStarted.promise;
			expect(await readDocument(documentPath)).toBe("");
			releaseFresh.resolve();
			await waitFor(
				async () => (await readDocument(documentPath)) === "fresh after clear",
				"new changes should process without restoring pre-clear output",
			);
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("queues background compaction for an oversized existing document", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			await Bun.write(documentPath, "x".repeat(24_000));
			const compacted = Promise.withResolvers<MemoryChange[]>();
			stop = startMemoryQueue(agentDir, cwd, async (_scope, current, changes) => {
				compacted.resolve([...changes]);
				expect(current.length).toBe(24_000);
				return "compacted document";
			});

			const changes = await compacted.promise;
			expect(changes).toEqual([
				{
					memory: "",
					context:
						"Compact the existing document: deduplicate and condense it while preserving all distinct critical facts. Do not add new facts.",
				},
			]);
			await waitFor(
				async () => (await readDocument(documentPath)) === "compacted document",
				"compaction should commit",
			);
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("compacts an oversized legacy project fallback during startup", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			const legacyPath = `${getMemoryRoot(agentDir, cwd)}/learned.md`;
			await Bun.write(legacyPath, "legacy memory ".repeat(4_000));
			const seenCurrent = Promise.withResolvers<number>();
			stop = startMemoryQueue(agentDir, cwd, async (_scope, current, changes) => {
				if (changes.some(change => change.context?.startsWith("Compact the existing document:"))) {
					seenCurrent.resolve(current.length);
				}
				return "compacted legacy memory";
			});

			expect(await seenCurrent.promise).toBeGreaterThan(24_000);
			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			await waitFor(
				async () => (await readDocument(documentPath)) === "compacted legacy memory",
				"legacy fallback should be written to the canonical document",
			);
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("passes a 128k legacy document and its new change to the editor intact", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			const legacyPath = `${getMemoryRoot(agentDir, cwd)}/learned.md`;
			await Bun.write(legacyPath, "x".repeat(128_112));
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "keep this new fact" });
			const editorInput = Promise.withResolvers<{ currentLength: number; changes: MemoryChange[] }>();
			stop = startMemoryQueue(agentDir, cwd, async (_scope, current, changes) => {
				editorInput.resolve({ currentLength: current.length, changes: [...changes] });
				return "compacted legacy + new fact";
			});

			const input = await editorInput.promise;
			expect(input.currentLength).toBe(128_112);
			expect(input.changes).toEqual([{ memory: "keep this new fact" }]);
			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			await waitFor(
				async () => (await readDocument(documentPath)) === "compacted legacy + new fact",
				"the editor result should atomically consume the queued change",
			);
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("bounds change batches and drains a durable backlog", async () => {
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			const batchChars: number[] = [];
			const processed: string[] = [];
			for (let index = 0; index < 12; index++) {
				enqueueMemoryChange(agentDir, cwd, "project", {
					memory: `${index}: ${"x".repeat(1_990)}`,
				});
			}
			stop = startMemoryQueue(agentDir, cwd, async (_scope, current, changes) => {
				batchChars.push(JSON.stringify(changes).length);
				processed.push(...changes.map(change => change.memory.split(":")[0]!));
				return `${current}x`;
			});

			const documentPath = memoryDocumentPath(agentDir, cwd, "project");
			await waitFor(
				async () => processed.length === 12 && (await readDocument(documentPath)) === "xx",
				"all queued batches should eventually be applied",
			);
			expect(batchChars.length).toBeGreaterThan(1);
			expect(batchChars.every(size => size <= 16_000)).toBe(true);
			expect(processed).toEqual(Array.from({ length: 12 }, (_, index) => `${index}`));
		} finally {
			stop?.();
			dir.removeSync();
		}
	});

	it("wakes for a live lease released without an in-process signal", async () => {
		vi.useFakeTimers();
		const { dir, agentDir, cwd } = tempProject();
		let stop: (() => void) | undefined;
		try {
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "leased work" });
			const db = new Database(getAgentDbPath(agentDir));
			try {
				db.prepare(
					"UPDATE memory_queue_documents SET owner_token = 'foreign-process', lease_until = ?, attempts = 1 WHERE scope = 'project'",
				).run(Date.now() + 120_000);
			} finally {
				db.close();
			}

			const waitingStarted = Promise.withResolvers<void>();
			stop = startMemoryQueue(agentDir, cwd, async () => {
				waitingStarted.resolve();
				return "recovered result";
			});
			await vi.advanceTimersByTime(0);

			// An independent SQLite connection releases the persisted lease without waking this process.
			const releaseDb = new Database(getAgentDbPath(agentDir));
			try {
				releaseDb
					.prepare(
						"UPDATE memory_queue_documents SET owner_token = NULL, lease_until = NULL WHERE scope = 'project'",
					)
					.run();
			} finally {
				releaseDb.close();
			}
			await vi.advanceTimersByTime(10_000);
			await waitingStarted.promise;
		} finally {
			stop?.();
			vi.useRealTimers();
			dir.removeSync();
		}
	});
});
