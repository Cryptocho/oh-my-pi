import type { RpcAvailableSlashCommand } from "../../../../packages/coding-agent/src/modes/rpc/rpc-types";

export type DesktopCommand = Omit<RpcAvailableSlashCommand, "source"> & {
	source: RpcAvailableSlashCommand["source"] | "desktop";
	disabled?: string;
	confirm?: string;
	/** Select this action without requiring command arguments. */
	direct?: boolean;
};

export interface CommandDeckProps {
	commands: readonly DesktopCommand[];
	running?: boolean;
	onRun: (name: string, args: string, confirmed?: boolean) => Promise<void>;
	onClose: () => void;
}

export interface DesktopCommandAvailability {
	sessionKind?: "local" | "remote";
	connected?: boolean;
	readOnly?: boolean;
	running?: boolean;
	fastModeEnabled?: boolean;
	fastModeSupported?: boolean;
	slowModeSupported?: boolean;
	modelsAvailable?: boolean;
	effortsAvailable?: boolean;
	hasAssistantMessage?: boolean;
	hasProject?: boolean;
	recentSessions?: readonly { id: string; title: string; project?: string }[];
}

const SESSION_DELETE_BLOCK_REASON = "桌面端无法安全同步 /session delete 造成的会话身份切换，请在 CLI 中运行。";
const SESSION_MOVE_BLOCK_REASON =
	"桌面端不能安全同步会话工作目录与项目文件映射；请用「打开项目目录」切换，或在 CLI 中运行。";
const SHARE_CONFIRMATION =
	"将把加密会话快照上传到配置的分享服务或 GitHub Secret Gist，并生成含解密密钥的访问链接。仅在确认内容可外发后继续。";

const DESKTOP_COMMANDS: readonly DesktopCommand[] = [
	{ name: "new", description: "新建本机会话", source: "desktop", direct: true },
	{
		name: "resume",
		description: "从最近会话中选择并继续",
		input: { hint: "选择最近会话" },
		source: "desktop",
		direct: false,
	},
	{ name: "settings", description: "打开设置", source: "desktop", direct: true },
	{ name: "usage", description: "打开模型用量", source: "desktop", direct: true },
	{ name: "stats", description: "打开统计", source: "desktop", direct: true },
	{ name: "project", description: "打开项目目录", source: "desktop", direct: true },
	{ name: "instances", description: "查看远程实例", source: "desktop", direct: true },
	{ name: "files", description: "打开当前项目文件", source: "desktop", direct: true },
	{ name: "model", description: "选择模型", source: "desktop", direct: true },
	{ name: "effort", description: "选择思考强度", source: "desktop", direct: true },
	{
		name: "clear",
		description: "清空当前会话上下文",
		confirm: "这会清空当前上下文并开始新一段会话，无法撤销。",
		source: "desktop",
		direct: true,
	},
	{ name: "compact", description: "压缩当前上下文", input: { hint: "可选压缩指令" }, source: "desktop" },
	{ name: "fast", description: "切换快速模式", source: "desktop", direct: true },
	{ name: "slow", description: "切换慢速模式", source: "desktop", direct: true },
	{
		name: "goal",
		description: "查看或管理当前目标",
		input: { hint: "get | create <objective> | resume | pause" },
		subcommands: [
			{ name: "get", description: "查看当前目标" },
			{ name: "create", description: "创建目标", usage: "<objective>" },
			{ name: "resume", description: "恢复目标" },
			{ name: "pause", description: "暂停目标" },
		],
		source: "desktop",
	},
	{ name: "stop", description: "停止当前生成", source: "desktop", direct: true },
	{ name: "copy", description: "复制最近一条助手回复", source: "desktop", direct: true },
	{
		name: "globalfast",
		description: "切换所有会话的快速模式",
		input: { hint: "[on|off|toggle]" },
		subcommands: [
			{ name: "on", description: "启用" },
			{ name: "off", description: "关闭" },
			{ name: "toggle", description: "切换" },
		],
		source: "desktop",
	},
];

const REMOTE_COMMANDS = new Set([
	"new",
	"resume",
	"settings",
	"usage",
	"stats",
	"project",
	"instances",
	"model",
	"effort",
	"stop",
	"globalfast",
]);

const COMMAND_DISABLE_REASONS: Partial<
	Record<string, (availability: DesktopCommandAvailability) => string | undefined>
