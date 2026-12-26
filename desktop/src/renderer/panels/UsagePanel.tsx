import { useCallback, useEffect, useRef, useState } from "react";
import type { RemoteUsageReport } from "../../../../packages/coding-agent/src/remote/report-provider";
import { Icon } from "../Icon";
import type { RendererAPI, ReportSource } from "../session";
import { formatCompactCount, formatCost, formatDateTime } from "./format";
import {
	dateLabel,
	errorMessage,
	ReportRefreshButton,
	ReportSourcePicker,
	ReportSources,
	ReportState,
	TrendBars,
} from "./report-shared";

export function UsagePanel({ api }: { api: RendererAPI }) {
	return (
		<ReportSources api={api}>
			{sourceState => (
				<UsageReportView
					api={api}
					sources={sourceState.sources}
					sourceId={sourceState.sourceId}
					setSourceId={sourceState.setSourceId}
					sourcesLoading={sourceState.loading}
					sourcesError={sourceState.error}
				/>
			)}
		</ReportSources>
	);
}

function UsageReportView({
	api,
	sources,
	sourceId,
	setSourceId,
	sourcesLoading,
	sourcesError,
}: {
	api: RendererAPI;
	sources: ReportSource[];
	sourceId: string;
	setSourceId: (sourceId: string) => void;
	sourcesLoading: boolean;
	sourcesError: string | null;
}) {
	const [loadedReport, setLoadedReport] = useState<{ sourceId: string; data: RemoteUsageReport } | null>(null);
	const report = loadedReport?.sourceId === sourceId ? loadedReport.data : null;
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const request = useRef(0);

	const load = useCallback(
		async (refresh = false) => {
			if (!sourceId) return;
			const current = ++request.current;
			setLoading(true);
			setError(null);
			try {
				const result = await api.getReport(sourceId, { report: "usage", refresh });
				if (!("activity" in result)) throw new Error("此来源没有提供用量数据。");
				if (current !== request.current) return;
				setLoadedReport({ sourceId, data: result });
			} catch (cause) {
				if (current !== request.current) return;
				setLoadedReport(null);
				setError(errorMessage(cause));
			} finally {
				if (current === request.current) setLoading(false);
			}
		},
		[api, sourceId],
	);

	useEffect(() => {
		if (sourceId) void load();
		return () => {
			request.current++;
		};
	}, [load, sourceId]);

	const daily = report?.activity.daily.slice(-45) ?? [];
	const activityPoints = daily.map(day => ({
		label: dateLabel(new Date(`${day.day}T12:00:00`).getTime()),
		value: report?.activity.costAvailable ? day.cost : day.requests,
	}));
	const reportError = sourcesError ?? error;
	const waiting = sourcesLoading || loading;

	return (
		<section className="desk-page panel-page">
			<header className="panel-heading">
				<div>
					<p className="panel-eyebrow">REPORTS</p>
					<h1>用量</h1>
					<p className="panel-lead">配额快照与最近活动，数据直接来自所选电脑。</p>
				</div>
				<ReportRefreshButton loading={waiting || !sourceId} onClick={() => void load(true)} />
			</header>

			<div className="panel-toolbar">
				{sources.length > 0 && (
					<ReportSourcePicker sources={sources} value={sourceId} onChange={setSourceId} />
				)}
				{report && (
					<span className="panel-updated">
						{report.snapshotAt > 0
							? `快照 ${formatDateTime(report.snapshotAt)}`
							: "尚无已保存额度快照"}
						{report.checkedAt ? ` · 检查 ${formatDateTime(report.checkedAt)}` : ""}
						{report.snapshotSource === "history" ? " · 会话历史" : ""}
					</span>
				)}
			</div>

			<div className="panel-scroll">
				{!report ? (
					<ReportState
						loading={waiting}
						error={reportError}
						empty={sources.length === 0 ? "当前没有可用的本机或远程报表来源。" : "正在载入用量数据。"}
						onRetry={() => void load(true)}
					/>
				) : (
					<div className="panel-content">
						{report.truncated && (
							<div className="panel-notice" role="status">
								<Icon name="alert" />
								部分条目已按来源端安全上限省略。
							</div>
						)}
						<div className="panel-metric-grid">
							<Metric label="过去一年请求" value={formatCompactCount(report.activity.totalRequests)} icon="chat" />
							<Metric label="Tokens" value={formatCompactCount(report.activity.totalTokens)} icon="tokens" />
							<Metric
								label="API 等价成本"
								value={report.activity.costAvailable ? formatCost(report.activity.totalCost) : "无定价"}
								icon="cost"
								detail={report.activity.costAvailable ? undefined : "所选来源未提供成本"}
							/>
							<Metric
								label="活跃天数"
								value={`${report.activity.daily.filter(day => day.requests > 0).length}`}
								icon="calendar"
								detail="有请求记录的日期"
							/>
						</div>
						<section className="panel-card">
							<div className="panel-section-heading">
								<div>
									<h2>最近活动</h2>
									<p>{report.activity.costAvailable ? "按每日 API 等价成本" : "按每日请求数"}</p>
								</div>
								<span className="panel-muted">{report.activity.from} — {report.activity.through}</span>
							</div>
							<TrendBars
								title={report.activity.costAvailable ? "每日 API 等价成本趋势" : "每日请求趋势"}
								points={activityPoints}
								formatValue={report.activity.costAvailable ? formatCost : formatCompactCount}
							/>
						</section>
						<section className="panel-card">
							<div className="panel-section-heading">
								<div>
									<h2>提供商配额</h2>
									<p>配额状态按来源端最近快照显示</p>
								</div>
							</div>
							{report.providers.length === 0 ? (
								<p className="panel-muted">此来源没有可显示的配额快照。</p>
							) : (
								<div className="panel-provider-list">
									{report.providers.map(provider => (
										<article className="panel-provider" key={provider.provider}>
											<div className="panel-provider-heading">
												<div>
													<h3>{provider.name || provider.provider}</h3>
													<p>
														{quotaStatus(provider.status)}
														{provider.accountCount > 0 ? ` · ${provider.accountCount} 个账户` : ""}
														{provider.unavailableCount ? ` · ${provider.unavailableCount} 个不可用` : ""}
														{provider.unlimited ? " · 无限额" : ""}
														{provider.idle ? " · 最近无调用" : ""}
													</p>
												</div>
												{provider.resetCredits && (
													<span className="panel-chip">
														可兑换额度 {formatCompactCount(provider.resetCredits.redeemableCount)}
													</span>
												)}
											</div>
											{provider.windows.length === 0 ? (
												<p className="panel-muted">没有可用配额窗口。</p>
											) : (
												<div className="panel-quota-list">
													{provider.windows.map((window, index) => (
														<QuotaWindow key={`${window.label}-${index}`} window={window} />
													))}
												</div>
											)}
											{provider.accounts.length > 0 && (
												<details className="panel-accounts">
													<summary>账户详情（{provider.accounts.length}）</summary>
													<div className="panel-account-list">
														{provider.accounts.slice(0, 20).map(account => (
															<div className="panel-account" key={account.key}>
																<div className="panel-account-heading">
																	<strong>{account.key}</strong>
																	<span>{account.status === "available" ? "可用" : "不可用"}</span>
																</div>
																{account.windows.map((window, index) => (
																	<QuotaWindow key={`${window.label}-${index}`} window={window} compact />
																))}
															</div>
														))}
														{provider.accounts.length > 20 && (
															<p className="panel-muted">仅显示前 20 个账户。</p>
														)}
													</div>
												</details>
											)}
										</article>
									))}
								</div>
							)}
						</section>
					</div>
				)}
			</div>
		</section>
	);
}

