import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, SESSION_STAGING_RE } from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
		expect(messageJson(reopened, oldId)).toBe(original);
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);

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

it("persists an in-place edit of a compacted-away tool result", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const { manager, oldId } = compactedSession(dir);

	detailsOf(manager, oldId).note = "edited";
	await manager.rewriteEntries();

	const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
	managers.push(reopened);
	expect(detailsOf(reopened, oldId)).toMatchObject({ note: "edited" });
});
