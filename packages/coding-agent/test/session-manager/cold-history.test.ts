import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { ColdStore, readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	FileSessionStorage,
	joinSessionLines,
	SESSION_STAGING_RE,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import { makeAssistantMessage } from "./helpers";

const managers: SessionManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close();
});

function toolResult(id: string, output: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: output }],
		details: { trace: { history: Array.from({ length: 400 }, (_, seq) => ({ seq, kind: "RunStart" })) } },
		isError: false,
		timestamp: 2,
	};
}

/** A file-backed session whose first tool result falls behind a compaction's kept point; returns that result's entry id. */
function compactedSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const old = toolResult("old", "x".repeat(20_000));
	const oldId = manager.appendMessage(old);
	const contentRef = new WeakRef(old.content);
	const detailsRef = new WeakRef(detailsOf(manager, oldId));
	convertToLlm([old]);
	const keptId = manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary", undefined, keptId, 1000);
	return { manager, oldId, contentRef, detailsRef };
}

function detailsOf(manager: SessionManager, id: string): Record<string, unknown> {
	const entry = manager.getEntry(id);
	const details = entry?.type === "message" && entry.message.role === "toolResult" ? entry.message.details : undefined;
	if (!isRecord(details)) throw new Error(`${id} has no tool result details`);
	return details;
}

function messageJson(manager: SessionManager, id: string): string {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error(`${id} is not a message`);
	return JSON.stringify(entry.message);
}

