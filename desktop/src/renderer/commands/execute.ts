import type { Model } from "@oh-my-pi/pi-ai";
import type { RpcGoalResult } from "../../../../packages/coding-agent/src/modes/rpc/rpc-goal";
import type { AppRoute, SessionCommandAPI, SessionDescriptor, SessionSnapshot } from "../session";
import { commandBlockReason, findCommand, type DesktopCommand } from "./catalog";

type ThinkingChoice = Parameters<SessionCommandAPI["setThinkingLevel"]>[0];

export interface DesktopCommandExecutionContext {
	catalog: readonly DesktopCommand[];
	commands?: Pick<
		SessionCommandAPI,
		| "abort"
		| "runCommand"
		| "setModel"
		| "setThinkingLevel"
		| "clearContext"
		| "setFastMode"
		| "setSlowMode"
		| "getLastAssistantText"
		| "goal"
	>;
	snapshot: SessionSnapshot | null;
	recentSessions: readonly SessionDescriptor[];
	onRouteChange(route: AppRoute): void;
	confirmed?: boolean;
	onNewSession(): void | Promise<void>;
	onOpenDirectory(): void | Promise<void>;
	onOpenSession(descriptor: SessionDescriptor): void | Promise<void>;
	onOpenPicker?(picker: "model" | "effort"): void;
	report(message: string): void;
	writeClipboard(text: string): Promise<void>;
}

function requireSession(context: DesktopCommandExecutionContext) {
	if (!context.commands || !context.snapshot) throw new Error("当前没有可操作的活动会话。");
	return { commands: context.commands, snapshot: context.snapshot };
}

function requireCommands(context: DesktopCommandExecutionContext) {
	if (!context.commands) throw new Error("当前没有可操作的活动会话。");
	return context.commands;
}

function localSessionBusy(snapshot: SessionSnapshot | null): boolean {
	return (
		snapshot?.kind === "local" &&
		(snapshot.state.isStreaming || snapshot.state.isCompacting || snapshot.state.isSettled === false)
	);
}

function parseEnabled(args: string, current: boolean): boolean {
	const value = args.trim().toLowerCase();
	if (!value || value === "toggle") return !current;
	if (value === "on") return true;
	if (value === "off") return false;
	throw new Error("用法：/[fast|slow] [on|off|toggle]");
}

function rejectArguments(name: string, args: string): void {
	if (args.trim()) throw new Error(`/${name} 不接受参数。`);
}

function parseGoalCommand(args: string): { op: "get" | "create" | "resume" | "pause"; objective?: string } {
	const value = args.trim();
	if (!value) return { op: "get" };
	const separator = value.search(/\s/u);
	const verb = (separator < 0 ? value : value.slice(0, separator)).toLowerCase();
	const rest = separator < 0 ? "" : value.slice(separator + 1).trim();
	if (verb === "create") {
		if (!rest) throw new Error("用法：/goal create <目标>");
		return { op: "create", objective: rest };
	}
	if (verb === "get" || verb === "resume" || verb === "pause") {
		if (rest) throw new Error(`/goal ${verb} 不接受额外参数。`);
		return { op: verb };
	}
	throw new Error("用法：/goal [get|create <目标>|resume|pause]");
}

function modelMatch(snapshot: SessionSnapshot, selector: string): Pick<Model, "provider" | "id"> | undefined {
	if (snapshot.kind === "local") {
		const query = selector.toLowerCase();
		const exact = snapshot.models.find(model => `${model.provider}/${model.id}`.toLowerCase() === query);
		if (exact) return { provider: exact.provider, id: exact.id };
		const matches = snapshot.models.filter(
			model => model.id.toLowerCase() === query || model.name.toLowerCase() === query,
		);
		if (matches.length !== 1) return undefined;
		return { provider: matches[0]!.provider, id: matches[0]!.id };
	}
	const query = selector.toLowerCase();
	const models = snapshot.models ?? [];
	const exact = models.find(model => model.toLowerCase() === query);
	const matches = exact
		? [exact]
		: models.filter(model => {
				const slash = model.indexOf("/");
				return slash >= 0 && model.slice(slash + 1).toLowerCase() === query;
			});
	if (matches.length !== 1) return undefined;
	const selected = matches[0]!;
	const slash = selected.indexOf("/");
	if (slash < 0) return undefined;
	return {
		provider: selected.slice(0, slash),
		id: selected.slice(slash + 1),
	};
}

function formatGoal(result: RpcGoalResult): string {
	if (!result.goal) return "当前没有活动目标。";
	const goal = result.goal;
	const budget = goal.tokenBudget === undefined ? "未设置" : goal.tokenBudget.toLocaleString();
	return `目标：${goal.objective}\n状态：${goal.status}\nToken 预算：${budget}\n已用：${goal.tokensUsed.toLocaleString()}`;
}

