import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as agentParser from "@oh-my-pi/pi-coding-agent/task/agents";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createAgentFileCache } from "@oh-my-pi/pi-coding-agent/task/discovery-cache";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

function markdown(
	name: string,
	description: string,
	body: string,
	model?: string,
	tools?: string,
	skills?: string,
): string {
	const fields = [`name: ${name}`, `description: ${description}`];
	if (model) fields.push(`model: ${model}`);
	if (tools) fields.push(`tools: ${tools}`);
	if (skills) fields.push(`skills: ${skills}`);
	return ["---", ...fields, "---", body].join("\n");
}

const OMP_AGENT_MD = markdown("omp-test-agent", "OMP-native test agent.", "You are an OMP task agent.");
const CLAUDE_AGENT_MD = markdown("cc-test-agent", "Claude Code agent.", "body", "sonnet", "Read, Grep");

describe("discoverAgents", () => {
	let tempHome: string;
	let projectDir: string;

	beforeEach(async () => {
		tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-task-agent-discovery-"));
		projectDir = path.join(tempHome, "project");
		await fs.mkdir(projectDir, { recursive: true });
	});

	afterEach(async () => {
		await removeWithRetries(tempHome);
	});

	test("loads OMP agents but skips Claude Code custom agents", async () => {
		await fs.mkdir(path.join(projectDir, ".omp", "agents"), { recursive: true });
		await Bun.write(path.join(projectDir, ".omp", "agents", "omp-test-agent.md"), OMP_AGENT_MD);
		const userAgents = path.join(tempHome, ".omp", "agent", "agents");
		await fs.mkdir(userAgents, { recursive: true });
		await Bun.write(
			path.join(userAgents, "omp-test-agent.md"),
			markdown("omp-test-agent", "User fallback.", "User definition."),
		);
		await Bun.write(
			path.join(userAgents, "user-only-agent.md"),
			markdown("user-only-agent", "User agent.", "A native user definition."),
		);

		await fs.mkdir(path.join(tempHome, ".claude", "agents"), { recursive: true });
		await Bun.write(path.join(tempHome, ".claude", "agents", "user-cc-test-agent.md"), CLAUDE_AGENT_MD);
		await fs.mkdir(path.join(projectDir, ".claude", "agents"), { recursive: true });
		await Bun.write(path.join(projectDir, ".claude", "agents", "project-cc-test-agent.md"), CLAUDE_AGENT_MD);

		const { agents, projectAgentsDir } = await discoverAgents(projectDir, tempHome);
		const names = agents.map(agent => agent.name);

		expect(names).toContain("omp-test-agent");
		expect(names).toContain("user-only-agent");
		expect(names).not.toContain("cc-test-agent");
		expect(agents.find(agent => agent.name === "omp-test-agent")?.systemPrompt).toBe("You are an OMP task agent.");
		expect(projectAgentsDir).toBe(path.join(projectDir, ".omp", "agents"));
	});

	test("reuses a persisted parse, but reparses a same-size edit with a restored mtime", async () => {
		const file = path.join(projectDir, "probe.md");
		const snapshot = path.join(tempHome, "cache", "agents.bin");
		const mtime = new Date("2024-01-01T00:00:00Z");
		await Bun.write(file, OMP_AGENT_MD);
		await fs.utimes(file, mtime, mtime);

		const cold = createAgentFileCache(snapshot);
		const original = await cold.load(file, "project");
		await cold.save();

		const parse = spyOn(agentParser, "parseAgent");
		try {
			const warm = createAgentFileCache(snapshot);
			expect(await warm.load(file, "project")).toEqual(original);
			expect(parse).not.toHaveBeenCalled();

			// The cache signature includes ctimeNs. The same-size edit only shows up
			// through ctime, so wait until the clock has ticked past the ctime baked
			// into the persisted signature before making the edit.
			const signedStat = await fs.stat(file, { bigint: true });
			for (let i = 0; i < 500; i++) {
				await fs.utimes(file, mtime, mtime);
				if ((await fs.stat(file, { bigint: true })).ctimeNs !== signedStat.ctimeNs) break;
				await Bun.sleep(2);
			}
			expect((await fs.stat(file, { bigint: true })).ctimeNs).not.toBe(signedStat.ctimeNs);

			await Bun.write(file, OMP_AGENT_MD.replace("You are", "You use"));
			await fs.utimes(file, mtime, mtime);
			const edited = createAgentFileCache(snapshot);
			expect((await edited.load(file, "project"))?.systemPrompt).toBe("You use an OMP task agent.");
			expect(parse).toHaveBeenCalledTimes(1);

			await Bun.write(snapshot, "not a cache");
			const corrupt = createAgentFileCache(snapshot);
			expect((await corrupt.load(file, "project"))?.systemPrompt).toBe("You use an OMP task agent.");
			expect(parse).toHaveBeenCalledTimes(2);
		} finally {
			parse.mockRestore();
		}
	});

	test("rescans additions and removals and promotes the next definition of the same name", async () => {
		const dir = path.join(projectDir, ".omp", "agents");
		const first = path.join(dir, "01-primary.md");
		await fs.mkdir(dir, { recursive: true });
		await Bun.write(first, OMP_AGENT_MD);
		await Bun.write(path.join(dir, "02-fallback.md"), OMP_AGENT_MD.replace("You are", "You were"));

		const before = await discoverAgents(projectDir, tempHome);
		expect(before.agents.find(agent => agent.name === "omp-test-agent")?.filePath).toBe(first);

		await fs.unlink(first);
		await Bun.write(path.join(dir, "03-new.md"), OMP_AGENT_MD.replace("omp-test-agent", "omp-new-agent"));
		const after = await discoverAgents(projectDir, tempHome);
		expect(after.agents.find(agent => agent.name === "omp-test-agent")?.systemPrompt).toBe(
			"You were an OMP task agent.",
		);
		expect(after.agents.some(agent => agent.name === "omp-new-agent")).toBe(true);
	});
});
