import type { RpcSubagentSnapshot } from "../../../packages/coding-agent/src/modes/rpc/rpc-types";
import type { Model } from "@oh-my-pi/pi-ai";
import type { SessionSnapshot } from "./session";
import type { ActivityView } from "./Activity";
import type { SessionMetrics } from "./session-metrics";

export type WorkPhase = "working" | "tool" | "background" | "compacting" | "waiting" | "idle" | "offline";

export function workPhase(snapshot: SessionSnapshot | null, connected: boolean): WorkPhase {
	if (!connected) return "offline";
	if (!snapshot) return "idle";
	if (snapshot.asks.length) return "waiting";
	if (snapshot.kind === "remote") {
		if (snapshot.status.state === "working") return "working";
		return snapshot.agents.some(agent => agent.status === "running") ? "background" : "idle";
	}
	const { state, activeTools, subagents } = snapshot;
	if (state.isCompacting) return "compacting";
	if (activeTools?.length) return activeTools.every(tool => tool.name === "wait") ? "background" : "tool";
	if (state.isStreaming) return "working";
	if (subagents.some(agent => agent.status === "running") || state.hasPendingAsyncWork) return "background";
	return state.isSettled === false ? "working" : "idle";
}

export function isLive(phase: WorkPhase) {
	return phase === "working" || phase === "tool" || phase === "background" || phase === "compacting";
}

export const workLabels: Record<WorkPhase, string> = {
	working: "工作中",
	tool: "执行工具",
	background: "等待后台任务",
	compacting: "压缩上下文",
	waiting: "等待回答",
	idle: "空闲",
	offline: "未连接",
};

export function agentStep(progress: RpcSubagentSnapshot["progress"]) {
	if (!progress) return undefined;
	if (progress.retryState) return `等待重试 · ${progress.retryState.attempt}/${progress.retryState.maxAttempts}`;
	if (progress.currentTool)
		return [progress.currentTool === "wait" ? "等待后台任务" : progress.currentTool, progress.currentToolIntent]
			.filter(Boolean)
			.join(" · ");
	const stream = progress.streaming;
	// The call intent can arrive one token at a time. Use the execution intent once available.
	if (stream?.kind === "call") return `准备调用 ${stream.tool}`;
	if (stream?.kind === "thinking") return "正在思考";
	if (stream?.kind === "text") return "正在生成";
	return progress.stage ?? progress.lastIntent;
}

/** Match the serving identity, never the requested role, display name, or a bare provider-independent id. */
export function agentModel(
	models: readonly Pick<Model, "provider" | "id" | "int">[],
	progress: RpcSubagentSnapshot["progress"],
) {
	const model = progress?.resolvedModelIdentity ?? progress?.resolvedModel;
	if (!model) return {};
	const exact = (identity: string) => models.find(row => `${row.provider}/${row.id}` === identity);
	let match = exact(model);
	const effort = progress?.resolvedThinkingLevel;
	if (!match && !progress?.resolvedModelIdentity && effort && model.endsWith(`:${effort}`))
		match = exact(model.slice(0, -effort.length - 1));
	// Same finite, rounded metric as the CLI model browser, without importing its TUI runtime.
	const score = match?.int;
	const intelligence = score != null && Number.isFinite(score) ? Math.round(score) : undefined;
	return { model: match ? `${match.provider}/${match.id}` : model, intelligence };
}

export interface WorkFrame {
	view?: ActivityView;
	context?: SessionMetrics["context"];
	compacting: boolean;
	compactions: number;
}

interface Feedback {
	target: "agent" | "goal" | "todo" | "context";
	agent?: string;
	event:
		| "spawn"
		| "generate"
		| "create"
		| "resume"
		| "update"
		| "step"
		| "complete"
		| "paused"
		| "budget-limited"
		| "dropped"
		| "aborted"
		| "failed"
		| "grow"
		| "compact"
		| "compacted";
}

/** Compare meaningful edges, not snapshot object identity or transient visibility of a popover. */
export function workChanges(before: WorkFrame, after: WorkFrame) {
	const changes: Feedback[] = [];
	const { view, context } = after;
	const old = before.view;
	const priorAgents = new Map(old?.agents.map(line => [line.id, line]));
	for (const line of view?.agents ?? []) {
		const previous = priorAgents.get(line.id);
		if (line.status === "running") {
			if (previous?.status !== "running") changes.push({ target: "agent", agent: line.id, event: "spawn" });
			else if (line.progress?.streaming?.kind === "text" && previous.progress?.streaming?.kind !== "text")
				changes.push({ target: "agent", agent: line.id, event: "generate" });
		} else if (
			line.status !== previous?.status &&
			(line.status === "completed" || line.status === "aborted" || line.status === "failed")
		) {
			changes.push({
				target: "agent",
				agent: line.id,
				event: line.status === "completed" ? "complete" : line.status,
			});
		}
	}
	const goal = view?.goal;
	if (goal && (goal.id !== old?.goal?.id || goal.status !== old.goal.status)) {
		changes.push({
			target: "goal",
			event: goal.status === "active" ? (goal.id === old?.goal?.id ? "resume" : "create") : goal.status,
		});
	}
	if (view?.total) {
		if (!old?.total) changes.push({ target: "todo", event: "create" });
		else if (view.done > old.done)
			changes.push({ target: "todo", event: view.done === view.total ? "complete" : "step" });
		else if (
			view.total !== old.total ||
			view.done !== old.done ||
			view.active?.name !== old.active?.name ||
			view.next?.content !== old.next?.content ||
			view.next?.status !== old.next?.status
		)
			changes.push({ target: "todo", event: "update" });
	}
	if (after.compactions > before.compactions) changes.push({ target: "context", event: "compacted" });
	else if (after.compacting && !before.compacting) changes.push({ target: "context", event: "compact" });
	else if (
		context &&
		before.context &&
		context.limit === before.context.limit &&
		context.percent > before.context.percent
	)
		changes.push({ target: "context", event: "grow" });
	return changes;
}