function Metric({
	label,
	value,
	icon,
	detail,
}: {
	label: string;
	value: string;
	icon: "chat" | "tokens" | "cost" | "calendar";
	detail?: string;
}) {
	return (
		<div className="panel-metric">
			<div className="panel-metric-label"><Icon name={icon} size={15} />{label}</div>
			<strong>{value}</strong>
			{detail && <span>{detail}</span>}
		</div>
	);
}

function QuotaWindow({
	window,
	compact = false,
}: {
	window: RemoteUsageReport["providers"][number]["windows"][number];
	compact?: boolean;
}) {
	const fraction = window.fraction ?? (window.remainingFraction == null ? null : 1 - window.remainingFraction);
	const clamped = fraction == null ? null : Math.max(0, Math.min(1, fraction));
	return (
		<div className={`panel-quota ${compact ? "compact" : ""}`}>
			<div className="panel-quota-heading">
				<strong>{window.label}</strong>
				<span>{window.expired ? "已过期" : quotaStatus(window.status)}</span>
			</div>
			{window.amount && <p>{formatQuotaAmount(window.amount)}</p>}
			{clamped != null && (
				<div
					className="panel-quota-track"
					role="meter"
					aria-label={`${window.label} 已用`}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={Math.round(clamped * 100)}
				>
					<span className={`status-${window.status}`} style={{ width: `${clamped * 100}%` }} />
				</div>
			)}
			<div className="panel-quota-foot">
				{clamped != null && <span>{Math.round(clamped * 100)}% 已用</span>}
				<span>{window.resetLabel ?? (window.resetsAt ? `重置 ${formatDateTime(window.resetsAt)}` : "")}</span>
			</div>
		</div>
	);
}

function formatQuotaAmount(amount: NonNullable<RemoteUsageReport["providers"][number]["windows"][number]["amount"]>): string {
	const unit = amount.unit;
	const value = (number: number) => {
		switch (unit) {
			case "percent":
				return `${number.toFixed(number % 1 ? 1 : 0)}%`;
			case "usd":
				return formatCost(number);
			case "minutes":
				return number < 60 ? `${number} 分钟` : `${(number / 60).toFixed(1)} 小时`;
			case "bytes":
				return number >= 1_048_576
					? `${(number / 1_048_576).toFixed(1)} MiB`
					: number >= 1024
						? `${(number / 1024).toFixed(1)} KiB`
						: `${Math.round(number)} B`;
			case "kwh":
				return `${number.toFixed(2)} kWh`;
			case "tokens":
				return `${formatCompactCount(number)} tokens`;
			case "requests":
				return `${formatCompactCount(number)} 次`;
			case "credits":
				return `${formatCompactCount(number)} credits`;
			default:
				return formatCompactCount(number);
		}
	};
	if (amount.used == null && amount.limit == null) return amount.remaining == null ? "" : `剩余 ${value(amount.remaining)}`;
	if (amount.used == null) return `上限 ${value(amount.limit!)}`;
	if (amount.limit == null) return `已用 ${value(amount.used)}`;
	return `${value(amount.used)} / ${value(amount.limit)}`;
}

function quotaStatus(status: string): string {
	switch (status) {
		case "ok": return "正常";
		case "warning": return "接近上限";
		case "exhausted": return "已用尽";
		default: return "未知";
	}
}
