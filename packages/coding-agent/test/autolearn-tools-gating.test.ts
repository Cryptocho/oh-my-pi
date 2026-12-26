import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests, type Skill, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { ManageSkillTool } from "@oh-my-pi/pi-coding-agent/tools/manage-skill";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

function makeSession(settingsOverrides: Record<string, unknown> = {}, extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		skipPythonPreflight: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(settingsOverrides),
		...extra,
	};
}

describe("autolearn tool gating", () => {
	const autolearnTools = new Set(["learn", "manage_skill"]);
	const both = ["learn", "manage_skill"];
	const cases: { name: string; memory?: string; depth?: number; names?: string[]; expected: string[] }[] = [
		{ name: "disabled", expected: [] },
		{ name: "no memory", memory: "off", expected: ["manage_skill"] },
		{ name: "local", memory: "local", expected: both },
		{ name: "narrow main session", memory: "local", names: ["read"], expected: both },
		{ name: "narrow without memory", memory: "off", names: ["read"], expected: ["manage_skill"] },
		{ name: "narrow with local memory", memory: "local", names: ["read"], expected: both },
		{ name: "subagent discovery", memory: "local", depth: 1, expected: [] },
		{ name: "subagent whitelist", memory: "local", depth: 1, names: ["read"], expected: [] },
		{ name: "explicit subagent tools", memory: "local", depth: 1, names: both, expected: both },
	];
	it.each(cases)("offers the right tools for $name", async ({ memory, names, depth, expected }) => {
		const settings = memory ? { "autolearn.enabled": true, "memory.backend": memory } : {};
		const tools = await createTools(makeSession(settings, { taskDepth: depth }), names);
		const available = tools
			.filter(tool => autolearnTools.has(tool.name))
			.sort((a, b) => a.name.localeCompare(b.name));
		expect(available.map(tool => tool.name)).toEqual(expected);
		for (const tool of available) expect(tool.loadMode).toBe("essential");
	});
});

function withManagedSkills(resetSkills = false): () => string {
	let home: string;
	let originalAgentDir: string;
	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-autolearn-"));
		spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
	});
	afterEach(async () => {
		spyOn(os, "homedir").mockRestore();
		setAgentDir(originalAgentDir);
		if (resetSkills) resetActiveSkillsForTests();
		await removeWithRetries(home);
	});
	return () => home;
}

describe("manage_skill execute", () => {
	const home = withManagedSkills(true);

	const tool = () => ManageSkillTool.createIf(makeSession({ "autolearn.enabled": true }))!;

	it("create writes the managed SKILL.md; delete removes it", async () => {
		const file = path.join(getManagedSkillsDir(), "demo", "SKILL.md");
		await tool().execute("1", { action: "create", name: "demo", description: "When to demo.", body: "# Demo" });
		expect(await Bun.file(file).exists()).toBe(true);

		await tool().execute("2", { action: "delete", name: "demo" });
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("rejects create without a body and delete of a missing skill", async () => {
		await expect(tool().execute("3", { action: "create", name: "nobody", description: "d" })).rejects.toThrow(
			/requires/,
		);
		await expect(tool().execute("4", { action: "delete", name: "absent" })).rejects.toThrow(/does not exist/);
	});

	it("schema rejects create/update without description+body but allows delete", () => {
		const schema = tool().parameters;
		expect(schema({ action: "create", name: "x" }) instanceof type.errors).toBe(true);
		expect(schema({ action: "update", name: "x", description: "d" }) instanceof type.errors).toBe(true);
		expect(schema({ action: "create", name: "x", description: "d", body: "b" }) instanceof type.errors).toBe(false);
		expect(schema({ action: "delete", name: "x" }) instanceof type.errors).toBe(false);
	});

	it("refuses to create a managed skill an authored skill of the same name would shadow", async () => {
		const authored: Skill = {
			name: "demo",
			description: "An authored demo skill.",
			filePath: path.join(home(), "authored", "demo", "SKILL.md"),
			baseDir: path.join(home(), "authored", "demo"),
			source: "native:user",
			_source: {
				provider: "native",
				providerName: "Pi",
				path: path.join(home(), "authored", "demo", "SKILL.md"),
				level: "user",
			},
		};
		setActiveSkills([authored]);

		const result = await tool().execute("c", {
			action: "create",
			name: "demo",
			description: "When to demo.",
			body: "# Demo",
		});

		// Reported as an error, not a false "Created".
		expect(result.isError).toBe(true);
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect(text).toMatch(/authored skill/i);
		expect(text).not.toContain("Created");
		// Nothing was written, so the managed skill can never surface.
		expect(await Bun.file(path.join(getManagedSkillsDir(), "demo", "SKILL.md")).exists()).toBe(false);
	});
});

describe("learn execute", () => {
	withManagedSkills();
	const skill = { action: "create", name: "worker-host", description: "Debug stderr", body: "# Host" } as const;
	const skillFile = (name: string) => Bun.file(path.join(getManagedSkillsDir(), name, "SKILL.md"));

	it("also mints a managed skill after queueing the local lesson", async () => {
		const result = await new LearnTool(makeSession({ "autolearn.enabled": true, "memory.backend": "local" })).execute(
			"l2",
			{
				memory: "Inspect stderr on the host.",
				scope: "project",
				skill,
			},
		);
		expect(await skillFile(skill.name).exists()).toBe(true);
		expect(result.content[0]).toMatchObject({ type: "text" });
		if (result.content[0]?.type === "text")
			expect(result.content[0].text).toContain("Lesson queued for project memory");
		expect(result.details).toEqual({ skill: skill.name, action: "create" });
	});

	it("reports the queued lesson and written skill when refreshing session skills fails", async () => {
		const session = makeSession({ "autolearn.enabled": true, "memory.backend": "local" });
		session.refreshSkills = async () => {
			throw new Error("prompt rebuild failed");
		};
		await expect(
			new LearnTool(session).execute("l-refresh-err", {
				memory: "Inspect stderr on the host.",
				scope: "project",
				skill,
			}),
		).rejects.toThrow(
			/Lesson queued for project memory\. Created managed skill "worker-host", but refreshing session skills failed: prompt rebuild failed/,
		);
		expect(await skillFile(skill.name).exists()).toBe(true);
	});

	it("reports the queued lesson when a managed skill write fails", async () => {
		await expect(
			new LearnTool(makeSession({ "autolearn.enabled": true, "memory.backend": "local" })).execute("partial", {
				memory: "lesson",
				scope: "project",
				skill: { action: "create", name: "../evil", description: "d", body: "b" },
			}),
		).rejects.toThrow("Lesson queued for project memory, but the managed skill could not be written");
	});
});
