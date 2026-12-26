import type { RpcSubagentSnapshot } from "../../../packages/coding-agent/src/modes/rpc/rpc-types";
import type { SessionSnapshot } from "./session";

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
