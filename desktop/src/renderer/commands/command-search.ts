import type { IconName } from "../Icon";
import { commandBlockReason, type DesktopCommand, findCommand, isAbsolutePathInput, parseCommand } from "./catalog";

type Subcommand = NonNullable<DesktopCommand["subcommands"]>[number] & { label?: string };
export type CommandOption = DesktopCommand | Subcommand;

// Titles are presentation only. Availability, aliases and usage come from the active session.
const titles: Record<string, [string, IconName]> = {
	new: ["新建会话", "plus"],
	resume: ["继续已有会话", "history"],
	project: ["打开项目目录", "folder-open"],
	files: ["浏览项目文件", "files"],
	instances: ["查看远程实例", "devices"],
	settings: ["打开设置", "settings"],
	model: ["选择模型", "model"],
	switch: ["切换当前会话的模型", "model"],
	effort: ["调整思考强度", "lightbulb"],
	usage: ["查看用量与额度", "quota"],
	stats: ["查看使用统计", "chart"],
	context: ["查看上下文占用", "context"],
	compact: ["压缩会话上下文", "context"],
	clear: ["清空会话上下文", "ban"],
	fast: ["切换快速模式", "fast"],
	globalfast: ["切换此电脑所有会话的快速模式", "fast"],
	ultrafast: ["切换极速模式", "speed"],
	slow: ["切换低优先级模式", "clock"],
	plan: ["计划模式", "todo"],
	goal: ["管理会话目标", "todo"],
	stop: ["停止当前任务", "stop"],
	copy: ["复制最近一条助手回复", "copy"],
	todo: ["管理待办任务", "todo"],
	jobs: ["查看或取消后台任务", "activity"],
	session: ["会话信息与配置", "chat"],
	tools: ["查看可用工具", "wrench"],
	plugins: ["管理已安装的插件", "settings"],
	marketplace: ["管理插件市场", "tray"],
	reload: ["重新加载配置与扩展", "refresh"],
	advisor: ["管理顾问模型", "agents"],
	promptpreset: ["查看或切换提示词预设", "file-markdown"],
	modelpreset: ["管理模型预设", "model"],
	skillful: ["在提示词中列出技能", "wrench"],
	"extended-context": ["切换扩展上下文", "context"],
	sampling: ["调整模型采样参数", "settings"],
	handoff: ["生成会话交接摘要", "file-markdown"],
	shake: ["精简上下文内容", "context"],
	export: ["导出会话为 HTML", "file"],
	dump: ["查看完整会话记录", "history"],
	share: ["分享会话", "link"],
	force: ["指定下一轮使用的工具", "wrench"],
	"forget-approvals": ["清除已记住的文件访问授权", "shield"],
	mcp: ["管理 MCP 服务", "devices"],
	ssh: ["管理 SSH 连接", "remote"],
	security: ["安全扫描", "shield"],
	commit: ["提交本次代理的改动", "branch"],
	browser: ["切换浏览器显示模式", "monitor"],
	perf: ["查看性能报告", "activity"],
	memory: ["管理记忆", "brain"],
};

const origins = {
	skill: "技能",
	extension: "扩展",
	file: "文件命令",
	custom: "自定义",
	mcp_prompt: "MCP 提示词",
};

const childTitles: Record<string, Record<string, string>> = {
	plugins: { list: "查看已安装的插件", enable: "启用插件", disable: "停用插件" },
	jobs: { full: "显示完整命令行", kill: "取消后台任务" },
	todo: {
		export: "导出为 Markdown 文件",
		import: "从 Markdown 文件替换待办列表",
		append: "添加任务",
		start: "标为进行中",
		done: "标为完成",
		drop: "标为放弃",
		rm: "移除任务或阶段",
	},
	session: { info: "查看会话详情", pin: "固定当前提供方的账号", unpin: "恢复自动选择账号" },
};

export function commandOrigin(command: DesktopCommand) {
	return command.source === "builtin" || command.source === "desktop" ? undefined : origins[command.source];
}

export function commandTitle(item: CommandOption): string {
	if ("label" in item && item.label) return item.label;
	if ("source" in item && !commandOrigin(item)) {
		if (item.source === "desktop" && item.description) return item.description;
		const title = titles[item.name];
		if (title) return title[0];
	}
	return item.description || "";
}

