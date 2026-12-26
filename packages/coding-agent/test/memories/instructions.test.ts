import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildMemoryToolDeveloperInstructions, memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories";
import { getMemoriesDir, removeWithRetries } from "@oh-my-pi/pi-utils";

it("injects both scoped documents within the established shared budget without exposing disk paths", async () => {
	const agentDir = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "memory-instructions-"));
	try {
		const cwd = path.join(agentDir, "project");
		const settings = Settings.isolated({
			"memory.backend": "local",
			"memories.summaryInjectionTokenLimit": 80,
		});
		await Bun.write(path.join(getMemoriesDir(agentDir), "global.md"), `${"global-note ".repeat(100)}`);
		await Bun.write(memoryDocumentPath(agentDir, cwd, "project"), `${"project-note ".repeat(100)}`);

		const instructions = await buildMemoryToolDeveloperInstructions(agentDir, cwd, settings);
		expect(instructions).toContain("memory://global");
		expect(instructions).toContain("memory://root");
		expect(instructions).toContain("global-note");
		expect(instructions).toContain("project-note");
		expect(instructions).not.toContain(agentDir);
		// The two document bodies together cannot exceed the 80-token, four-char/token budget.
		const globalBody = instructions?.split("## Global memory")[1]?.split("## Project memory")[0] ?? "";
		const projectBody = instructions?.split("## Project memory")[1] ?? "";
		expect(globalBody.length + projectBody.length).toBeLessThanOrEqual(80 * 4 + 256);
	} finally {
		await removeWithRetries(agentDir);
	}
});