> = {
	model: availability =>
		sessionCommandDisabled(availability, true) ??
		(availability.modelsAvailable !== true ? "当前会话没有可用模型" : undefined),
	effort: availability =>
		sessionCommandDisabled(availability, true) ??
		(availability.effortsAvailable !== true ? "当前模型没有可选思考强度" : undefined),
	resume: availability =>
		availability.recentSessions === undefined || availability.recentSessions.length === 0
			? "没有可继续的最近会话"
			: undefined,
	files: availability => (availability.hasProject !== true ? "当前会话没有本机项目" : undefined),
	copy: availability =>
		sessionCommandDisabled(availability) ??
		(availability.hasAssistantMessage !== true ? "尚无可复制的助手回复" : undefined),
	stop: availability =>
		sessionCommandDisabled(availability, true) ??
		(availability.running !== true ? "当前没有正在运行的生成" : undefined),
	globalfast: availability => sessionCommandDisabled(availability, true),
	clear: sessionCommandDisabled,
	compact: availability =>
		sessionCommandDisabled(availability) ?? (availability.running ? "请等待当前生成结束后再压缩上下文。" : undefined),
	fast: availability =>
		sessionCommandDisabled(availability) ??
		(availability.fastModeSupported === false && availability.fastModeEnabled !== true
			? "当前模型不支持快速模式"
			: undefined),
	slow: availability =>
		sessionCommandDisabled(availability) ??
		(availability.slowModeSupported !== true ? "当前模型不支持慢速模式" : undefined),
	goal: sessionCommandDisabled,
};

function sessionCommandDisabled(availability: DesktopCommandAvailability, allowRemote = false): string | undefined {
	if (!availability.sessionKind || (availability.sessionKind === "remote" && !allowRemote))
		return "需要已连接的本机会话";
	if (availability.connected !== true) return "会话连接已断开";
	if (availability.readOnly) return "当前会话为只读";
	return undefined;
}

function normalizedName(value: string): string {
	return value.trim().toLowerCase();
}

function mergeAliases(...groups: (readonly string[] | undefined)[]): string[] | undefined {
	const seen = new Set<string>();
	const aliases: string[] = [];
	for (const group of groups) {
		for (const alias of group ?? []) {
			const normalized = normalizedName(alias);
			if (!normalized || seen.has(normalized)) continue;
			seen.add(normalized);
			aliases.push(alias);
		}
	}
	return aliases.length ? aliases : undefined;
}

/**
 * Builds the catalog from the current session's RPC snapshot every time. The RPC list
 * owns dynamic skill, extension, custom, MCP, file, and callable builtin entries.
 */
export function buildCommandCatalog(
	rpcCommands: readonly RpcAvailableSlashCommand[],
	availability: DesktopCommandAvailability = {},
): DesktopCommand[] {
	const desktopCommands =
		availability.sessionKind === "remote"
			? DESKTOP_COMMANDS.filter(command => REMOTE_COMMANDS.has(normalizedName(command.name)))
			: DESKTOP_COMMANDS;
	const rpcByName = new Map(rpcCommands.map(command => [normalizedName(command.name), command]));
	const result: DesktopCommand[] = [];
	const names = new Set<string>();
	const aliases = new Set<string>();

	for (const desktopCommand of desktopCommands) {
		const name = normalizedName(desktopCommand.name);
		const rpcCommand = rpcByName.get(name);
		const recentSessions =
			name === "resume" && availability.recentSessions
				? uniqueRecentSessions(availability.recentSessions)
				: undefined;
		const reason =
			name === "resume" && recentSessions
				? recentSessions.length === 0
					? "没有可继续的最近会话"
					: undefined
				: COMMAND_DISABLE_REASONS[name]?.(availability);
		const merged: DesktopCommand = {
			...rpcCommand,
			...desktopCommand,
			aliases: mergeAliases(rpcCommand?.aliases, desktopCommand.aliases),
			subcommands:
				recentSessions?.map(session => ({
					name: session.id,
					description: [session.title, session.project].filter(Boolean).join(" · "),
				})) ?? (desktopCommand.direct ? undefined : (rpcCommand?.subcommands ?? desktopCommand.subcommands)),
			input: desktopCommand.direct ? undefined : (desktopCommand.input ?? rpcCommand?.input),
			...(name === "globalfast" && availability.sessionKind === "remote"
				? { description: "切换远端电脑的所有会话快速模式" }
				: {}),
			...(reason ? { disabled: reason } : {}),
		};
		result.push(merged);
		names.add(name);
		for (const alias of merged.aliases ?? []) aliases.add(normalizedName(alias));
	}

	for (const command of availability.sessionKind === "remote" ? [] : rpcCommands) {
		const name = normalizedName(command.name);
		if (!name || names.has(name) || aliases.has(name)) continue;
		const commandAliases = (command.aliases ?? []).filter(alias => {
			const normalized = normalizedName(alias);
			return normalized !== name && !names.has(normalized) && !aliases.has(normalized);
		});
		const desktopCommand = toDesktopRpcCommand(command, commandAliases);
		const blocked = commandBlockReason(desktopCommand, "", availability.running);
		result.push({
			...desktopCommand,
			...(blocked ? { disabled: blocked } : {}),
		});
		names.add(name);
		for (const alias of commandAliases) aliases.add(normalizedName(alias));
	}

	return result;
}

