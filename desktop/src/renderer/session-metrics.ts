import { sessionSpend, spendSinceFork } from "../../../packages/coding-agent/src/session/session-spend";
import type { StatusQuota } from "../../../packages/coding-agent/src/ui/status/facts";
import type { SessionSnapshot } from "./session";

export interface SessionMetrics {
	context?: { used: number; limit: number; percent: number; compactAt?: number };
	total?: number;
	cost?: number;
	activeMs?: number;
	fullPower?: number;
	speed?: number;
}

export function sessionMetrics(snapshot: SessionSnapshot): SessionMetrics {
	const facts =
		snapshot.kind === "local" && snapshot.desktopStatus.available ? snapshot.desktopStatus.facts : undefined;
	const local = snapshot.kind === "local" ? snapshot.state : undefined;
	const remote = snapshot.kind === "remote" ? snapshot.status : undefined;
	const usage = facts?.usage;
	const metrics: SessionMetrics = { activeMs: facts?.activeMs ?? remote?.timeSpentMs };
	if (usage) {
		metrics.total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		const spend = spendSinceFork(
			sessionSpend(usage.cost, usage.subagentCost ?? 0, facts.subagentTreeCost ?? 0),
			facts.forkBaseline,
		);
		metrics.cost = spend.own + spend.subagents;
	} else if (remote) {
		const counts = [remote.inputTokens, remote.outputTokens, remote.cacheRead, remote.cacheWrite];
		if (counts.some(value => value !== undefined))
			metrics.total = counts.reduce<number>((sum, value) => sum + (value ?? 0), 0);
		metrics.cost = remote.sessionCost ?? remote.cost;
	}
	const used = facts?.context.tokens ?? local?.contextUsage?.tokens ?? remote?.contextUsed;
	const limit = facts?.context.window ?? local?.contextUsage?.contextWindow ?? remote?.contextLimit;
	// A null snapshot means occupancy isn't known yet (for example just after compaction).
	if (used != null && limit && limit > 0 && facts?.context.percent !== null) {
		metrics.context = {
			used,
			limit,
			percent: Math.round((used / limit) * 100),
			compactAt: facts?.autoCompact ? facts.compaction?.thresholdPercent : undefined,
		};
	}
	const speed = facts?.tokensPerSecond ?? local?.tokensPerSecond ?? remote?.tokenRate;
	if (speed != null && speed > 0 && ((local?.isStreaming && !local.isCompacting) || remote?.state === "working"))
		metrics.speed = Math.round(speed);
	const anomaly = facts?.fingerprintSignalRate ?? remote?.modelDialRate;
	if (anomaly != null) metrics.fullPower = Math.round((1 - anomaly) * 100);
	return metrics;
}

export function quotaWindows(quota: StatusQuota) {
	const windows = [];
	for (const [label, window] of [
		["5h", quota.fiveHour],
		["1d", quota.daily],
		["7d", quota.sevenDay],
		["月", quota.monthly],
	] as const) {
		if (!window) continue;
		const minutes = "resetMinutes" in window ? window.resetMinutes : undefined;
		const hours = "resetHours" in window ? window.resetHours : undefined;
		const reset = minutes != null ? `${minutes} 分钟后重置` : hours != null ? `${hours} 小时后重置` : undefined;
		windows.push({ label, percent: Math.round(window.percent), reset });
	}
	return windows;
}

export function workDuration(ms: number) {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds} 秒`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
	return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}