/** Validates and executes one current-catalog command through its real desktop or session API. */
export async function runDesktopCommand(
	name: string,
	args: string,
	context: DesktopCommandExecutionContext,
): Promise<void> {
	const selected = findCommand(context.catalog, name);
	if (!selected) throw new Error(`命令 /${name} 已不可用；请重新打开命令面板。`);
	if (selected.disabled) throw new Error(selected.disabled);
	const commandName = selected.name.toLowerCase();
	const value = args.trim();
	const blocked = commandBlockReason(selected, args, localSessionBusy(context.snapshot));
	if (blocked) throw new Error(blocked);
	if (selected.confirm && !context.confirmed) throw new Error(`请先确认：${selected.confirm}`);

	switch (commandName) {
		case "new":
			if (value) throw new Error("/new 不接受参数。");
			await context.onNewSession();
			context.onRouteChange({ kind: "chat" });
			return;
		case "resume": {
			const recent = context.recentSessions.find(session => session.id === value);
			if (!recent) throw new Error("所选最近会话已不可用，请重新打开命令面板。");
			await context.onOpenSession(recent);
			context.onRouteChange({ kind: "chat" });
			return;
		}
		case "settings":
			rejectArguments(commandName, value);
			context.onRouteChange({ kind: "settings" });
			return;
		case "usage":
			rejectArguments(commandName, value);
			context.onRouteChange({ kind: "usage" });
			return;
		case "stats":
			rejectArguments(commandName, value);
			context.onRouteChange({ kind: "statistics" });
			return;
		case "project":
			rejectArguments(commandName, value);
			await context.onOpenDirectory();
			return;
		case "instances":
			rejectArguments(commandName, value);
			context.onRouteChange({ kind: "instances" });
			return;
		case "files":
			rejectArguments(commandName, value);
			context.onRouteChange({ kind: "files" });
			return;
		case "model": {
			const { commands, snapshot } = requireSession(context);
			if (!value) {
				if (!context.onOpenPicker) throw new Error("模型选择器当前不可用。");
				context.onOpenPicker("model");
				return;
			}
			const model = modelMatch(snapshot, value);
			if (model) {
				await commands.setModel(model.provider, model.id);
				context.report(`当前模型：${model.provider}/${model.id}`);
				return;
			}
			if (snapshot.kind === "local") {
				await commands.runCommand("model", value);
				return;
			}
			throw new Error("远程模型选择器没有匹配此模型；请使用提供方/模型名。");
		}
		case "effort": {
			const { commands, snapshot } = requireSession(context);
			if (!value) {
				if (!context.onOpenPicker) throw new Error("思考强度选择器当前不可用。");
				context.onOpenPicker("effort");
				return;
			}
			const choices =
				snapshot.kind === "local"
					? [
							...(snapshot.state.thinkingLevels ?? snapshot.thinkingLevels),
							...(snapshot.state.configuredThinkingLevel ? [snapshot.state.configuredThinkingLevel] : []),
						]
					: [...(snapshot.efforts ?? []), ...(snapshot.status.effort ? [snapshot.status.effort] : [])];
			const requested = value.toLowerCase();
			const level = choices.find(candidate => candidate === requested);
			if (!level) throw new Error("当前模型不支持此思考强度。");
			if (snapshot.kind === "remote" && level === "inherit") throw new Error("远程会话不支持继承思考强度。");
			await commands.setThinkingLevel(level as ThinkingChoice);
			context.report(`思考强度已设为 ${level}。`);
			return;
		}
		case "clear": {
			if (value) throw new Error("/clear 不接受参数。");
			const { commands } = requireSession(context);
			if (!commands.clearContext) throw new Error("当前会话不支持清空上下文。");
			const droppedCount = await commands.clearContext();
			context.report(`上下文已清空，移除了 ${droppedCount} 条消息。`);
			return;
		}
		case "fast":
		case "slow": {
			const { commands, snapshot } = requireSession(context);
			if (snapshot.kind !== "local") throw new Error(`/${commandName} 仅支持本机会话。`);
			const setMode = commandName === "fast" ? commands.setFastMode : commands.setSlowMode;
			if (!setMode) throw new Error(`当前会话不支持 /${commandName}。`);
			const enabled = parseEnabled(
				value,
				commandName === "fast" ? snapshot.state.fastModeEnabled : snapshot.state.slowModeEnabled,
			);
			const applied = await setMode(enabled);
			context.report(`${commandName === "fast" ? "快速" : "慢速"}模式已${applied ? "开启" : "关闭"}。`);
			return;
		}
		case "goal": {
			const { commands, snapshot } = requireSession(context);
			if (snapshot.kind !== "local" || !commands.goal) throw new Error("当前会话不支持 Goal 操作。");
			const result = await commands.goal(parseGoalCommand(value));
			context.report(formatGoal(result));
			return;
		}
		case "stop": {
			rejectArguments(commandName, value);
			const { commands } = requireSession(context);
			await commands.abort();
			context.report("已发送停止请求。");
			return;
		}
		case "copy": {
			rejectArguments(commandName, value);
			const { commands, snapshot } = requireSession(context);
			if (snapshot.kind !== "local" || !commands.getLastAssistantText)
				throw new Error("当前会话无法读取最近的助手回复。");
			const text = await commands.getLastAssistantText();
			if (!text) throw new Error("最近没有可复制的助手回复。");
			await context.writeClipboard(text);
			context.report("已复制最近一条助手回复。");
			return;
		}
		case "globalfast": {
			const commands = requireCommands(context);
			context.report(await commands.runCommand("globalfast", value));
			return;
		}
		default: {
			const { commands } = requireSession(context);
			await commands.runCommand(selected.name, value);
		}
	}
}
