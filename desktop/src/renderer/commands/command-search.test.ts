import { expect, test } from "bun:test";
import { buildCommandCatalog, type DesktopCommand } from "./catalog";
import { commandArguments, commandTitle, inlineSuggestions, searchCommands, slashInput } from "./command-search";

const sessionCommand: DesktopCommand = {
	name: "session",
	aliases: ["sess"],
	source: "builtin",
	description: "查看会话信息",
	input: { hint: "[info|pin <account>]" },
	subcommands: [
		{ name: "info", description: "查看会话详情" },
		{ name: "pin", description: "固定当前提供方的账号", usage: "<account>" },
	],
};

test("an exact alias outranks a matching prefix; Chinese titles and original descriptions remain searchable", () => {
	const catalog: DesktopCommand[] = [
		{ name: "session-info", source: "file", description: "会话信息入口" },
		sessionCommand,
	];
	expect(searchCommands(catalog, "SESS")[0]).toBe(sessionCommand);
	expect(searchCommands(catalog, "会话信息与配置")[0]).toBe(sessionCommand);
	expect(searchCommands(catalog, "查看会话信息")[0]).toBe(sessionCommand);
});

test("a custom command sharing a builtin name keeps its own meaning", () => {
	const custom: DesktopCommand = { name: "session", source: "file", description: "查询物料" };
	expect(commandTitle(custom)).toBe("查询物料");
	expect(searchCommands([custom], "查询物料")).toEqual([custom]);
	expect(searchCommands([custom], "会话信息与配置")).toEqual([]);
});

test("inline completion never replaces a path, pasted block or trailing command argument", () => {
	const commands = [sessionCommand];
	expect(inlineSuggestions(commands, "/tmp/foo")).toBeUndefined();
	expect(inlineSuggestions(commands, "/session\nconst x = 1")).toBeUndefined();
	expect(inlineSuggestions(commands, "/sess in")?.options[0]?.name).toBe("info");
	const args = inlineSuggestions(commands, "/session pin account");
	expect(args?.hint).toBe("<account>");
	expect(args?.options).toEqual([]);
});

test("a Chinese verb search resolves the real subcommand and editing resumes until its argument is supplied", () => {
	expect(commandArguments(sessionCommand, "固定当前提供方").options[0]?.name).toBe("pin");
	expect(commandArguments(sessionCommand, "pin  ").missing).toBe(true);
	expect(commandArguments(sessionCommand, "pin account").missing).toBe(false);
	expect(commandArguments(sessionCommand, "info").missing).toBeFalsy();
});

test("recent sessions can be found by title and project without completing a private ID into the draft", () => {
	const resume: DesktopCommand = {
		name: "resume",
		source: "desktop",
		subcommands: [{ name: "local-1", description: "中文会话 · 工作区" }],
	};
	expect(commandArguments(resume, "工作区 中文").options[0]?.name).toBe("local-1");
	expect(inlineSuggestions([resume], "/resume ")?.options).toEqual([]);
});

test("a single slash opens the command list and unknown verbs cannot fall through to a user message", () => {
	const catalog = [sessionCommand];
	expect(slashInput(catalog, "/")).toMatchObject({ command: undefined });
	expect(inlineSuggestions(catalog, "/")?.options[0]?.name).toBe("session");
	expect(slashInput(catalog, "/not-found 说明")).toMatchObject({ command: undefined });
	expect(slashInput(catalog, "/not-found:provider/model")).toMatchObject({ command: undefined });
	expect(slashInput(catalog, "/home/user/说明.ts:30")).toBeUndefined();
});

test("namespaced commands win over colon arguments, which win over path-based message routing", () => {
	const catalog = buildCommandCatalog(
		[
			{ name: "model", source: "builtin", aliases: ["models"] },
			{ name: "model:demo", source: "custom" },
		],
		{ sessionKind: "local", connected: true, modelsAvailable: true, running: true },
	);
	expect(slashInput(catalog, "/model:demo 参数")).toMatchObject({ command: { name: "model:demo" }, args: "参数" });
	const input = "/models:提供方/模型";
	expect(slashInput(catalog, input)).toMatchObject({ command: { name: "model" }, args: "提供方/模型" });
	expect(inlineSuggestions(catalog, input)?.options).toEqual([]);
});

test("a forbidden session action is never suggested, submitted as text or hidden behind a different alias", () => {
	const catalog = buildCommandCatalog(
		[
			{
				name: "session",
				source: "builtin",
				aliases: ["sess"],
				input: { hint: "[info|delete|pin [account]|unpin]" },
				subcommands: [{ name: "info" }, { name: "delete" }],
			},
		],
		{ sessionKind: "local", connected: true },
	);
	const menu = inlineSuggestions(catalog, "/sess ");
	expect(menu?.options.map(item => item.name)).toEqual(["info"]);
	expect(menu?.hint ?? "").not.toContain("delete");
	for (const text of ["/session delete", "/SESS:delete", " /session:  DELETE ", "/sess\ndelete"]) {
		const input = slashInput(catalog, text);
		expect(input?.command?.name).toBe("session");
		expect(input?.blocked).toBeTruthy();
		expect(inlineSuggestions(catalog, text)).toBeUndefined();
	}
	expect(slashInput(catalog, "/session info")?.blocked).toBeUndefined();
});

test("a running turn blocks model prompts without blocking session inspection or changing the draft into steering", () => {
	const catalog: DesktopCommand[] = [
		{ name: "imagine", source: "builtin" },
		{ name: "session", source: "builtin" },
		{ name: "skill:review", source: "skill", aliases: ["rv"] },
	];
	for (const draft of ["/imagine 整理任务", "/rv:src/目录"]) {
		const running = slashInput(catalog, draft, true);
		expect(running?.blocked).toBeTruthy();
		expect(inlineSuggestions(catalog, draft, running)).toBeUndefined();
		const idle = slashInput(catalog, draft, false);
		expect(idle?.command).toBe(running?.command);
		expect(idle?.args).toBe(running?.args);
		expect(idle?.blocked).toBeUndefined();
	}
	expect(slashInput(catalog, "/session info", true)).toMatchObject({ args: "info", blocked: undefined });
	expect(slashInput(catalog, "/imagine:on", true)).toMatchObject({ args: "on", blocked: undefined });
});