function toDesktopRpcCommand(command: RpcAvailableSlashCommand, aliases: string[]): DesktopCommand {
	const name = normalizedName(command.name);
	if (name === "session") {
		return {
			...command,
			aliases: aliases.length ? aliases : undefined,
			input: { hint: "[info|pin [account]|unpin]" },
			subcommands: command.subcommands?.filter(subcommand => normalizedName(subcommand.name) !== "delete"),
		};
	}
	return {
		...command,
		aliases: aliases.length ? aliases : undefined,
		...(name === "share" ? { confirm: SHARE_CONFIRMATION } : {}),
	};
}

function uniqueRecentSessions(
	sessions: readonly { id: string; title: string; project?: string }[],
): { id: string; title: string; project?: string }[] {
	const seen = new Set<string>();
	return sessions.filter(session => {
		if (!session.id || seen.has(session.id)) return false;
		seen.add(session.id);
		return true;
	});
}

export function findCommand(commands: readonly DesktopCommand[], name: string): DesktopCommand | undefined {
	const query = normalizedName(name);
	if (!query) return undefined;
	return (
		commands.find(command => normalizedName(command.name) === query) ??
		commands.find(command => command.aliases?.some(alias => normalizedName(alias) === query))
	);
}

/** Parses exact command names first, then a colon argument for a known command. */
export function parseCommand(
	text: string,
	commands: readonly DesktopCommand[],
): { name: string; args: string } | undefined {
	const value = text.trim();
	if (!value.startsWith("/")) return undefined;
	const body = value.slice(1);
	const separator = body.search(/\s/);
	const token = body.slice(0, separator < 0 ? undefined : separator);
	if (!token) return undefined;
	const trailingArgs = separator < 0 ? "" : body.slice(separator + 1).trim();
	if (findCommand(commands, token)) return { name: token, args: trailingArgs };
	const colon = token.indexOf(":");
	const baseName = colon < 0 ? "" : token.slice(0, colon);
	if (baseName && findCommand(commands, baseName)) {
		return {
			name: baseName,
			args: [token.slice(colon + 1), trailingArgs].filter(Boolean).join(" "),
		};
	}
	return {
		name: token,
		args: trailingArgs,
	};
}

export function commandBlockReason(command: DesktopCommand, args: string, running = false): string | undefined {
	const name = normalizedName(command.name);
	if (name === "move" || name === "wt") return SESSION_MOVE_BLOCK_REASON;
	const subcommand = args.trimStart().split(/\s/u, 1)[0]?.toLowerCase();
	if (name === "session" && subcommand === "delete") return SESSION_DELETE_BLOCK_REASON;
	if (!running) return undefined;
	if (["skill", "extension", "custom", "mcp_prompt", "file"].includes(command.source))
		return "该动态命令可能发起新的模型回合，请等待当前生成结束。";
	if (name === "commit" || name === "ratchet" || name === "retry")
		return "该命令会发起新的模型回合，请等待当前生成结束。";
	if (name === "compact") return "请等待当前生成结束后再压缩上下文。";
	if (name === "plan" && args.trim() && subcommand !== "on" && subcommand !== "off")
		return "计划任务会发起新的模型回合，请等待当前生成结束。";
	if (name === "security" && subcommand === "validate") return "安全验证会发起新的模型回合，请等待当前生成结束。";
	if (name === "goal" && (subcommand === "create" || subcommand === "resume"))
		return "Goal 会向当前会话发送引导，请等待当前生成结束。";
	return undefined;
}

/** Distinguishes common absolute file/path references from bare unknown slash verbs. */
export function isAbsolutePathInput(text: string): boolean {
	const value = text.trim();
	if (!value.startsWith("/") || value.startsWith("//")) return false;
	const path = value.split(/\s/u, 1)[0]!;
	const segments = path.split("/").filter(Boolean);
	const lastSlash = path.lastIndexOf("/");
	const colon = path.indexOf(":");
	const lineNumberSuffix = /:\d+(?::\d+)?$/u.test(path);
	if (colon >= 0 && (colon < lastSlash || !lineNumberSuffix)) return false;
	if (segments.length > 1) return true;
	const finalSegment = segments[0] ?? "";
	return /\.[a-z0-9][a-z0-9._-]*$/iu.test(finalSegment) || lineNumberSuffix;
}
