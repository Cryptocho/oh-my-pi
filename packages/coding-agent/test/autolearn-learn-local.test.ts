import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getManagedSkillsDir, readManagedSkillProvenance } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { parseFrontmatter, TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

let temp: TempDir;
let agentDir: string;
let cwd: string;

beforeEach(() => {
	temp = TempDir.createSync("omp-learned-");
	agentDir = temp.join("agent");
	cwd = temp.join("project");
});

afterEach(() => {
	temp.removeSync();
});

function localSession(): ToolSession {
	const settings = Settings.isolated({ "autolearn.enabled": true, "memory.backend": "local" });
	spyOn(settings, "getAgentDir").mockReturnValue(agentDir);
	return {
		cwd,
		hasUI: false,
		skipPythonPreflight: true,
		getSessionFile: () => null,
		getSessionId: () => "session-learn",
		getSessionSpawns: () => "*",
		settings,
	};
}

describe("LearnTool managed-skill provenance", () => {
	it("stamps the source session and project on a managed skill it creates", async () => {
		const originalAgentDir = getAgentDir();
		setAgentDir(agentDir);
		try {
			await new LearnTool(localSession()).execute("3", {
				memory: "Rebuild the bindings after bumping the native crate.",
				scope: "project",
				skill: {
					action: "create",
					name: "native-bump",
					description: "When bumping the native crate.",
					body: "1. Bump\n2. Rebuild bindings",
				},
			});
			const content = await Bun.file(path.join(getManagedSkillsDir(), "native-bump", "SKILL.md")).text();
			const { frontmatter } = parseFrontmatter(content, { source: "test", rawKeys: true });
			expect(readManagedSkillProvenance(frontmatter)).toMatchObject({
				generator: "learn",
				sessions: ["session-learn"],
				projects: [cwd],
			});
		} finally {
			setAgentDir(originalAgentDir);
		}
	});
});
