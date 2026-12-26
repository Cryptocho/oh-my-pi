import { useCallback, useEffect, useRef, useState } from "react";
import type {
	DashboardReportRange,
	RemoteDashboardReport,
} from "../../../../packages/coding-agent/src/remote/report-provider";
import { Icon } from "../Icon";
import type { RendererAPI, ReportSource } from "../session";
import { formatCompactCount, formatCost, formatDateTime, formatDuration, formatTotalDuration } from "./format";
import {
	dateLabel,
	errorMessage,
	ReportRefreshButton,
	ReportSourcePicker,
	ReportSources,
	ReportState,
	TrendBars,
} from "./report-shared";

const ranges: Array<{ value: DashboardReportRange; label: string }> = [
	{ value: "1h", label: "1 小时" },
	{ value: "24h", label: "24 小时" },
	{ value: "2d", label: "2 天" },
	{ value: "3d", label: "3 天" },
	{ value: "7d", label: "7 天" },
	{ value: "30d", label: "30 天" },
	{ value: "90d", label: "90 天" },
	{ value: "all", label: "全部" },
];

export function StatisticsPanel({ api }: { api: RendererAPI }) {
	return (
		<ReportSources api={api}>
			{sourceState => (
				<StatisticsReportView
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

function StatisticsReportView({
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
	const [range, setRange] = useState<DashboardReportRange>("24h");
	const [loadedReport, setLoadedReport] = useState<{
		sourceId: string;
		range: DashboardReportRange;
		data: RemoteDashboardReport;
	} | null>(null);
	const report = loadedReport?.sourceId === sourceId && loadedReport.range === range ? loadedReport.data : null;
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const request = useRef(0);

	const load = useCallback(
		async () => {
			if (!sourceId) return;
			const current = ++request.current;
			setLoading(true);
			setError(null);
			try {
				const result = await api.getReport(sourceId, { report: "statistics", range });
				if (!("summary" in result)) throw new Error("此来源没有提供统计数据。");
				if (current !== request.current) return;
				setLoadedReport({ sourceId, range, data: result });
			} catch (cause) {
				if (current !== request.current) return;
				setLoadedReport(null);
				setError(errorMessage(cause));
			} finally {
				if (current === request.current) setLoading(false);
			}
		},
		[api, range, sourceId],
	);

	useEffect(() => {
		if (sourceId) void load();
		return () => {
			request.current++;
		};
	}, [load, sourceId]);

	const reportError = sourcesError ?? error;
	const waiting = sourcesLoading || loading;
	const summary = report?.summary;
	const totalTokens = summary
		? summary.inputTokens + summary.outputTokens + summary.cacheReadTokens + summary.cacheWriteTokens
		: 0;
	const through = report?.period.currentDay
		? `截至 ${report.period.currentDay} · 来源电脑本地日期`
		: report
			? `截至 ${formatDateTime(report.period.through)}`
			: "";
	const requestPoints = (report?.series ?? []).map(point => ({
		label: dateLabel(point.timestamp),
		value: point.requests,
	}));
	const tokenPoints = (report?.series ?? []).map(point => ({
		label: dateLabel(point.timestamp),
		value: point.tokens,
	}));
	const costPoints = (report?.costSeries ?? [])
		.filter(point => point.costAvailable)
		.map(point => ({
			label: dateLabel(point.timestamp),
			value: point.input + point.output + point.cacheRead + point.cacheWrite,
		}));

	return (
		<section className="desk-page panel-page">
			<header className="panel-heading">
				<div>
					<p className="panel-eyebrow">REPORTS</p>
					<h1>统计</h1>
					<p className="panel-lead">请求、Token 与成本来自所选来源电脑的记录，不对缺失数据进行推算。</p>
				</div>
				<ReportRefreshButton loading={waiting || !sourceId} onClick={() => void load()} />
			</header>

			<div className="panel-toolbar panel-toolbar-wrap">
				{sources.length > 0 && (
					<ReportSourcePicker sources={sources} value={sourceId} onChange={setSourceId} />
				)}
				<div className="panel-range" role="group" aria-label="统计时间范围">
					{ranges.map(item => (
						<button
							type="button"
							key={item.value}
							className={`panel-range-button ${range === item.value ? "active" : ""}`}
							aria-pressed={range === item.value}
							onClick={() => setRange(item.value)}
						>
							{item.label}
						</button>
					))}
				</div>
			</div>

			<div className="panel-scroll">
				{!report || !summary ? (
					<ReportState
						loading={waiting}
						error={reportError}
						empty={sources.length === 0 ? "当前没有可用的本机或远程统计来源。" : "正在载入统计数据。"}
						onRetry={() => void load()}
					/>
				) : (
					<div className="panel-content">
						{report.truncated && (
							<div className="panel-notice" role="status">
								<Icon name="alert" />
								部分统计条目已按来源端安全上限省略。
							</div>
						)}
						<div className="panel-report-period">
							<span>{rangeLabel(report.range)}</span>
							<span>{through}</span>
						</div>
						<div className="panel-metric-grid">
							<Metric label="请求" value={formatCompactCount(summary.requests)} detail={`${formatCompactCount(summary.successfulRequests)} 成功 · ${formatCompactCount(summary.failedRequests)} 失败`} icon="chat" />
							<Metric label="Tokens" value={formatCompactCount(totalTokens)} detail="输入 + 输出 + 缓存读写" icon="tokens" />
							<Metric
								label="错误率"
								value={`${Math.round(summary.errorRate * 100)}%`}
								detail={`${formatCompactCount(summary.failedRequests)} 次失败请求`}
								icon="alert"
								tone={summary.errorRate > 0 ? "red" : "green"}
							/>
							<Metric
								label="API 等价成本"
								value={summary.costAvailable ? formatCost(summary.apiEquivalentCost) : summary.requests === 0 ? "暂无数据" : "无定价"}
								detail={summary.unpricedRequests > 0 ? `${formatCompactCount(summary.unpricedRequests)} 次调用未定价` : undefined}
								icon="cost"
							/>
						</div>

						<div className="panel-chart-grid">
							<section className="panel-card">
								<div className="panel-section-heading">
									<div><h2>请求活动</h2><p>每个时间点的请求数</p></div>
								</div>
								<TrendBars title="请求活动趋势" points={requestPoints} />
							</section>
							<section className="panel-card">
								<div className="panel-section-heading">
									<div><h2>Token 活动</h2><p>输入、输出和缓存读写的合计</p></div>
								</div>
								<TrendBars title="Token 活动趋势" points={tokenPoints} />
							</section>
						</div>

						<div className="panel-chart-grid">
							<section className="panel-card">
								<div className="panel-section-heading">
									<div><h2>请求时长</h2><p>来源报告中的执行耗时</p></div>
								</div>
								<div className="panel-duration-grid">
									<Metric label="累计模型请求耗时" value={formatTotalDuration(summary.activeTimeMs)} icon="clock" />
									<Metric label="平均请求时长" value={formatDuration(summary.avgDurationMs)} icon="speed" />
									<Metric label="平均首字延迟" value={formatDuration(summary.avgTtftMs)} icon="clock" />
									<Metric label="平均生成速度" value={summary.avgTokensPerSecond == null ? "—" : `${summary.avgTokensPerSecond.toFixed(1)} tok/s`} icon="tokens" />
								</div>
							</section>
							<section className="panel-card">
								<div className="panel-section-heading">
									<div><h2>API 等价成本趋势</h2><p>仅包含来源已公开定价的调用</p></div>
								</div>
								<TrendBars title="API 等价成本趋势" points={costPoints} formatValue={formatCost} />
							</section>
						</div>

						<section className="panel-card">
							<div className="panel-section-heading">
								<div><h2>Token 构成</h2><p>各项原始计数分别计入总量一次</p></div>
							</div>
							<div className="panel-breakdown-list">
								<Breakdown label="输入" value={summary.inputTokens} total={totalTokens} />
								<Breakdown label="输出" value={summary.outputTokens} total={totalTokens} />
								<Breakdown label="缓存读取" value={summary.cacheReadTokens} total={totalTokens} />
								<Breakdown label="缓存写入" value={summary.cacheWriteTokens} total={totalTokens} />
							</div>
							{summary.costAvailable && (
								<div className="panel-cost-breakdown">
									<span>输入 {formatCost(summary.costBreakdown.input)}</span>
									<span>输出 {formatCost(summary.costBreakdown.output)}</span>
									<span>缓存读取 {formatCost(summary.costBreakdown.cacheRead)}</span>
									<span>缓存写入 {formatCost(summary.costBreakdown.cacheWrite)}</span>
								</div>
							)}
						</section>

						<section className="panel-card">
							<div className="panel-section-heading">
								<div><h2>模型明细</h2><p>按该时间范围内的真实请求汇总</p></div>
							</div>
							{report.models.length === 0 ? (
								<p className="panel-muted">此范围暂无模型请求。</p>
							) : (
								<div className="panel-table">
									<div className="panel-table-row panel-table-head">
										<span>模型</span><span>请求</span><span>Tokens</span><span>成本</span>
									</div>
									{report.models.slice(0, 20).map(item => {
										const tokens = item.totals.inputTokens + item.totals.outputTokens + item.totals.cacheReadTokens + item.totals.cacheWriteTokens;
										return (
											<div className="panel-table-row" key={`${item.provider}/${item.model}`}>
												<div><strong>{item.model}</strong><small>{item.provider}</small></div>
												<span>{formatCompactCount(item.totals.requests)}</span>
												<span>{formatCompactCount(tokens)}</span>
												<span>{item.totals.unpricedRequests > 0 && item.totals.apiEquivalentCost === 0 ? "无定价" : formatCost(item.totals.apiEquivalentCost)}</span>
											</div>
										);
									})}
									{report.models.length > 20 && <p className="panel-muted">仅显示前 20 个模型。</p>}
								</div>
							)}
						</section>

						{report.attribution.length > 0 && (
							<section className="panel-card">
								<div className="panel-section-heading">
									<div><h2>调用归属</h2><p>包含 Main、子 Agent 和其他来源</p></div>
								</div>
								<div className="panel-attribution-list">
									{report.attribution.map((item, index) => {
										const tokens = item.totals.inputTokens + item.totals.outputTokens + item.totals.cacheReadTokens + item.totals.cacheWriteTokens;
										return (
											<div className="panel-attribution" key={`${item.kind}-${item.name ?? ""}-${index}`}>
												<strong>{attributionLabel(item.kind, item.name)}</strong>
												<span>{formatCompactCount(item.totals.requests)} 次请求</span>
												<span>{formatCompactCount(tokens)} tokens</span>
												<span>{formatCost(item.totals.apiEquivalentCost)}</span>
											</div>
										);
									})}
								</div>
							</section>
						)}
					</div>
				)}
			</div>
		</section>
	);
}

function Metric({
	label,
	value,
	detail,
	icon,
	tone,
}: {
	label: string;
	value: string;
	detail?: string;
	icon: "chat" | "tokens" | "alert" | "cost" | "clock" | "speed";
	tone?: "red" | "green";
}) {
	return (
		<div className="panel-metric">
			<div className="panel-metric-label"><Icon name={icon} size={15} />{label}</div>
			<strong className={tone ? `tone-${tone}` : ""}>{value}</strong>
			{detail && <span>{detail}</span>}
		</div>
	);
}

function Breakdown({ label, value, total }: { label: string; value: number; total: number }) {
	const fraction = total > 0 ? Math.max(0, Math.min(1, value / total)) : 0;
	return (
		<div className="panel-breakdown">
			<div><span>{label}</span><strong>{formatCompactCount(value)}</strong></div>
			<div className="panel-breakdown-track"><span style={{ width: `${fraction * 100}%` }} /></div>
		</div>
	);
}

function rangeLabel(range: DashboardReportRange): string {
	return ranges.find(item => item.value === range)?.label ?? range;
}

function attributionLabel(kind: string, name?: string): string {
	const labels: Record<string, string> = {
		main: "Main",
		subagent: "子 Agent",
		advisor: "Advisor",
		"side-channel": "旁路请求",
	};
	return name ? `${labels[kind] ?? kind} · ${name}` : labels[kind] ?? kind;
}