it(
	"releases a compacted-away tool result from memory while it reads and persists unchanged",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const original = JSON.stringify(toolResult("old", "x".repeat(20_000)));
		const { manager, oldId, contentRef, detailsRef } = compactedSession(dir);

		expect(await collected(contentRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(detailsRef, COLLECT_DEADLINE_MS)).toBe(true);
		await manager.rewriteEntries();
		expect(messageJson(manager, oldId)).toBe(original);

		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		const reloaded = reopened.getEntry(oldId);
		if (reloaded?.type !== "message") throw new Error("Missing reloaded tool result");
		expect(Object.getOwnPropertyDescriptor(reloaded.message, "content")?.get).toBeTypeOf("function");
		expect(messageJson(reopened, oldId)).toBe(original);
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);

it("tracks blob refs on stowed fields without reheating their payload", () => {
	using dir = TempDir.createSync("omp-cold-blob-marker-");
	const cold = ColdStore.open(dir.path());
	if (!cold) throw new Error("Could not create test cold store");
	const textMessage = { content: [{ type: "text", text: "cold text ".repeat(1_000) }] };
	const imageMessage = JSON.parse('{"content":[{"type":"image","data":"blob\\u003asha256:fixture"}]}') as {
		content: unknown[];
	};

	expect(cold.stow(textMessage, "content")).toBe(true);
	expect(cold.stow(imageMessage, "content")).toBe(true);
	expect(cold.hasBlobReference(textMessage, "content")).toBe(false);
	expect(cold.hasBlobReference(imageMessage, "content")).toBe(true);
	readColdTransiently(() => JSON.stringify(textMessage.content));
	expect(Object.getOwnPropertyDescriptor(textMessage, "content")?.get).toBeTypeOf("function");
	expect(cold.hasBlobReference(textMessage, "content")).toBe(false);
});

it("reuses a loaded string slot without serializing changed field values", () => {
	using dir = TempDir.createSync("omp-cold-string-reuse-");
	const cold = ColdStore.open(dir.path());
	if (!cold) throw new Error("Could not create test cold store");
	const original = `${"a".repeat(16_383)}😀"\\\n${"b".repeat(2_000)}`;
	const message = { content: original };
	expect(cold.stow(message, "content")).toBe(true);
	expect(message.content).toBe(original);
	expect(cold.stow(message, "content")).toBe(true);
	expect(Object.getOwnPropertyDescriptor(message, "content")?.get).toBeTypeOf("function");

	const changed = `${original} changed`;
	message.content = changed;
	expect(cold.stow(message, "content")).toBe(true);
	expect(readColdTransiently(() => message.content)).toBe(changed);

	const malformed = { content: `${"x".repeat(4_096)}\udc00!` };
	expect(cold.stow(malformed, "content")).toBe(true);
	expect(malformed.content).toBe(`${"x".repeat(4_096)}\udc00!`);
	malformed.content = `${"x".repeat(4_096)}\ufffd!`;
	expect(cold.stow(malformed, "content")).toBe(true);
	expect(readColdTransiently(() => malformed.content)).toBe(`${"x".repeat(4_096)}\ufffd!`);
});

it("cold-stows a branch that becomes inactive and restores it when selected again", () => {
	using dir = TempDir.createSync("omp-cold-inactive-branch-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const firstText = "ancestor payload ".repeat(2_000);
	const secondText = "branch payload ".repeat(2_000);
	const firstId = manager.appendMessage({ role: "user", content: firstText, timestamp: 1 });
	const secondId = manager.appendMessage({ role: "user", content: secondText, timestamp: 2 });

	manager.branch(firstId);
	const second = manager.getEntry(secondId);
	if (second?.type !== "message" || second.message.role !== "user") throw new Error("Missing inactive message");
	expect(Object.getOwnPropertyDescriptor(second.message, "content")?.get).toBeTypeOf("function");

	manager.branch(secondId);
	expect(Object.getOwnPropertyDescriptor(second.message, "content")?.get).toBeTypeOf("function");
	expect(second.message.content).toBe(secondText);
});

it("re-stows a branched tool result array and mutable details without losing edits", () => {
	using dir = TempDir.createSync("omp-cold-tool-branch-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const rootId = manager.appendMessage({ role: "user", content: "run", timestamp: 1 });
	const resultId = manager.appendMessage(toolResult("tool", "result text ".repeat(2_000)));

	manager.branch(rootId);
	const inactive = manager.getEntry(resultId);
	if (inactive?.type !== "message" || inactive.message.role !== "toolResult") {
		throw new Error("Missing inactive tool result");
	}
	expect(Object.getOwnPropertyDescriptor(inactive.message, "content")?.get).toBeTypeOf("function");
	expect(Object.getOwnPropertyDescriptor(inactive.message, "details")?.get).toBeTypeOf("function");

	manager.branch(resultId);
	expect(inactive.message.content).toEqual([{ type: "text", text: "result text ".repeat(2_000) }]);
	detailsOf(manager, resultId).note = "rewound edit";

	manager.branch(rootId);
	expect(Object.getOwnPropertyDescriptor(inactive.message, "content")?.get).toBeTypeOf("function");
	expect(Object.getOwnPropertyDescriptor(inactive.message, "details")?.get).toBeTypeOf("function");
	manager.branch(resultId);
	expect(inactive.message.content).toEqual([{ type: "text", text: "result text ".repeat(2_000) }]);
	expect(detailsOf(manager, resultId)).toMatchObject({ note: "rewound edit" });
});

it("does not cold-stow an off-branch entry that aliases the active message", () => {
	using dir = TempDir.createSync("omp-cold-branch-alias-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const rootId = manager.appendMessage({ role: "user", content: "run", timestamp: 1 });
	const shared = toolResult("shared", "result ".repeat(1_000));
	shared.details = { createdAt: new Date(0), pad: "x".repeat(4_096) };
	const activeId = manager.appendMessage(shared);
	manager.appendMessageToBranch(shared, rootId);

	manager.branch(activeId);
	expect(Object.getOwnPropertyDescriptor(shared, "content")?.get).toBeUndefined();
	expect(Object.getOwnPropertyDescriptor(shared, "details")?.get).toBeUndefined();
	expect((shared.details as Record<string, unknown>).createdAt).toBeInstanceOf(Date);
});

it("leaves non-extensible normal and off-branch messages usable when cold tagging is impossible", () => {
	using dir = TempDir.createSync("omp-cold-nonextensible-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const rootId = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
	const message = Object.preventExtensions({
		role: "user" as const,
		content: "immutable append ".repeat(300),
		timestamp: 2,
	});
	const messageId = manager.appendMessage(message);
	const sideMessage = Object.preventExtensions({
		role: "user" as const,
		content: "immutable side branch ".repeat(300),
		timestamp: 3,
	});
	const sideMessageId = manager.appendMessageToBranch(sideMessage, rootId);

	expect(() => manager.branch(rootId)).not.toThrow();
	expect(Object.getOwnPropertyDescriptor(message, "content")?.get).toBeUndefined();
	expect(Object.getOwnPropertyDescriptor(sideMessage, "content")?.get).toBeUndefined();
	expect(() => manager.branch(messageId)).not.toThrow();
	expect(() => manager.branch(sideMessageId)).not.toThrow();
	expect(message.content).toBe("immutable append ".repeat(300));
	expect(sideMessage.content).toBe("immutable side branch ".repeat(300));
});

it("cold-stows a streamed compacted record while the large journal is loading", async () => {
	using dir = TempDir.createSync("omp-cold-stream-resume-");
	const file = path.join(dir.path(), "session.jsonl");
	const timestamp = new Date(0).toISOString();
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "session",
		timestamp,
		cwd: dir.path(),
	};
	const old = {
		type: "message",
		id: "old",
		parentId: null,
		timestamp,
		message: { role: "user", content: "old payload ".repeat(800_000), timestamp: 0 },
	};
	const kept = {
		type: "message",
		id: "kept",
		parentId: "old",
		timestamp,
		message: { role: "user", content: "kept", timestamp: 1 },
	};
	const compaction = {
		type: "compaction",
		id: "compact",
		parentId: "kept",
		timestamp,
		summary: "summary",
		firstKeptEntryId: "kept",
		tokensBefore: 10,
	};
	new FileSessionStorage().writeTextSync(
		file,
		`${JSON.stringify(header)}\n${JSON.stringify(old)}\n${JSON.stringify(kept)}\n${JSON.stringify(compaction)}\n`,
	);

	const reopened = await SessionManager.open(file, dir.path(), undefined, { throwIfMissing: true });
	managers.push(reopened);
	const entry = reopened.getEntry("old");
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing old message");
	expect(Object.getOwnPropertyDescriptor(entry.message, "content")?.get).toBeTypeOf("function");
});

it("closes an unadopted spill if releasing the previous session lease fails", async () => {
	using dir = TempDir.createSync("omp-cold-lease-release-");
	const storage = new FileSessionStorage();
	let releaseCalls = 0;
	vi.spyOn(storage, "claimSession").mockImplementation(() => () => {
		if (++releaseCalls === 1) throw new Error("lease release failed");
	});
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "claim this session", timestamp: 1 });
	await manager.flush();

	const file = path.join(dir.path(), "large-session.jsonl");
	const timestamp = new Date(0).toISOString();
	const entries = [
		{
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "large-session",
			timestamp,
			cwd: dir.path(),
		},
		{
			type: "message",
			id: "old",
			parentId: null,
			timestamp,
			message: { role: "user", content: "old payload ".repeat(700_000), timestamp: 0 },
		},
		{
			type: "message",
			id: "kept",
			parentId: "old",
			timestamp,
			message: { role: "user", content: "kept", timestamp: 1 },
		},
		{
			type: "compaction",
			id: "compact",
			parentId: "kept",
			timestamp,
			summary: "summary",
			firstKeptEntryId: "kept",
			tokensBefore: 10,
		},
	];
	storage.writeTextSync(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const openSpill = vi.spyOn(ColdStore, "open");

	await expect(manager.setSessionFile(file)).rejects.toThrow("lease release failed");

	const spill = openSpill.mock.results.find(result => result.type === "return")?.value;
	expect(spill).toBeDefined();
	expect(spill?.stow({ content: "still open" }, "content")).toBe(false);
});

it("closes a spill created while loading an invalid large journal", async () => {
	using dir = TempDir.createSync("omp-cold-invalid-stream-");
	const file = path.join(dir.path(), "invalid.jsonl");
	new FileSessionStorage().writeTextSync(
		file,
		JSON.stringify({
			type: "message",
			id: "not-a-header",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: { role: "user", content: "bad journal payload ".repeat(500_000), timestamp: 0 },
		}) + "\n",
	);
	const close = vi.spyOn(ColdStore.prototype, "close");
	try {
		await expect(SessionManager.open(file, dir.path())).rejects.toThrow("header is missing or malformed");
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		close.mockRestore();
	}
});

it("keeps task details hot because the usage index rebuilds from them", async () => {
	using dir = TempDir.createSync("omp-cold-task-details-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const task = toolResult("task", "done");
	task.toolName = "task";
	task.details = {
		usage: {
			input: 2,
			output: 3,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 5,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		trace: "task details ".repeat(1_000),
	};
	const taskId = manager.appendMessage(task);
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "kept", timestamp: 3 });
	manager.appendCompaction("summary", undefined, keptId, 1000);
	await manager.flush();

	const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
	managers.push(reopened);
	const entry = reopened.getEntry(taskId);
	if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("Missing task result");
	expect(Object.getOwnPropertyDescriptor(entry.message, "details")?.get).toBeUndefined();
	expect((entry.message.details as { usage: { input: number } }).usage.input).toBe(2);
});

it("normalizes incomplete assistant usage before building the resume index", async () => {
	using dir = TempDir.createSync("omp-cold-missing-usage-");
	const file = path.join(dir.path(), "session.jsonl");
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "session",
		timestamp: new Date(0).toISOString(),
		cwd: dir.path(),
	};
	const assistant = { ...makeAssistantMessage(), usage: { input: 1, output: 2 } };
	const message = {
		type: "message",
		id: "assistant",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: assistant,
	};
	new FileSessionStorage().writeTextSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);

	const reopened = await SessionManager.open(file, dir.path(), undefined, { throwIfMissing: true });
	managers.push(reopened);
	const entry = reopened.getEntry("assistant");
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("Missing assistant");
	expect(entry.message.usage.totalTokens).toBe(3);
	expect(entry.message.usage.cost.total).toBe(0);
});

it("services an append between cold reads without publishing the replacement early", async () => {
	using dir = TempDir.createSync("omp-cold-rewrite-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const older = "first history ".repeat(512);
	const later = "later history ".repeat(512);
	const olderId = manager.appendMessage({ role: "user", content: older, timestamp: 1 });
	const laterId = manager.appendMessage({ role: "user", content: later, timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "original kept prompt", timestamp: 3 });
	manager.appendCompaction("summary", undefined, keptId, 1000);
	await manager.flush();

	const file = manager.getSessionFile()!;
	const original = await Bun.file(file).text();
	const first = manager.getEntry(olderId);
	const second = manager.getEntry(laterId);
	const kept = manager.getEntry(keptId);
	if (
		first?.type !== "message" ||
		second?.type !== "message" ||
		kept?.type !== "message" ||
		kept.message.role !== "user"
	) {
		throw new Error("Missing journal messages");
	}
	const readFirst = Object.getOwnPropertyDescriptor(first.message, "content")?.get;
	const readSecond = Object.getOwnPropertyDescriptor(second.message, "content")?.get;
	if (!readFirst || !readSecond) throw new Error("Expected both old messages to be stowed");
	kept.message.content = "edited kept prompt";

	let skew = 0;
	let input: Promise<{ snapshot: string; id: string }> | undefined;
	let inputServiced = false;
	let servicedBeforeSecondRead: boolean | undefined;
	const realNow = performance.now.bind(performance);
	const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + skew);
	try {
		Object.defineProperty(first.message, "content", {
			get() {
				if (!input) {
					// Force one slice boundary regardless of disk speed, then run input on the next turn.
					skew += 1000;
					input = setImmediate().then(() => {
						const id = manager.appendMessage({ role: "user", content: "during rewrite", timestamp: 4 });
						inputServiced = true;
						return { snapshot: fs.readFileSync(file, "utf8"), id };
					});
				}
				return readFirst.call(this);
			},
		});
		Object.defineProperty(second.message, "content", {
			get() {
				servicedBeforeSecondRead ??= inputServiced;
				return readSecond.call(this);
			},
		});
		await manager.rewriteEntries();
	} finally {
		clock.mockRestore();
	}
	if (!input) throw new Error("The rewrite did not read the cold field");
	const { snapshot, id } = await input;
	expect(servicedBeforeSecondRead).toBe(true);
	expect(snapshot.startsWith(original)).toBe(true);
	expect(snapshot).toContain("during rewrite");

	const reopened = await SessionManager.open(file, dir.path());
	managers.push(reopened);
	expect(reopened.getEntries().map(entry => entry.id)).toEqual(manager.getEntries().map(entry => entry.id));
	expect(messageJson(reopened, olderId)).toContain(older);
	expect(messageJson(reopened, laterId)).toContain(later);
	expect(messageJson(reopened, keptId)).toContain("edited kept prompt");
	expect(messageJson(reopened, id)).toContain("during rewrite");
});

it("keeps appends on the open journal during staging and retries the stale body without a sync rewrite", async () => {
	using dir = TempDir.createSync("omp-staged-rewrite-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "staging history ".repeat(2_000), timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	await manager.flush();

	const file = manager.getSessionFile()!;
	const synchronousRewrites = vi.spyOn(storage, "writeLinesSync");
	const stageStarted = Promise.withResolvers<void>();
	const releaseStage = Promise.withResolvers<void>();
	let deferredFirstWrite = false;
	const originalFile = Bun.file.bind(Bun);
	const fileFactory = vi.spyOn(Bun, "file").mockImplementation(filePath => {
		const fileHandle = originalFile(String(filePath));
		if (typeof filePath !== "string" || !SESSION_STAGING_RE.test(path.basename(filePath)) || deferredFirstWrite) {
			return fileHandle;
		}
		return new Proxy(fileHandle, {
			get(target, property) {
				if (property !== "writer") {
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				}
				const writer = target.writer.bind(target);
				return (options?: { highWaterMark?: number }) => {
					const sink = writer(options);
					const write = sink.write.bind(sink);
					return new Proxy(sink, {
						get(sinkTarget, sinkProperty) {
							if (sinkProperty === "write") {
								return (chunk: Parameters<typeof write>[0]) => {
									if (!deferredFirstWrite) {
										deferredFirstWrite = true;
										stageStarted.resolve();
										return releaseStage.promise.then(() => write(chunk));
									}
									return write(chunk);
								};
							}
							const value = Reflect.get(sinkTarget, sinkProperty, sinkTarget);
							return typeof value === "function" ? value.bind(sinkTarget) : value;
						},
					});
				};
			},
		});
	});
	try {
		const rewrite = manager.rewriteEntries();
		await stageStarted.promise;
		const appendedId = manager.appendMessage({ role: "user", content: "during staging", timestamp: 2 });
		expect(synchronousRewrites).not.toHaveBeenCalled();
		releaseStage.resolve();
		await rewrite;
		fileFactory.mockRestore();

		const reopened = await SessionManager.open(file, dir.path());
		managers.push(reopened);
		expect(reopened.getEntries().map(entry => entry.id)).toEqual(manager.getEntries().map(entry => entry.id));
		expect(messageJson(reopened, appendedId)).toContain("during staging");
	} finally {
		releaseStage.resolve();
		fileFactory.mockRestore();
	}
});

it("freezes rewrite lines for a wrapped backend before an async publish", async () => {
	using dir = TempDir.createSync("omp-cold-stream-rewrite-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "history ".repeat(2_000), timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	await manager.flush();

	const originalWrite = storage.writeLinesAtomic.bind(storage);
	let observedLines: Iterable<string | Uint8Array> | undefined;
	const write = vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
		observedLines = lines;
		return originalWrite(file, lines, options);
	});
	await manager.rewriteEntries();

	if (!observedLines) throw new Error("Rewrite did not use the line writer");
	expect(Array.isArray(observedLines)).toBe(true);
	const replayed = [...observedLines];
	expect(replayed.length).toBe(manager.getEntries().length + 2);
	expect(replayed.every(line => typeof line === "string" || line instanceof Uint8Array)).toBe(true);
	expect(await Bun.file(manager.getSessionFile()!).text()).toContain("history ".repeat(2_000));
	write.mockRestore();
});

it("checks a committed-but-thrown rewrite against the bytes that were actually emitted", async () => {
	using dir = TempDir.createSync("omp-cold-commit-throw-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	managers.push(manager);
	const entryId = manager.appendMessage({ role: "user", content: "baseline", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	await manager.flush();
	const entry = manager.getEntry(entryId);
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user entry");
	entry.message.content = "first committed snapshot ".repeat(300);

	const originalAtomicWrite = storage.writeTextAtomic.bind(storage);
	const committed = Promise.withResolvers<void>();
	const releaseError = Promise.withResolvers<void>();
	let throwAfterCommit = true;
	let committedBytes = 0;
	let nextExpectedSize: number | null | undefined;
	storage.writeLinesAtomic = async (file, lines, options) => {
		const content = joinSessionLines(lines);
		if (throwAfterCommit) {
			throwAfterCommit = false;
			committedBytes = Buffer.byteLength(content);
			await originalAtomicWrite(file, content, options);
			committed.resolve();
			await releaseError.promise;
			throw new Error("commit succeeded but acknowledgement failed");
		}
		nextExpectedSize = options?.expectedSize;
		return originalAtomicWrite(file, content, options);
	};

	const firstRewrite = manager.rewriteEntries().catch(error => error);
	await committed.promise;
	entry.message.content = "newer in-place journal value ".repeat(400);
	releaseError.resolve();
	expect(await firstRewrite).toMatchObject({ message: "commit succeeded but acknowledgement failed" });

	await manager.recoverPersistenceFromCurrentState();
	expect(nextExpectedSize).toBe(committedBytes);
	expect(await Bun.file(manager.getSessionFile()!).text()).toContain("newer in-place journal value");
});

it("restarts an authoritative stream when rewriteEntries mutates its snapshot mid-write", async () => {
	using dir = TempDir.createSync("omp-cold-authoritative-stamp-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "first snapshot ".repeat(100_000), timestamp: 1 });
	const secondId = manager.appendMessage({ role: "user", content: "second snapshot ".repeat(100_000), timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	await manager.flush();
	const second = manager.getEntry(secondId);
	if (second?.type !== "message" || second.message.role !== "user") throw new Error("Missing second message");
	const secondMessage = second.message;
	const original = secondMessage.content;
	const rewriteFinished = Promise.withResolvers<void>();
	void rewriteFinished.promise.catch(() => {});
	let rewriteQueued = false;
	Object.defineProperty(secondMessage, "content", {
		get() {
			if (!rewriteQueued) {
				rewriteQueued = true;
				secondMessage.content = original;
				const first = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
				if (first?.type === "message" && first.message.role === "user") {
					first.message.content = "edited authoritative snapshot";
				}
				void manager.rewriteEntries().then(rewriteFinished.resolve, rewriteFinished.reject);
			}
			return original;
		},
		set(value: unknown) {
			Object.defineProperty(secondMessage, "content", {
				value,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		},
		enumerable: true,
		configurable: true,
	});

	await manager.recoverPersistenceFromCurrentState();
	await rewriteFinished.promise.catch(() => undefined);
	expect(rewriteQueued).toBe(true);
	const persisted = await Bun.file(manager.getSessionFile()!).text();
	expect(persisted).toContain("edited authoritative snapshot");
	expect(persisted).not.toContain("first snapshot ".repeat(20));
});

it("persists an in-place edit of a compacted-away tool result", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const { manager, oldId } = compactedSession(dir);

	detailsOf(manager, oldId).note = "edited";
	await manager.rewriteEntries();

	const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
	managers.push(reopened);
	expect(detailsOf(reopened, oldId)).toMatchObject({ note: "edited" });
});
