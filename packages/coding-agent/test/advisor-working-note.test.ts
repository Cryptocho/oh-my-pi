import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AdvisorWorkingNoteTool } from "@oh-my-pi/pi-coding-agent/tools/advisor-working-note";
import {
	ADVISOR_WORKING_NOTE_ENTRY_TYPE,
	formatAdvisorWorkingNote,
	getAdvisorWorkingNote,
} from "@oh-my-pi/pi-coding-agent/session/advisor-working-note";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

describe("advisor working notes", () => {
	let manager: SessionManager;
	let storage: MemorySessionStorage;

	beforeEach(() => {
		storage = new MemorySessionStorage();
		manager = SessionManager.create("/project", "/sessions", storage);
	});

	afterEach(async () => {
		await manager.close();
	});

	it("persists replacement notes on the active branch and isolates each advisor slug", async () => {
		const reviewNote = new AdvisorWorkingNoteTool(manager, "review");
		const secondAdvisorNote = new AdvisorWorkingNoteTool(manager, "security");
		const defaultAdvisorNote = new AdvisorWorkingNoteTool(manager, "");

		await reviewNote.execute("write-1", { text: "Check the follow-up tool result." });
		await reviewNote.execute("write-2", { text: "Verify the corrected branch before delivery." });
		await secondAdvisorNote.execute("write-3", { text: "A separate review state." });
		await defaultAdvisorNote.execute("write-4", { text: "Default advisor state." });

		const activeBranch = manager.getBranch();
		expect(getAdvisorWorkingNote(activeBranch, "review")?.text).toBe("Verify the corrected branch before delivery.");
		expect(getAdvisorWorkingNote(activeBranch, "security")?.text).toBe("A separate review state.");
		expect(getAdvisorWorkingNote(activeBranch, "")?.text).toBe("Default advisor state.");
		expect(formatAdvisorWorkingNote(activeBranch, "review")).toContain("<advisor-working-note>");
		expect(formatAdvisorWorkingNote(activeBranch, "review")).toContain("not source evidence");

		await reviewNote.execute("clear", { text: "" });
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")?.text).toBe("");
		expect(formatAdvisorWorkingNote(manager.getBranch(), "review")).toBe("");

		const sessionFile = manager.getSessionFile();
		expect(sessionFile).toBeDefined();
		const journal = await storage.readText(sessionFile!);
		const storedEntries = journal
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { customType?: string; data?: { advisorSlug?: string } });
		expect(
			storedEntries.filter(
				entry => entry.customType === ADVISOR_WORKING_NOTE_ENTRY_TYPE && entry.data?.advisorSlug === "review",
			),
		).toHaveLength(3);
	});

	it("restores the selected branch note and clears it after a reset boundary", async () => {
		const tool = new AdvisorWorkingNoteTool(manager, "review");
		manager.appendCustomEntry("test-seed", { value: 1 });
		const seedEntryId = manager.getBranch().at(-1)!.id;
		await tool.execute("write", { text: "Only on this branch." });
		const noteEntryId = manager.getBranch().at(-1)!.id;

		manager.appendCompaction("A compacted branch summary.", undefined, seedEntryId, 1);
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")?.text).toBe("Only on this branch.");

		manager.branch(seedEntryId);
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")).toBeUndefined();
		manager.branch(noteEntryId);
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")?.text).toBe("Only on this branch.");

		manager.appendResetBoundary();
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")).toBeUndefined();
		expect(formatAdvisorWorkingNote(manager.getBranch(), "review")).toBe("");
	});

	it("lets a retained tool instance follow a session switch without carrying its old note", async () => {
		const tool = new AdvisorWorkingNoteTool(manager, "review");
		await tool.execute("write-old-session", { text: "Old session state." });
		const oldSessionId = manager.getSessionId();

		await manager.newSession();
		expect(manager.getSessionId()).not.toBe(oldSessionId);
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")).toBeUndefined();

		await tool.execute("write-new-session", { text: "New session state." });
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")?.text).toBe("New session state.");
	});

	it("refuses a pending save after branch navigation", async () => {
		manager.appendCustomEntry("test-seed", { value: 1 });
		const tool = new AdvisorWorkingNoteTool(manager, "review");
		const ensureStarted = Promise.withResolvers<void>();
		const releaseEnsure = Promise.withResolvers<void>();
		const ensureOnDisk = manager.ensureOnDisk.bind(manager);
		manager.ensureOnDisk = async () => {
			ensureStarted.resolve();
			await releaseEnsure.promise;
			await ensureOnDisk();
		};

		const pendingSave = tool.execute("write", { text: "Must not cross a branch change." });
		await ensureStarted.promise;
		manager.resetLeaf();
		releaseEnsure.resolve();

		await expect(pendingSave).rejects.toThrow("branch changed");
		expect(getAdvisorWorkingNote(manager.getBranch(), "review")).toBeUndefined();
	});
});
