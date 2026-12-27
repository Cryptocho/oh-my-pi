import { describe, expect, it } from "bun:test";
import type { RpcAvailableSlashCommand } from "../../../../packages/coding-agent/src/modes/rpc/rpc-types";
import { buildCommandCatalog, commandBlockReason, findCommand, isAbsolutePathInput, parseCommand } from "./catalog";

const rpcCommand = (
	command: Partial<RpcAvailableSlashCommand> & Pick<RpcAvailableSlashCommand, "name">,
): RpcAvailableSlashCommand => ({
	name: command.name,
	source: command.source ?? "builtin",
	...(command.aliases ? { aliases: command.aliases } : {}),
	...(command.description ? { description: command.description } : {}),
	...(command.input ? { input: command.input } : {}),
	...(command.subcommands ? { subcommands: command.subcommands } : {}),
});

describe("slash command catalog", () => {
	it("parses slash paths and colon-bearing names without routing unknown names as text", () => {
		const commands = buildCommandCatalog([
			rpcCommand({ name: "model" }),
			rpcCommand({ name: "session", aliases: ["sess"] }),
			rpcCommand({ name: "skill:name", source: "skill" }),
		]);
		expect(parseCommand(" /tmp/a.ts ", commands)).toEqual({ name: "tmp/a.ts", args: "" });
		expect(parseCommand("/model:provider/id", commands)).toEqual({ name: "model", args: "provider/id" });
		expect(parseCommand("/session:delete", commands)).toEqual({ name: "session", args: "delete" });
		expect(parseCommand("/sess:delete", commands)).toEqual({ name: "sess", args: "delete" });
		expect(parseCommand("/skill:name", commands)).toEqual({ name: "skill:name", args: "" });
		expect(parseCommand("/skill:name", buildCommandCatalog([rpcCommand({ name: "skill" })]))).toEqual({
			name: "skill",
			args: "name",
		});
		expect(parseCommand("/goal add 目标：修复", commands)).toEqual({ name: "goal", args: "add 目标：修复" });
		expect(parseCommand("说明 /model", commands)).toBeUndefined();
		expect(parseCommand("/", commands)).toBeUndefined();
	});

	it("recognizes absolute paths without treating a bare unknown slash verb as a path", () => {
		expect(isAbsolutePathInput("/tmp/a.ts")).toBe(true);
		expect(isAbsolutePathInput("/home/name/foo.ts:1")).toBe(true);
		expect(isAbsolutePathInput("/foo.ts")).toBe(true);
		expect(isAbsolutePathInput("/")).toBe(false);
		expect(isAbsolutePathInput("/unknown")).toBe(false);
		expect(isAbsolutePathInput("/no-such-command:provider/id")).toBe(false);
		expect(isAbsolutePathInput("relative/path.ts")).toBe(false);
	});

	it("resolves a canonical name before an alias and matches aliases case-insensitively", () => {
		const commands = buildCommandCatalog([
			rpcCommand({ name: "models", aliases: ["model-list"] }),
			rpcCommand({ name: "force" }),
			rpcCommand({ name: "help", aliases: ["MoDeLs"] }),
		]);
		expect(findCommand(commands, "MODELS")?.name).toBe("models");
		expect(findCommand(commands, "model-list")?.name).toBe("models");
		expect(findCommand(commands, parseCommand("/force:", commands)?.name ?? "")?.name).toBe("force");
		expect(findCommand(commands, parseCommand("/tmp/a.ts", commands)?.name ?? "")).toBeUndefined();
	});

	it("blocks session deletion across aliases and hides it from completion while preserving session info", () => {
		const commands = buildCommandCatalog([
			rpcCommand({
				name: "session",
				aliases: ["sess"],
				input: { hint: "[info|delete|pin [account]|unpin]" },
				subcommands: [{ name: "info" }, { name: "delete" }, { name: "pin" }, { name: "unpin" }],
			}),
		]);
		const session = findCommand(commands, "session");
		expect(session?.input?.hint).toBe("[info|pin [account]|unpin]");
		expect(session?.subcommands?.map(item => item.name)).toEqual(["info", "pin", "unpin"]);
		expect(commandBlockReason(session!, "delete")).toContain("CLI");
		expect(commandBlockReason(findCommand(commands, "sess")!, "delete")).toContain("CLI");
		expect(commandBlockReason(session!, "delete extra")).toContain("CLI");
		expect(commandBlockReason(session!, "info")).toBeUndefined();
	});

	it("requires an explicit confirmation before sharing a session externally", () => {
		const share = findCommand(buildCommandCatalog([rpcCommand({ name: "share" })]), "share");
		expect(share?.confirm).toContain("外发");
	});

	it("blocks RPC actions that change the session working directory behind Desktop's project mapping", () => {
		const commands = buildCommandCatalog([
			rpcCommand({ name: "move", aliases: ["cd"] }),
			rpcCommand({ name: "wt", aliases: ["worktree"] }),
		]);
		expect(findCommand(commands, "move")?.disabled).toContain("项目文件映射");
		expect(findCommand(commands, "cd")?.disabled).toContain("项目文件映射");
		expect(findCommand(commands, "worktree")?.disabled).toContain("项目文件映射");
	});

	it("blocks model-triggering commands during generation without blanket-blocking safe status actions", () => {
		const commands = buildCommandCatalog(
			[
				rpcCommand({ name: "session" }),
				rpcCommand({ name: "commit" }),
				rpcCommand({ name: "ratchet" }),
				rpcCommand({ name: "skill", source: "skill" }),
				rpcCommand({ name: "imagine" }),
				rpcCommand({ name: "security" }),
			],
			{
				sessionKind: "local",
				connected: true,
				running: true,
				fastModeSupported: true,
				slowModeSupported: true,
			},
		);
		const imagine = findCommand(commands, "imagine")!;
		const security = findCommand(commands, "security")!;
		expect(findCommand(commands, "session")?.disabled).toBeUndefined();
		expect(findCommand(commands, "commit")?.disabled).toContain("模型回合");
		expect(findCommand(commands, "ratchet")?.disabled).toContain("模型回合");
		expect(findCommand(commands, "skill")?.disabled).toContain("模型回合");
		expect(commandBlockReason(imagine, "on", true)).toBeUndefined();
		expect(commandBlockReason(imagine, "修复依赖", true)).toContain("模型回合");
		expect(commandBlockReason(security, "validate scan-1 finding-1", true)).toContain("模型回合");
		expect(findCommand(commands, "stop")?.disabled).toBeUndefined();
		expect(findCommand(commands, "fast")?.disabled).toBeUndefined();
	});

	it("rebuilds from each RPC snapshot, omits removed commands, and preserves native command metadata", () => {
		const first = buildCommandCatalog([
			rpcCommand({
				name: "review",
				aliases: ["rv"],
				description: "项目技能",
				input: { hint: "目标" },
				subcommands: [{ name: "quick", description: "快速审查" }],
				source: "skill",
			}),
		]);
		const refreshed = buildCommandCatalog([
			rpcCommand({ name: "deploy", source: "file", description: "部署项目" }),
			rpcCommand({ name: "custom-run", aliases: ["cr"], source: "custom" }),
		]);
		const review = findCommand(first, "rv");
		expect(review).toMatchObject({
			name: "review",
			source: "skill",
			description: "项目技能",
			input: { hint: "目标" },
			subcommands: [{ name: "quick", description: "快速审查" }],
		});
		expect(findCommand(refreshed, "deploy")).toMatchObject({ source: "file", description: "部署项目" });
		expect(findCommand(refreshed, "custom-run")).toMatchObject({ source: "custom", aliases: ["cr"] });
		expect(findCommand(refreshed, "cr")?.name).toBe("custom-run");
		expect(findCommand(refreshed, "review")).toBeUndefined();
	});

	it("uses desktop routes without leaking incompatible RPC arguments and confirms context clearing", () => {
		const commands = buildCommandCatalog([
			rpcCommand({ name: "usage", input: { hint: "reset [--port]" }, subcommands: [{ name: "reset" }] }),
			rpcCommand({ name: "clear", description: "RPC clear" }),
		]);
		expect(findCommand(commands, "usage")).toMatchObject({ source: "desktop", direct: true });
		expect(findCommand(commands, "usage")?.input).toBeUndefined();
		expect(findCommand(commands, "usage")?.subcommands).toBeUndefined();
		expect(findCommand(commands, "clear")?.confirm).toContain("无法撤销");
	});

	it("presents recent sessions as unique resume choices and disables an empty list", () => {
		const commands = buildCommandCatalog([], {
			recentSessions: [
				{ id: "local:p:one", title: "修复缓存", project: "OMP" },
				{ id: "local:p:one", title: "重复项", project: "OMP" },
				{ id: "local:p:two", title: "更新面板" },
			],
		});
		expect(findCommand(commands, "resume")).toMatchObject({
			direct: false,
			subcommands: [
				{ name: "local:p:one", description: "修复缓存 · OMP" },
				{ name: "local:p:two", description: "更新面板" },
			],
		});
		const empty = buildCommandCatalog([], { recentSessions: [] });
		expect(findCommand(empty, "resume")?.disabled).toBe("没有可继续的最近会话");
	});

	it("disables destructive or session-bound actions when the current session cannot accept them", () => {
		const commands = buildCommandCatalog([], {
			sessionKind: "local",
			connected: false,
			readOnly: true,
			running: false,
			modelsAvailable: false,
			effortsAvailable: false,
			hasProject: false,
			hasAssistantMessage: false,
		});
		expect(findCommand(commands, "clear")?.disabled).toBe("会话连接已断开");
		expect(findCommand(commands, "model")?.disabled).toBe("会话连接已断开");
		expect(findCommand(commands, "stop")?.disabled).toBe("会话连接已断开");
		expect(findCommand(commands, "files")?.disabled).toBe("当前会话没有本机项目");
	});

	it("does not advertise unsupported local fast or slow mode toggles", () => {
		const commands = buildCommandCatalog([], {
			sessionKind: "local",
			connected: true,
			fastModeEnabled: false,
			fastModeSupported: false,
			slowModeSupported: false,
		});
		expect(findCommand(commands, "fast")?.disabled).toBe("当前模型不支持快速模式");
		expect(findCommand(commands, "slow")?.disabled).toBe("当前模型不支持慢速模式");
	});

	it("blocks model-triggering commands during generation without blanket-blocking safe status actions", () => {
		const commands = buildCommandCatalog(
			[
				rpcCommand({ name: "session" }),
				rpcCommand({ name: "commit" }),
				rpcCommand({ name: "ratchet" }),
				rpcCommand({ name: "skill", source: "skill" }),
				rpcCommand({ name: "imagine" }),
				rpcCommand({ name: "security" }),
			],
			{
				sessionKind: "local",
				connected: true,
				running: true,
				fastModeSupported: true,
				slowModeSupported: true,
			},
		);
		const imagine = findCommand(commands, "imagine")!;
		const security = findCommand(commands, "security")!;
		expect(findCommand(commands, "session")?.disabled).toBeUndefined();
		expect(findCommand(commands, "commit")?.disabled).toContain("模型回合");
		expect(findCommand(commands, "ratchet")?.disabled).toContain("模型回合");
		expect(findCommand(commands, "skill")?.disabled).toContain("模型回合");
		expect(commandBlockReason(imagine, "on", true)).toBeUndefined();
		expect(commandBlockReason(imagine, "修复依赖", true)).toContain("模型回合");
		expect(commandBlockReason(security, "validate scan-1 finding-1", true)).toContain("模型回合");
		expect(findCommand(commands, "stop")?.disabled).toBeUndefined();
		expect(findCommand(commands, "fast")?.disabled).toBeUndefined();
	});
});
