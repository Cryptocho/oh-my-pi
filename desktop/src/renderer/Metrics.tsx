import { type ReactNode, useEffect, useRef, useState } from "react";
import type { StatusQuota } from "../../../packages/coding-agent/src/ui/status/facts";
import { Icon } from "./Icon";
import { isLive, workLabels, type WorkPhase } from "./work-state";
import { formatCompactCount, formatCost } from "./panels/format";
import type { SessionSnapshot } from "./session";
import { quotaWindows, type SessionMetrics, workDuration } from "./session-metrics";
import "./metrics.css";

function Disclosure({
	className,
	label,
	trigger,
	children,
}: {
	className: string;
	label: string;
	trigger: ReactNode;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const root = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		function dismiss(event: Event) {
			if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
		}
		function escape(event: KeyboardEvent) {
			if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
			event.preventDefault();
			setOpen(false);
			root.current?.querySelector("button")?.focus();
		}
		document.addEventListener("pointerdown", dismiss);
		document.addEventListener("focusin", dismiss);
		document.addEventListener("keydown", escape);
		return () => {
			document.removeEventListener("pointerdown", dismiss);
			document.removeEventListener("focusin", dismiss);
			document.removeEventListener("keydown", escape);
		};
	}, [open]);
	return (
		<div className={`meter-control ${className}`} ref={root}>
			<button
				type="button"
				className="meter-toggle"
				aria-label={label}
				title={label}
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				{trigger}
			</button>
			{open && (
				<section className="meter-details" aria-label={label}>
					{children}
				</section>
			)}
		</div>
	);
}

export function GitControl({ snapshot }: { snapshot: SessionSnapshot }) {
	const facts =
		snapshot.kind === "local" && snapshot.desktopStatus.available ? snapshot.desktopStatus.facts : undefined;
	const branch = snapshot.kind === "remote" ? snapshot.status.gitBranch : facts?.git?.branch;
	const status = snapshot.kind === "remote" ? snapshot.status.gitStatus : facts?.git?.status;
	if (!branch && !status) return null;
	const changes = status && status.staged + status.unstaged + status.untracked;
	return (
		<Disclosure
			className="git-control"
			label="Git 工作区详情"
			trigger={
				<>
					<Icon name="branch" size={15} />
					<code>{branch || "Git"}</code>
					{changes != null && (
						<small>
							<Icon name="diff" size={13} />
							{changes}
						</small>
					)}
				</>
			}
		>
			<strong>
				<Icon name="branch" />
				{branch || "Git 工作区"}
			</strong>
			{status ? (
				<dl>
					<dt>已暂存</dt>
					<dd>{status.staged}</dd>
					<dt>未暂存</dt>
					<dd>{status.unstaged}</dd>
					<dt>未跟踪</dt>
					<dd>{status.untracked}</dd>
				</dl>
			) : (
				<p>未报告工作区变更</p>
			)}
		</Disclosure>
	);
}

export function QuotaControl({ quota, compact = false }: { quota: StatusQuota; compact?: boolean }) {
	const [expanded, setExpanded] = useState(false);
	const windows = quotaWindows(quota);
	const first = windows[0];
	if (!first) return null;
	if (compact)
		return (
			<Disclosure
				className="quota-control"
				label="配额用量与重置时间"
				trigger={
					<>
						<Icon name="quota" />
						{first.label} 已用 {first.percent}%
					</>
				}
			>
				<strong>
					<Icon name="quota" />
					配额已用{quota.tier && <small>{quota.tier}</small>}
				</strong>
				{windows.map(item => (
					<div className="quota-window" key={item.label}>
						<b>{item.label}</b>
						<small>{item.reset ?? "未报告重置时间"}</small>
						<b>{item.percent}%</b>
						<progress value={item.percent} max={100} />
					</div>
				))}
			</Disclosure>
		);
	return (
		<div className="quota-control">
			<button
				className="meter-toggle"
				type="button"
				aria-expanded={expanded}
				aria-label="配额用量与重置时间"
				title={expanded ? "收起配额详情" : "查看配额重置时间"}
				onClick={() => setExpanded(!expanded)}
				onKeyDown={event => {
					if (event.key === "Escape" && expanded) {
						event.preventDefault();
						setExpanded(false);
					}
				}}
			>
				<span className="quota-title">
					<Icon name="quota" />
					配额已用
					{expanded && quota.tier && <small>{quota.tier}</small>}
					<Icon name={expanded ? "chevron-down" : "chevron-up"} size={13} />
				</span>
				{(expanded ? windows : windows.slice(0, 2)).map(item => (
					<span key={item.label} className="quota-sample">
						<b>{item.label}</b>
						<progress value={item.percent} max={100} />
						{item.percent}%{expanded && <small>{item.reset ?? "未报告重置时间"}</small>}
					</span>
				))}
			</button>
		</div>
	);
}

