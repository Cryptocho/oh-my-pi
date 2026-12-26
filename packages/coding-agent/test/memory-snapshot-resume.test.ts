import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildMemoryToolDeveloperInstructions, memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getMemoriesDir, TempDir } from "@oh-my-pi/pi-utils";
import { ZERO_USAGE } from "./helpers/agent-session-9";

describe("resumed session memory document snapshot", () => {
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
