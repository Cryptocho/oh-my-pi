import { sessionSpend, spendSinceFork } from "../../../packages/coding-agent/src/session/session-spend";
import { Icon, type IconName } from "./Icon";
import { formatCompactCount, formatCost } from "./panels/format";
import type { SessionSnapshot } from "./session";

interface Metric {
	icon: IconName;
	label: string;
	value: string;
	detail?: string;
	secondary?: boolean;
}

function collectMetrics(snapshot: SessionSnapshot) {
	const facts =
		snapshot.kind === "local" && snapshot.desktopStatus.available ? snapshot.desktopStatus.facts : undefined;
	const local = snapshot.kind === "local" ? snapshot.state : undefined;
	const remote = snapshot.kind === "remote" ? snapshot.status : undefined;
	const metrics: Metric[] = [];
	const usage = facts?.usage;
	if (usage || remote?.inputTokens !== undefined) {
		const total = usage
			? usage.input + usage.output + usage.cacheRead + usage.cacheWrite
			: (remote?.inputTokens ?? 0) +
				(remote?.outputTokens ?? 0) +
				(remote?.cacheRead ?? 0) +
				(remote?.cacheWrite ?? 0);
		metrics.push({
			icon: "tokens",
			label: "总 Token",
			value: `${formatCompactCount(total)} tok`,
			detail: total.toLocaleString("zh-CN"),
		});
	}
	const used = facts?.context.tokens ?? local?.contextUsage?.tokens ?? remote?.contextUsed;
	const max = facts?.context.window ?? local?.contextUsage?.contextWindow ?? remote?.contextLimit;
	if (max && used !== undefined) {
		const percent = Math.round((used / max) * 100);
		metrics.push({
			icon: "context",
			label: "上下文",
			value: `${percent}%`,
			detail: `${formatCompactCount(used)} / ${formatCompactCount(max)} · ${percent}%`,
		});
	}
	const speed = facts?.tokensPerSecond ?? local?.tokensPerSecond ?? remote?.tokenRate;
	if (speed != null && speed > 0)
		metrics.push({ icon: "speed", label: "生成速度", value: `${Math.round(speed)} tok/s` });
	const quota = facts?.quota;
	if (quota) {
		for (const [label, window] of [
			["5h", quota.fiveHour],
			["1d", quota.daily],
			["7d", quota.sevenDay],
			["月", quota.monthly],
		] as const) {
			if (!window) continue;
			const value = `${Math.round(window.percent)}%`;
			const remaining =
				"resetHours" in window
					? `${window.resetHours} 小时`
					: "resetMinutes" in window
						? `${window.resetMinutes} 分钟`
						: "";
			metrics.push({
				icon: "quota",
				label: `${label} 额度已用`,
				value: `${label} ${value}`,
				detail: remaining ? `${value} · ${remaining}后重置` : value,
			});
		}
	}
	const signal = facts?.fingerprintSignalRate ?? remote?.modelDialRate;
	if (signal != null)
		metrics.push({
			icon: "brain",
			label: "ModelDial 满血率",
			value: `${Math.round((1 - signal) * 100)}%`,
			secondary: true,
		});
	let cost = remote?.sessionCost ?? remote?.cost;
	if (usage) {
		const spend = spendSinceFork(
			sessionSpend(usage.cost, usage.subagentCost ?? 0, facts?.subagentTreeCost ?? 0),
			facts?.forkBaseline,
		);
		cost = spend.own + spend.subagents;
	}
	if (cost != null) metrics.push({ icon: "cost", label: "会话等效费用", value: formatCost(cost), secondary: true });
	const time = facts?.activeMs ?? remote?.timeSpentMs;
	if (time) {
		const seconds = Math.floor(time / 1000);
		metrics.push({
			icon: "clock",
			label: "工作时长",
			value: seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`,
			secondary: true,
		});
	}
	const git = facts?.git?.status ?? remote?.gitStatus;
	if (git)
		metrics.push({
			icon: "diff",
			label: "Git 文件",
			value: `${git.staged + git.unstaged + git.untracked}`,
			detail: `${git.staged} 已暂存 · ${git.unstaged} 未暂存 · ${git.untracked} 未跟踪`,
			secondary: true,
		});
	return metrics;
}

export function Metrics({
	snapshot,
	expanded,
	onToggle,
}: {
	snapshot: SessionSnapshot;
	expanded: boolean;
	onToggle: () => void;
}) {
	const metrics = collectMetrics(snapshot);
	if (!metrics.length) return null;
	return (
		<>
			<button
				type="button"
				className="composer-metrics"
				aria-label="会话用量详情"
				aria-expanded={expanded}
				onClick={onToggle}
			>
				{metrics.map(({ icon, label, value, detail, secondary }) => (
					<span className={secondary ? "is-secondary" : ""} title={`${label}：${detail ?? value}`} key={label}>
						<Icon className={`metric-${icon}`} name={icon} size={15} />
						{value}
					</span>
				))}
				<Icon name={expanded ? "chevron-down" : "chevron-up"} size={14} />
			</button>
			{expanded && (
				<div className="composer-popup metrics-detail">
					{metrics.map(({ icon, label, value, detail }) => (
						<div key={label}>
							<Icon className={`metric-${icon}`} name={icon} size={15} />
							<span>{label}</span>
							<b>{detail ?? value}</b>
						</div>
					))}
				</div>
			)}
		</>
	);
}