function Ring({ value }: { value: number }) {
	return (
		<svg
			viewBox="0 0 24 24"
			width="19"
			height="19"
			className="usage-ring"
			aria-hidden="true"
			fill="none"
			strokeWidth={3}
		>
			<circle cx="12" cy="12" r="9.5" stroke="currentColor" opacity=".24" />
			<circle
				cx="12"
				cy="12"
				r="9.5"
				pathLength={100}
				stroke="currentColor"
				strokeLinecap="round"
				strokeDasharray="100"
				strokeDashoffset={100 - Math.min(100, Math.max(0, value))}
			/>
		</svg>
	);
}

export function Metrics({
	metrics,
	expanded,
	onToggle,
}: {
	metrics: SessionMetrics;
	expanded: boolean;
	onToggle: () => void;
}) {
	const { context, cost, total, fullPower, activeMs } = metrics;
	if (!context && total == null && cost == null && fullPower == null && !activeMs) return null;
	const warn = context && context.percent >= (context.compactAt ?? 90);
	return (
		<>
			<button
				type="button"
				className={`context-button${warn ? " is-high" : ""}`}
				aria-label="会话用量详情"
				aria-expanded={expanded}
				title={context ? `上下文占用 ${context.percent}% · 会话用量详情` : "会话用量详情"}
				onClick={onToggle}
			>
				{context ? (
					<>
						<Ring value={context.percent} />
						{context.percent}%
					</>
				) : (
					<>
						<Icon name="chart" size={15} />
						用量
					</>
				)}
			</button>
			{expanded && (
				<section className="composer-popup meter-details metrics-detail" aria-label="会话用量">
					{context && (
						<div className="context-detail">
							<Ring value={context.percent} />
							<div>
								<strong>上下文占用</strong>
								<small>
									{formatCompactCount(context.used)} / {formatCompactCount(context.limit)} Token
								</small>
							</div>
							<b>{context.percent}%</b>
						</div>
					)}
					{context?.compactAt != null && <p>自动压缩阈值 {Math.round(context.compactAt)}%</p>}
					<dl>
						{total != null && (
							<>
								<dt>
									<Icon name="tokens" size={15} />总 Token
								</dt>
								<dd title={total.toLocaleString("zh-CN")}>{formatCompactCount(total)}</dd>
							</>
						)}
						{cost != null && (
							<>
								<dt>
									<Icon name="cost" size={15} />
									会话等效费用
								</dt>
								<dd>{formatCost(cost)}</dd>
							</>
						)}
						{activeMs != null && (
							<>
								<dt>
									<Icon name="clock" size={15} />
									累计工作时长
								</dt>
								<dd>{workDuration(activeMs)}</dd>
							</>
						)}
						{fullPower != null && (
							<>
								<dt>
									<Icon name="brain" size={15} />
									ModelDial 满血率
								</dt>
								<dd>{fullPower}%</dd>
							</>
						)}
					</dl>
				</section>
			)}
		</>
	);
}

export function WorkStatus({
	snapshot,
	metrics,
	phase,
	compact,
}: {
	snapshot: SessionSnapshot;
	metrics: SessionMetrics;
	phase: WorkPhase;
	compact: boolean;
}) {
	const live = isLive(phase);
	const idle = phase === "idle";
	if (idle && !compact && !metrics.activeMs) return null;
	const tools = snapshot.kind === "local" ? snapshot.activeTools : undefined;
	const tool =
		phase === "tool" ? tools?.find(item => item.name !== "wait") : phase === "background" ? tools?.[0] : undefined;
	const label = tool
		? [phase === "background" ? workLabels.background : tool.name, tool.intent].filter(Boolean).join(" · ")
		: idle && metrics.activeMs
			? `累计工作 ${workDuration(metrics.activeMs)}`
			: workLabels[phase];
	return (
		<span className="composer-work" data-phase={phase} title={`Main · ${label}`}>
			{live ? (
				<i className="work-signal" aria-hidden="true">
					<i />
					<i />
					<i />
				</i>
			) : (
				<Icon name={idle ? "clock" : phase === "offline" ? "alert" : "question"} size={15} />
			)}
			{!idle && <b>Main</b>}
			<span className="work-action">{label}</span>
			{phase === "working" && !!metrics.speed && <small>{metrics.speed} tok/s</small>}
		</span>
	);
}
