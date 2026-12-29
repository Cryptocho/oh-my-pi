import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	memoryDocumentPath,
	normalizeMemoryName,
} from "@oh-my-pi/pi-coding-agent/memories";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getMemoriesDir, TempDir } from "@oh-my-pi/pi-utils";
import { ZERO_USAGE } from "./helpers/agent-session-9";

describe("resumed session memory document snapshot", () => {
	it("isolates named global snapshots while leaving project memory shared", async () => {
		const dir = TempDir.createSync("memory-snapshot-preset-scope-");
		try {
			const agentDir = dir.join("agent");
			const cwd = dir.join("project");
			const settings = Settings.isolated({ "memory.backend": "local" });
			const projectPath = memoryDocumentPath(agentDir, cwd, "project");
			const whalePath = memoryDocumentPath(agentDir, cwd, "global", "whale");
			const reviewPath = memoryDocumentPath(agentDir, cwd, "global", "review");
			const defaultPath = memoryDocumentPath(agentDir, cwd, "global");
			await Bun.write(projectPath, "Shared project fact.");
			await Bun.write(whalePath, "Whale-only global fact.");
			await Bun.write(reviewPath, "Review-only global fact.");
			await Bun.write(defaultPath, "Legacy global fact.");

			const manager = SessionManager.inMemory(cwd);
			let activeMemory: string | undefined = "whale";
			const session = {
				sessionManager: manager,
				get promptPresetMemory() {
					return activeMemory;
				},
			};

			const whale = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, session);
			expect(whale).toContain("Whale-only global fact.");
			expect(whale).not.toContain("Review-only global fact.");
			expect(whale).not.toContain("Legacy global fact.");
			expect(whale).toContain("Shared project fact.");

			activeMemory = "review";
			const review = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, session);
			expect(review).toContain("Review-only global fact.");
			expect(review).not.toContain("Whale-only global fact.");
			expect(review).not.toContain("Legacy global fact.");
			expect(review).toContain("Shared project fact.");

			activeMemory = undefined;
			const legacy = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, session);
			expect(legacy).toContain("Legacy global fact.");
			expect(legacy).not.toContain("Whale-only global fact.");
			expect(legacy).not.toContain("Review-only global fact.");
			expect(legacy).toContain("Shared project fact.");
		} finally {
			dir.removeSync();
		}
	});

	it("uses readable safe identifiers for named documents and rejects path syntax", () => {
		const agentDir = "/tmp/agent";
		const cwd = "/tmp/project";
		expect(memoryDocumentPath(agentDir, cwd, "global", " Whale ")).toBe(
			memoryDocumentPath(agentDir, cwd, "global", "whale"),
		);
		expect(path.basename(memoryDocumentPath(agentDir, cwd, "global", "whale"))).toBe("global-whale.md");
		expect(path.basename(memoryDocumentPath(agentDir, cwd, "global"))).toBe("global.md");
		expect(normalizeMemoryName("Review_2")).toBe("review_2");
		expect(() => memoryDocumentPath(agentDir, cwd, "global", "../whale")).toThrow();
	});

	it("keeps the exact global/project prompt snapshot after another process edits both files", async () => {
		const dir = TempDir.createSync("memory-snapshot-resume-");
		try {
			const agentDir = dir.join("agent");
			const cwd = dir.join("project");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await Bun.write(path.join(getMemoriesDir(agentDir), "global.md"), "Global fact before resume.");
			await Bun.write(memoryDocumentPath(agentDir, cwd, "project"), "Project fact before resume.");

			const first = SessionManager.create(cwd, dir.join("sessions"));
			first.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			first.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test",
				usage: ZERO_USAGE,
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await first.flush();
			const beforeResume = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, {
				sessionManager: first,
			});
			await first.flush();
			const sessionFile = first.getSessionFile();
			if (!sessionFile) throw new Error("session has no file");

			await Bun.write(path.join(getMemoriesDir(agentDir), "global.md"), "New global fact.");
			await Bun.write(memoryDocumentPath(agentDir, cwd, "project"), "New project fact.");

			const resumed = await SessionManager.open(sessionFile, dir.join("sessions"));
			const afterResume = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings, {
				sessionManager: resumed,
			});

			expect(beforeResume).toContain("Global fact before resume.");
			expect(beforeResume).toContain("Project fact before resume.");
			expect(afterResume).toBe(beforeResume);
		} finally {
			dir.removeSync();
		}
	});

	it("does not reuse a persisted project snapshot after the session changes projects", async () => {
		const dir = TempDir.createSync("memory-snapshot-project-move-");
		try {
			const agentDir = dir.join("agent");
			const projectA = dir.join("project-a");
			const projectB = dir.join("project-b");
			const settings = Settings.isolated({ "memory.backend": "local" });
			await Bun.write(memoryDocumentPath(agentDir, projectA, "project"), "Only for project A.");
			await Bun.write(memoryDocumentPath(agentDir, projectB, "project"), "Only for project B.");

			const first = SessionManager.create(projectA, dir.join("sessions"));
			first.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			first.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test",
				usage: ZERO_USAGE,
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await first.flush();
			await buildMemoryToolDeveloperInstructions(agentDir, projectA, settings, { sessionManager: first });
			await first.flush();
			const sessionFile = first.getSessionFile();
			if (!sessionFile) throw new Error("session has no file");

			const moved = await SessionManager.open(sessionFile, dir.join("sessions"));
			moved.setCwdWithoutRelocation(projectB);
			const instructions = await buildMemoryToolDeveloperInstructions(agentDir, projectB, settings, {
				sessionManager: moved,
			});
			expect(instructions).toContain("Only for project B.");
			expect(instructions).not.toContain("Only for project A.");
		} finally {
			dir.removeSync();
		}
	});
});
