import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	clearMemoryData,
	getMemoryRoot,
	memoryDocumentPath,
	readMemoryDocument,
} from "@oh-my-pi/pi-coding-agent/memories";
import { getMemoriesDir, TempDir } from "@oh-my-pi/pi-utils";

describe("project memory clear", () => {
	let tempDir: TempDir;
	let agentDir: string;
	const projectA = "/projects/alpha";
	const projectB = "/projects/beta";

	beforeEach(() => {
		tempDir = TempDir.createSync("test-memory-clear-scope-");
		agentDir = tempDir.join("agent");
	});

	afterEach(() => {
		tempDir.removeSync();
	});

	it("clears only the project document, preserving legacy files, skills, global memory, and other projects", async () => {
		const rootA = getMemoryRoot(agentDir, projectA);
		const rootB = getMemoryRoot(agentDir, projectB);
		const legacyMemoryA = path.join(rootA, "MEMORY.md");
		const legacyLearnedA = path.join(rootA, "learned.md");
		const skillA = path.join(rootA, "skills", "keep-me", "SKILL.md");
		const legacyMemoryB = path.join(rootB, "MEMORY.md");
		const legacyLearnedB = path.join(rootB, "learned.md");
		const globalDocument = path.join(getMemoriesDir(agentDir), "global.md");
		await Bun.write(legacyMemoryA, "Legacy alpha memory.");
		await Bun.write(legacyLearnedA, "Legacy alpha lesson.");
		await Bun.write(skillA, "---\nname: keep-me\n---\nDo not delete this managed skill.\n");
		await Bun.write(legacyMemoryB, "Legacy beta memory.");
		await Bun.write(legacyLearnedB, "Legacy beta lesson.");
		await Bun.write(globalDocument, "Cross-project memory.");

		clearMemoryData(agentDir, projectA);

		expect(await readMemoryDocument(agentDir, projectA, "project")).toBe("");
		expect(await readMemoryDocument(agentDir, projectB, "project")).toContain("Legacy beta memory.");
		expect(await readMemoryDocument(agentDir, projectB, "project")).toContain("Legacy beta lesson.");
		expect(await readMemoryDocument(agentDir, projectA, "global")).toBe("Cross-project memory.");
		expect(await Bun.file(legacyMemoryA).text()).toBe("Legacy alpha memory.");
		expect(await Bun.file(legacyLearnedA).text()).toBe("Legacy alpha lesson.");
		expect(await Bun.file(skillA).exists()).toBe(true);
		expect(await Bun.file(memoryDocumentPath(agentDir, projectB, "project")).exists()).toBe(false);
	});

	it("uses one project document key for Windows cwd casing variants", () => {
		const originalPlatform = process.platform;
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		try {
			expect(memoryDocumentPath(agentDir, "C:\\Users\\Me\\project", "project")).toBe(
				memoryDocumentPath(agentDir, "c:\\users\\me\\PROJECT", "project"),
			);
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		}
	});
});
