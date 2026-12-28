import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

describe("SessionManager branch index offsets", () => {
	it("keeps the latest reset offset independent from compaction for transcript consumers", () => {
		const session = SessionManager.inMemory();
		const beforeReset = Array.from({ length: 8 }, (_, index) => session.appendMessage(userMsg(`before ${index}`)));
		session.appendResetBoundary();
		const afterReset = [session.appendMessage(userMsg("after 1")), session.appendMessage(userMsg("after 2"))];

		expect(session.getResetStartIndex()).toBe(9);
		expect(session.getBranchView()[session.getResetStartIndex()]?.id).toBe(afterReset[0]);

		const compaction = session.appendCompaction("summary", undefined, afterReset[0]!, 100);
		const branch = session.getBranchView();
		expect(session.getLatestCompactionIndex()).toBe(branch.findIndex(entry => entry.id === compaction));
		expect(branch).toHaveLength(12);
		expect(session.getResetStartIndex()).toBe(9);
		expect(session.getBranchView()[session.getResetStartIndex()]?.id).toBe(afterReset[0]);
		expect(branch[0]?.id).toBe(beforeReset[0]);
	});

	it("updates cached reset and compaction offsets on appends and branch navigation", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("first"));
		const second = session.appendMessage(userMsg("second"));
		session.appendCustomEntry("annotation", {});
		const kept = session.appendMessage(assistantMsg("kept"));
		session.appendCompaction("summary", undefined, kept, 100);

		expect(session.getLatestCompactionIndex()).toBe(4);
		expect(session.getUsageWindowStartIndex()).toBe(2);
		expect(session.getResetStartIndex()).toBe(0);

		session.appendResetBoundary();
		const afterReset = session.appendMessage(userMsg("after reset"));
		expect(session.getResetStartIndex()).toBe(6);
		expect(session.getUsageWindowStartIndex()).toBe(6);
		expect(session.getLatestCompactionIndex()).toBe(4);
		session.appendCompaction("later summary", undefined, afterReset, 100);
		expect(session.getLatestCompactionIndex()).toBe(7);
		expect(session.getUsageWindowStartIndex()).toBe(6);
		expect(session.getResetStartIndex()).toBe(6);

		// Navigation replaces the active-branch cache and drops boundaries on the abandoned path.
		session.branch(second);
		expect(session.getResetStartIndex()).toBe(0);
		expect(session.getLatestCompactionIndex()).toBe(-1);
		expect(session.getUsageWindowStartIndex()).toBe(0);
		session.branch(afterReset);
		expect(session.getResetStartIndex()).toBe(6);
		expect(session.getLatestCompactionIndex()).toBe(4);
		expect(session.getUsageWindowStartIndex()).toBe(6);
	});

	it("rebuilds the cached offsets from a reloaded journal", async () => {
		using tempDir = TempDir.createSync("omp-branch-window-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		const first = session.appendMessage(userMsg("before reset"));
		const reset = session.appendResetBoundary();
		const afterReset = session.appendMessage(assistantMsg("after reset"));
		const compaction = session.appendCompaction("summary", undefined, afterReset, 100);
		expect(session.getResetStartIndex()).toBe(2);
		await session.ensureOnDisk();
		const sessionFile = session.getSessionFile()!;
		await session.close();

		const reopened = await SessionManager.open(sessionFile, undefined, undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		const branch = reopened.getBranchView();
		expect(branch).toHaveLength(4);
		expect(branch.slice(0, 2).map(entry => entry.id)).toEqual([first, reset]);
		expect(reopened.getResetStartIndex()).toBe(2);
		expect(branch[reopened.getResetStartIndex()]?.id).toBe(afterReset);
		expect(reopened.getLatestCompactionIndex()).toBe(branch.findIndex(entry => entry.id === compaction));
		expect(reopened.getUsageWindowStartIndex()).toBe(2);
		await reopened.close();
	});
});