export function commandIcon(item: CommandOption): IconName {
	if (!("source" in item)) return "chevron-right";
	if (commandOrigin(item)) return item.source === "extension" ? "wrench" : "file-markdown";
	return titles[item.name]?.[1] ?? "command";
}

export function isSessionPicker(command: DesktopCommand) {
	return command.name === "resume" && !commandOrigin(command);
}

/** Only ordinary messages and unambiguous file paths bypass the slash-command guard. */
export function slashInput(commands: readonly DesktopCommand[], text: string, running = false) {
	if (!text.trimStart().startsWith("/")) return;
	const parsed = parseCommand(text, commands);
	const command = parsed && findCommand(commands, parsed.name);
	if (parsed && !command && isAbsolutePathInput(text)) return;
	const args = parsed?.args ?? "";
	return { command, name: parsed?.name, args, blocked: command && commandBlockReason(command, args, running) };
}

const quick = ["model", "effort", "new", "resume", "project", "files", "usage", "stats", "compact", "fast"];

/** Exact names/aliases first. A description match must never outrank a command the user finished typing. */
export function searchCommands<T extends CommandOption>(items: readonly T[], query: string): T[] {
	const term = query.trim().toLowerCase();
	const words = term.split(/\s+/u);
	const matches: { item: T; rank: number }[] = [];
	for (const item of items) {
		const root = "source" in item;
		const origin = root ? commandOrigin(item) : undefined;
		let rank = 0;
		if (!term) {
			const order = root && !origin ? quick.indexOf(item.name) : -1;
			rank = order < 0 ? quick.length : order;
		} else {
			const names = [item.name, ...(root ? (item.aliases ?? []) : [])].map(name => name.toLowerCase());
			if (names.includes(term)) rank = 0;
			else if (names.some(name => name.startsWith(term))) rank = 1;
			else if (names.some(name => name.includes(term))) rank = 2;
			else {
				const title = root && !origin ? titles[item.name]?.[0] : commandTitle(item);
				const text = [...names, origin, title, item.description].join(" ").toLowerCase();
				if (!words.every(word => text.includes(word))) continue;
				rank = 3;
			}
		}
		if (root && item.disabled && (!term || rank !== 0)) rank += quick.length + 1;
		matches.push({ item, rank });
	}
	return matches.sort((a, b) => a.rank - b.rank).map(match => match.item);
}

/** Once an argument follows the verb, don't complete over it or steal the editor's arrow keys. */
export function commandArguments(command: DesktopCommand, args: string) {
	const children = command.subcommands ?? [];
	const term = args.trimStart();
	if (isSessionPicker(command)) {
		return { current: undefined, options: searchCommands(children, term), hint: "搜索会话标题或项目" };
	}
	const labels = !commandOrigin(command) && childTitles[command.name];
	const choices = labels ? children.map(item => ({ ...item, label: labels[item.name] })) : children;
	const verb = term.split(/\s/u, 1)[0]?.toLowerCase();
	const current = choices.find(item => item.name.toLowerCase() === verb);
	const options = /\s/u.test(term) ? [] : searchCommands(choices, term);
	const hint = current ? current.usage : command.input?.hint;
	const missing = current?.usage?.startsWith("<") && term.trimEnd().toLowerCase() === verb;
	return { current, options, missing, hint: hint === "arguments" ? "参数" : hint };
}

/** Keep editor completion lexical. An argument, path or pasted block is not a command-name query. */
export function inlineSuggestions(
	commands: readonly DesktopCommand[],
	draft: string,
	input = slashInput(commands, draft),
) {
	if (!draft.startsWith("/") || /[\r\n]/u.test(draft)) return;
	if (!input || input.blocked) return;
	const { command, name } = input;
	// Use the parser's verb boundary for either a space or a colon. Keep trailing
	// spaces for subcommand completion, even though dispatch trims the arguments.
	if (draft === "/" || (name && draft.length === name.length + 1)) {
		if (!command && draft.slice(1).includes("/")) return;
		const options = searchCommands(commands, draft.slice(1));
		if (options.length) return { options, selectFirst: true };
	} else if (command && name) {
		const args = draft.slice(name.length + 2);
		const { current, options, hint, missing } = commandArguments(command, args);
		// Resuming needs an explicit, ID-backed selection; don't complete private IDs into the editor.
		return {
			options: isSessionPicker(command) || command.disabled ? [] : options,
			selectFirst: !!args.trim() && !current,
			parent: command,
			current,
			hint,
			missing,
		};
	}
}
