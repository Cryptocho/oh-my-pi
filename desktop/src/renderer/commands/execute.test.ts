import { describe, expect, it } from "bun:test";
import type { SessionCommandAPI } from "../session";
import { buildCommandCatalog } from "./catalog";
import { runDesktopCommand, type DesktopCommandExecutionContext } from "./execute";

function testCommands(runCommand: SessionCommandAPI["runCommand"]) {
	return {
		abort: async () => undefined,
		runCommand,
		setModel: async () => undefined,
		setThinkingLevel: async () => undefined,
	};
}

function context(
	sessionKind: "local" | "remote",
	commands: DesktopCommandExecutionContext["commands"],
): DesktopCommandExecutionContext {
	return {
		catalog: buildCommandCatalog([], { sessionKind, connected: true, readOnly: false }),
		commands,
		snapshot: null,
		recentSessions: [],
		onRouteChange() {},
		onNewSession() {},
		onOpenDirectory() {},
		onOpenSession() {},
		report() {},
		writeClipboard: async () => undefined,
	};
}

describe("desktop command dispatch", () => {
	it("routes local and remote globalfast on/off only through the structured command API", async () => {
		for (const sessionKind of ["local", "remote"] as const) {
			for (const value of ["on", "off"] as const) {
				const calls: string[][] = [];
				const commands = testCommands(async (name, args) => {
					calls.push([name, args ?? ""]);
					return value === "on" ? "全局快速模式已启用。" : "全局快速模式已关闭。";
				});
				await runDesktopCommand("globalfast", value, context(sessionKind, commands));
				expect(calls).toEqual([["globalfast", value]]);
			}
		}
	});

	it("keeps remote slash availability explicit and never merges local RPC commands", () => {
		const remote = buildCommandCatalog(
			[{ name: "mcp", source: "extension", description: "should not be shown remotely" }],
			{
				sessionKind: "remote",
				connected: true,
				readOnly: false,
				modelsAvailable: true,
				effortsAvailable: true,
				running: true,
			},
		);
		const names = remote.map(command => command.name);

		expect(names).toContain("globalfast");
		expect(names).toContain("model");
		expect(names).toContain("effort");
		expect(names).toContain("stop");
		expect(names).not.toContain("mcp");
		expect(names).not.toContain("clear");
		expect(names).not.toContain("goal");
		const globalFast = remote.find(command => command.name === "globalfast");
		expect(globalFast?.description).toContain("远端电脑");
		expect(globalFast?.direct).toBeUndefined();
		expect(globalFast?.subcommands?.map(command => command.name)).toEqual(["on", "off", "toggle"]);
	});

	it("refuses to clear context until the confirmation is explicit", async () => {
		const catalog = buildCommandCatalog([], {
			sessionKind: "local",
			connected: true,
			readOnly: false,
		});
		let cleared = false;
		const commands = {
			...testCommands(async () => ""),
			clearContext: async () => {
				cleared = true;
				return 0;
			},
		};
		const pending = { ...context("local", commands), catalog };

		await expect(runDesktopCommand("clear", "", pending)).rejects.toThrow("请先确认");
		expect(cleared).toBe(false);
	});

	it("blocks session deletion at dispatch even when a caller supplies its old name or alias", async () => {
		const calls: string[] = [];
		const commands = testCommands(async name => {
			calls.push(name);
			return "";
		});
		const catalog = buildCommandCatalog([
			{
				name: "session",
				aliases: ["sess"],
				description: "Session management",
				input: { hint: "[info|delete]" },
				subcommands: [{ name: "info" }],
				source: "builtin",
			},
		]);
		const pending = { ...context("local", commands), catalog };

		await expect(runDesktopCommand("session", "delete", pending)).rejects.toThrow("CLI");
		await expect(runDesktopCommand("sess", "delete", pending)).rejects.toThrow("CLI");
		expect(calls).toEqual([]);
	});

	it("requires explicit confirmation before a public share command reaches RPC", async () => {
		const calls: string[] = [];
		const commands = testCommands(async name => {
			calls.push(name);
			return "";
		});
		const catalog = buildCommandCatalog([{ name: "share", source: "builtin" }]);

		await expect(runDesktopCommand("share", "", { ...context("local", commands), catalog })).rejects.toThrow(
			"请先确认",
		);
		expect(calls).toEqual([]);
	});

	it("blocks cwd-changing RPC aliases and ordinary slash commands while busy", async () => {
		const calls: string[] = [];
		const commands = testCommands(async name => {
			calls.push(name);
			return "";
		});
		const moveCatalog = buildCommandCatalog([{ name: "move", aliases: ["cd"], source: "builtin" }], {
			sessionKind: "local",
			connected: true,
		});
		const busyCatalog = buildCommandCatalog([{ name: "review", source: "skill" }], {
			sessionKind: "local",
			connected: true,
			running: true,
		});

		await expect(
			runDesktopCommand("cd", "/tmp/other", { ...context("local", commands), catalog: moveCatalog }),
		).rejects.toThrow("项目文件映射");
		await expect(
			runDesktopCommand("review", "", { ...context("local", commands), catalog: busyCatalog }),
		).rejects.toThrow("等待当前生成结束");
		expect(calls).toEqual([]);
	});

	it("rejects ignored arguments for desktop-only navigation actions", async () => {
		const catalog = buildCommandCatalog([]);
		await expect(
			runDesktopCommand("settings", "--port 8080", { ...context("local", undefined), catalog }),
		).rejects.toThrow("不接受参数");
	});
});
