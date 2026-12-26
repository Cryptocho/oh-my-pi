import { expect, test } from "bun:test";
import { buildCommandCatalog, type DesktopCommand } from "./catalog";
import { commandArguments, commandTitle, inlineSuggestions, searchCommands, slashInput } from "./command-search";

const plugins: DesktopCommand = {
	name: "plugins",
	aliases: ["plugin"],
	source: "builtin",
	description: "Manage plugins",
	subcommands: [
		{ name: "list", description: "List installed plugins" },
		{ name: "enable", usage: "<plugin>" },
	],
};

test("an exact alias outranks a matching prefix; Chinese titles and original descriptions remain searchable", () => {
	const catalog: DesktopCommand[] = [{ name: "plugin-tools", source: "extension", description: "管理工具" }, plugins];
	expect(searchCommands(catalog, "PLUGIN")[0]).toBe(plugins);
	expect(searchCommands(catalog, "插件")).toEqual([plugins]);
	expect(searchCommands(catalog, "manage")).toEqual([plugins]);
	expect(searchCommands(catalog, "扩展 工具")[0]?.name).toBe("plugin-tools");
});

test("a custom command sharing a builtin name keeps its own meaning", () => {
	const custom: DesktopCommand = { name: "plugins", source: "file", description: "查询物料" };
	expect(commandTitle(custom)).toBe("查询物料");
	expect(searchCommands([custom], "插件")).toEqual([]);
});

test("inline completion never replaces a path, pasted block or trailing command argument", () => {
	const commands = [plugins];
	expect(inlineSuggestions(commands, "/tmp/foo")).toBeUndefined();
	expect(inlineSuggestions(commands, "/plugins\nconst x = 1")).toBeUndefined();
	expect(inlineSuggestions(commands, "/plugin en")?.options[0]?.name).toBe("enable");
	const args = inlineSuggestions(commands, "/plugin enable my-plugin");
	expect(args?.hint).toBe("<plugin>");
	expect(args?.options).toEqual([]);
});

test("a Chinese verb search resolves the real subcommand and editing resumes until its argument is supplied", () => {
	expect(commandArguments(plugins, "启用").options[0]?.name).toBe("enable");
	expect(commandArguments(plugins, "enable  ").missing).toBe(true);
	expect(commandArguments(plugins, "enable 中文插件").missing).toBe(false);
	expect(commandArguments(plugins, "list").missing).toBeFalsy();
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
	const catalog = [plugins];
	expect(slashInput(catalog, "/")).toMatchObject({ command: undefined });
	expect(inlineSuggestions(catalog, "/")?.options[0]?.name).toBe("plugins");
	expect(slashInput(catalog, "/not-found 说明")).toMatchObject({ command: undefined });
	expect(slashInput(catalog, "/not-found:provider/model")).toMatchObject({ command: undefined });
	expect(slashInput(catalog, "/home/user/说明.ts:30")).toBeUndefined();
});

test("namespaced commands win over colon arguments, which win over path-based message routing", () => {
	const catalog = buildCommandCatalog(
		[
			{ name: "model", source: "builtin", aliases: ["models"] },
			{ name: "model:demo", source: "extension" },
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
		{ name: "plan", source: "builtin" },
		{ name: "session", source: "builtin" },
		{ name: "skill:review", source: "skill", aliases: ["rv"] },
	];
	for (const draft of ["/plan 整理任务", "/rv:src/目录"]) {
		const running = slashInput(catalog, draft, true);
		expect(running?.blocked).toBeTruthy();
		expect(inlineSuggestions(catalog, draft, running)).toBeUndefined();
		const idle = slashInput(catalog, draft, false);
		expect(idle?.command).toBe(running?.command);
		expect(idle?.args).toBe(running?.args);
		expect(idle?.blocked).toBeUndefined();
	}
	expect(slashInput(catalog, "/session info", true)).toMatchObject({ args: "info", blocked: undefined });
	expect(slashInput(catalog, "/plan:on", true)).toMatchObject({ args: "on", blocked: undefined });
});
