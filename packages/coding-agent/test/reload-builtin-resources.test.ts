/**
 * Regressions for `/reload keep` native runtime surfaces that must update without a process restart: MCP
 * reconnect/rebinding (#7189), task-agent descriptions published to existing tools (#7940), and the reported
 * reload scope (#7260).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getProjectDir, removeWithRetries, setProjectDir } from "@oh-my-pi/pi-utils";

const originalProjectDir = getProjectDir();
/** Runs `/reload keep` against a fake interactive context and returns its spies. */
async function reloadKeep(cwd: string, settingsValues: Record<string, unknown> = {}) {
	const mcpTools = [{ name: "mcp__srv_do" }];
	const mcpManager = {
		disconnectAll: vi.fn(async () => {}),
		discoverAndConnect: vi.fn(async (_options?: unknown) => ({ errors: new Map<string, string>() })),
		getTools: vi.fn(() => mcpTools),
	};
	const settings = Settings.isolated(settingsValues);
	const sessionManager = { getCwd: () => cwd };
	const refreshMCPTools = vi.fn(async (_tools: unknown) => {});
	const session = {
		agentKind: "main",
		headChangeHeld: false,
		sessionManager,
		settings,
		getEvalPreludes: () => [],
		getActiveToolNames: () => [],
		refreshMCPTools,
		setMCPPromptCommands: vi.fn((_commands: unknown) => {}),
	};
	refreshMCPTools.mockImplementation(async () => {
		session.headChangeHeld = true;
	});
	const showStatus = vi.fn((_message: string) => {});
	const ctx = {
		mcpManager,
		session,
		sessionManager,
		settings,
		refreshSkillState: vi.fn(async () => {}),
		refreshSlashCommandState: vi.fn(async () => {}),
		showStatus,
		composer: { clearDraft: vi.fn(() => {}) },
	} as never as InteractiveModeContext;
	expect(await executeBuiltinSlashCommand("/reload keep", { ctx })).toBe(true);
	return { mcpManager, session, mcpTools, showStatus };
}

describe("/reload keep native resources", () => {
	let projectDir = "";

	beforeEach(async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reload-plugins-mcp-"));
		setProjectDir(projectDir);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setProjectDir(originalProjectDir);
		await removeWithRetries(projectDir);
	});

	test("reconnects MCP servers, rebinds tools, clears stale prompt commands, and reports the reload scope", async () => {
		const { mcpManager, session, mcpTools, showStatus } = await reloadKeep(projectDir);

		expect(mcpManager.disconnectAll).toHaveBeenCalledTimes(1);
		expect(mcpManager.discoverAndConnect).toHaveBeenCalledTimes(1);
		expect(session.refreshMCPTools.mock.calls).toEqual([[mcpTools]]);
		expect(session.setMCPPromptCommands.mock.calls).toEqual([[[]]]);
		expect(session.headChangeHeld).toBe(true);
		expect(showStatus).toHaveBeenCalledTimes(1);
		const status = showStatus.mock.calls[0]?.[0];
		expect(status).toBe("Reloaded. Changes are held for the warm prompt cache; `/reload` applies them now.");
	});

	test("honors mcp.enableProjectConfig=false so opted-out project servers are not started on reload", async () => {
		const { mcpManager } = await reloadKeep(projectDir, { "mcp.enableProjectConfig": false });

		expect(mcpManager.discoverAndConnect.mock.calls).toEqual([
			[expect.objectContaining({ enableProjectConfig: false })],
		]);
	});

	test("republishes edited agents to an existing task tool", async () => {
		const agentFile = path.join(projectDir, ".omp", "agents", "reload-agent.md");
		const agent = (description: string) =>
			`---\nname: reload-agent\ndescription: ${description}\n---\nReload agent.\n`;
		await Bun.write(agentFile, agent("VERSION_ONE"));
		const taskTool = await TaskTool.create({
			cwd: projectDir,
			hasUI: false,
			settings: Settings.isolated({}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession);
		expect(taskTool.description).toContain("VERSION_ONE");

		await Bun.write(agentFile, agent("VERSION_TWO"));
		await reloadKeep(projectDir);

		expect(taskTool.description).toContain("VERSION_TWO");
		expect(taskTool.description).not.toContain("VERSION_ONE");
	});
});
