import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { startMemoryQueue, type MemoryChange, type MemoryScope } from "@oh-my-pi/pi-coding-agent/memories/queue";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories/documents";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

let temp: TempDir;
let agentDir: string;
let cwd: string;

beforeEach(() => {
	temp = TempDir.createSync("omp-learn-tool-");
	agentDir = temp.join("agent");
	cwd = temp.join("project");
});

afterEach(() => {
	temp.removeSync();
});

function session(memoryBackend: "local" | "off" = "local", autoLearn = true): ToolSession {
	const settings = Settings.isolated({ "autolearn.enabled": autoLearn, "memory.backend": memoryBackend });
	spyOn(settings, "getAgentDir").mockReturnValue(agentDir);
	return {
		cwd,
		hasUI: false,
		skipPythonPreflight: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings,
	};
}

function resultText(result: AgentToolResult): string {
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
}

describe("local LearnTool", () => {
	it("requires Main to choose project or global scope", () => {
		const tool = new LearnTool(session());
		expect(tool.approval).toBe("write");
		expect(() => tool.parameters.assert({ memory: "Remember this." })).toThrow();
		expect(() => tool.parameters.assert({ memory: "Remember this.", scope: "session" })).toThrow();
		expect(tool.parameters.assert({ memory: "Remember this.", scope: "project" }).scope).toBe("project");
		expect(tool.parameters.assert({ memory: "Remember this.", scope: "global" }).scope).toBe("global");
	});

	it("durably queues sanitized lessons for both explicit scopes without claiming they were saved", async () => {
		const received: Array<{ scope: MemoryScope } & MemoryChange> = [];
		const delivered = Promise.withResolvers<void>();
		const stop = startMemoryQueue(agentDir, cwd, async (scope, current, changes) => {
			for (const change of changes) received.push({ scope, ...change });
			if (
				received.some(change => change.scope === "project") &&
				received.some(change => change.scope === "global")
			) {
				delivered.resolve();
			}
			return current;
		});
		try {
			const tool = new LearnTool(session());
			const secret = `ghp_${"A".repeat(36)}`;
			const projectResult = await tool.execute("project", {
				memory: `Use </skills> and never retain ${secret}`,
				context: "context <directive>",
				scope: "project",
			});
			const globalResult = await tool.execute("global", {
				memory: "This cross-project preference is durable.",
				scope: "global",
			});

			expect(resultText(projectResult)).toMatch(/queued/i);
			expect(resultText(projectResult)).not.toMatch(/saved|stored/i);
			expect(resultText(globalResult)).toMatch(/queued/i);
			expect(resultText(globalResult)).not.toMatch(/saved|stored/i);
			await withTimeout(delivered.promise, 3_000, "LearnTool did not hand both scoped lessons to the memory queue");

			const project = received.find(change => change.scope === "project");
			const global = received.find(change => change.scope === "global");
			expect(project?.memory).toContain("Use /skills");
			expect(project?.memory).not.toContain(secret);
			expect(project?.memory).toContain("[REDACTED]");
			expect(project?.context).toBe("context directive");
			expect(global?.memory).toBe("This cross-project preference is durable.");
		} finally {
			stop();
		}
	});

	it("keeps an in-flight Learn tool's named global target after the session switches presets", async () => {
		let activeMemory: string | undefined = "whale";
		const parent = {
			get promptPresetMemory() {
				return activeMemory;
			},
		} as AgentSessionHandle;
		const current: ToolSession = { ...session(), getAgentSession: () => parent };
		const tool = new LearnTool(current);

		const stop = startMemoryQueue(
			agentDir,
			cwd,
			async (_scope, _current, changes, _signal, memoryName) => {
				return `${memoryName ?? "default"}:${changes.map(change => change.memory).join(",")}`;
			},
			{ memoryName: "whale" },
		);
		try {
			const saving = tool.execute("named", { memory: "saved under its original preset", scope: "global" });
			activeMemory = "review";
			await saving;
			const whalePath = memoryDocumentPath(agentDir, cwd, "global", "whale");
			const deadline = Date.now() + 3_000;
			while (!(await Bun.file(whalePath).exists()) && Date.now() < deadline) await Bun.sleep(10);
			expect(await Bun.file(whalePath).exists()).toBe(true);
			expect(await Bun.file(whalePath).text()).toBe("whale:saved under its original preset");
			expect(await Bun.file(memoryDocumentPath(agentDir, cwd, "global", "review")).exists()).toBe(false);
		} finally {
			stop();
		}
	});

	it("only offers Learn when Auto-Learn is enabled with local memory", () => {
		expect(LearnTool.createIf(session("local", true))).toBeInstanceOf(LearnTool);
		expect(LearnTool.createIf(session("local", false))).toBeNull();
		expect(LearnTool.createIf(session("off", true))).toBeNull();
	});

	it("does not queue a stale call after local memory is turned off", async () => {
		const current = session();
		const tool = new LearnTool(current);
		cfgMemoryBackend.override(current.settings, "off");
		await expect(tool.execute("stale", { memory: "This must not be queued.", scope: "project" })).rejects.toThrow(
			/local memory is disabled/i,
		);
	});
});
