import { ListFilter } from "lucide-react";
import { format } from "@oh-my-pi/pi-utils/dates";
import { useEffect, useRef, useState } from "react";
import { Chart } from "../charts";
import {
	getCodexFullRateStats,
	getProviderDashboardStats,
	getProviderRoster,
	getProviderWindowStats,
	getProviderWeeklyValueStats,
	type ProviderRosterEntry,
} from "../api";
import {
	formatCompact,
	formatCost,
	formatElapsed,
	formatEstimatedCost,
	formatPercent,
	formatRelativeTime,
} from "../data/formatters";
import { hourlyQuotaConsumption, type HourlyQuotaConsumptionPoint } from "../data/hourly-quota";
import { useQuery, type QueryResult } from "../data/query";
import type {
	CodexFullRateStats,
	ProviderDashboardStats,
	ProviderWeeklyValueStats,
	ProviderWindowRange,
	UsageWindowSeries,
} from "../types";
import { Card, EmptyState, PageHeader, QueryView, Segmented, Skeleton, Stat, StatGrid } from "../ui";

export interface ProvidersRouteProps {
	active: boolean;
}

const PROVIDER_SELECTION_KEY = "omp.stats.providers.selected.v1";
const DEFAULT_PROVIDERS = ["openai-codex"];
const PROVIDER_WINDOW_RANGE_OPTIONS = [
	{ value: "7d", label: "7d", title: "Last 7 days" },
	{ value: "30d", label: "30d", title: "Last 30 days" },
	{ value: "90d", label: "90d", title: "Last 90 days" },
	{ value: "365d", label: "365d", title: "Last year" },
	{ value: "all", label: "All", title: "All recorded history" },
] as const satisfies readonly { value: ProviderWindowRange; label: string; title: string }[];

const PROVIDER_WINDOW_RANGE_LABELS: Record<ProviderWindowRange, string> = {
	"7d": "last 7 days",
	"30d": "last 30 days",
	"90d": "last 90 days",
	"365d": "last year",
	all: "all recorded history",
};

export function ProvidersRoute({ active }: ProvidersRouteProps) {
	const [selectedProviders, setSelectedProviders] = useState(readSelectedProviders);
	const [windowRange, setWindowRange] = useState<ProviderWindowRange>("30d");
	const [pickerOpen, setPickerOpen] = useState(false);
	const pickerRef = useRef<HTMLDivElement>(null);
	const roster = useQuery(["provider-roster"], ({ signal }) => getProviderRoster(signal), { enabled: active });
	const providerOptions = roster.data?.providers ?? [{ provider: "openai-codex", label: "OpenAI Codex" }];
	const visibleSelection = providerOptions.filter(option => selectedProviders.includes(option.provider));
	const hasCodex = visibleSelection.some(option => option.provider === "openai-codex");
	const otherProviders = visibleSelection.filter(option => option.provider !== "openai-codex");

	useEffect(() => {
		try {
			window.localStorage.setItem(PROVIDER_SELECTION_KEY, JSON.stringify(selectedProviders));
		} catch {
			// Storage can be blocked in private browsing; the in-memory selection still works.
		}
	}, [selectedProviders]);

	useEffect(() => {
		if (!pickerOpen) return;
		const closeOutside = (event: PointerEvent) => {
			if (event.target instanceof Node && !pickerRef.current?.contains(event.target)) setPickerOpen(false);
		};
		const closeOnEscape = (event: KeyboardEvent) => {
			if (event.key === "Escape") setPickerOpen(false);
		};
		document.addEventListener("pointerdown", closeOutside);
		document.addEventListener("keydown", closeOnEscape);
		return () => {
			document.removeEventListener("pointerdown", closeOutside);
			document.removeEventListener("keydown", closeOnEscape);
		};
	}, [pickerOpen]);

	const weekly = useQuery(["provider-weekly-value"], ({ signal }) => getProviderWeeklyValueStats(signal), {
		enabled: active && hasCodex,
	});
	const fullRate = useQuery(["codex-full-rate"], ({ signal }) => getCodexFullRateStats(signal), {
		enabled: active && hasCodex,
		pollMs: 15 * 60_000,
	});
	const providerDetails = useQuery(["providers", "24h"], ({ signal }) => getProviderDashboardStats("24h", signal), {
		enabled: active && otherProviders.length > 0,
	});
	const providerWindows = useQuery(
		["provider-windows", windowRange, visibleSelection.map(option => option.provider)],
		async ({ signal }) => {
			const results = await Promise.all(
				visibleSelection.map(option => getProviderWindowStats(windowRange, option.provider, signal)),
			);
			return results.flatMap(result => result.usageSeries);
		},
		{ enabled: active && visibleSelection.length > 0 },
	);

	return (
		<div className="page">
			<PageHeader
				actions={
					<Segmented
						options={PROVIDER_WINDOW_RANGE_OPTIONS}
						value={windowRange}
						onChange={setWindowRange}
						size="sm"
						aria-label="Reset-cycle history range"
					/>
				}
				title={
					<div className="row" style={{ gap: 8 }}>
						<span>Providers</span>
						<div ref={pickerRef} style={{ position: "relative", display: "inline-flex" }}>
							<button
								type="button"
								className="btn"
								data-variant="ghost"
								data-size="sm"
								data-icon="true"
								aria-label="Choose providers"
								aria-expanded={pickerOpen}
								aria-controls="provider-selection"
								title="Choose providers"
								onClick={() => setPickerOpen(open => !open)}
							>
								<ListFilter size={15} />
							</button>
							{pickerOpen && (
								<div
									id="provider-selection"
									role="group"
									aria-label="Providers to display"
									style={{
										position: "absolute",
										top: "calc(100% + 8px)",
										left: 0,
										zIndex: 10,
										minWidth: 210,
										maxHeight: 320,
										overflowY: "auto",
										padding: 10,
										borderRadius: "var(--r-control)",
										border: "1px solid var(--line-2)",
										background: "var(--raised)",
										boxShadow: "var(--shadow-2)",
									}}
								>
									{roster.loading && (
										<div className="dim" style={{ fontSize: 12, padding: 4 }}>
											Loading providers…
										</div>
									)}
									{providerOptions.map(option => (
										<label
											key={option.provider}
											className="check"
											style={{ display: "flex", padding: "6px 4px" }}
										>
											<input
												type="checkbox"
												checked={selectedProviders.includes(option.provider)}
												onChange={event =>
													setSelectedProviders(current =>
														event.target.checked
															? [...current, option.provider]
															: current.filter(provider => provider !== option.provider),
													)
												}
											/>
											{option.label}
										</label>
									))}
									{roster.error && (
										<div className="dim" style={{ fontSize: 11, padding: "6px 4px 2px" }}>
											Provider list unavailable
										</div>
									)}
								</div>
							)}
						</div>
					</div>
				}
			/>
			{visibleSelection.length === 0 && (
				<EmptyState title="No providers selected" hint="Choose one or more providers above." />
			)}
			{hasCodex && (
				<CodexWeeklyCard
					weekly={weekly}
					fullRate={fullRate}
					providerWindows={providerWindows}
					range={windowRange}
				/>
			)}
			{otherProviders.length > 0 && (
				<QueryView query={providerDetails} skeleton={<Skeleton height={190} style={{ borderRadius: 8 }} />}>
					{stats =>
						otherProviders.map((provider, index) => (
							<ProviderUsageCard
								key={provider.provider}
								provider={provider}
								stats={stats}
								providerWindows={providerWindows}
								range={windowRange}
								stale={providerDetails.stale || providerWindows.stale}
								index={index + (hasCodex ? 2 : 1)}
							/>
						))
					}
				</QueryView>
			)}
		</div>
	);
}

function CodexWeeklyCard({
	weekly,
	fullRate,
	providerWindows,
	range,
}: {
	weekly: QueryResult<ProviderWeeklyValueStats>;
	fullRate: QueryResult<CodexFullRateStats>;
	providerWindows: QueryResult<UsageWindowSeries[]>;
	range: ProviderWindowRange;
}) {
	return (
		<Card
			index={1}
			title="OpenAI Codex · weekly"
			description="Local openai-codex API-equivalent usage versus its weekly subscription quota."
			stale={weekly.stale || fullRate.stale || providerWindows.stale}
		>
			<QueryView query={weekly} skeleton={<Skeleton height={84} style={{ borderRadius: 8 }} />}>
				{summary => <WeeklySummary summary={summary} />}
			</QueryView>
			<WeeklyQuotaEstimates provider="openai-codex" query={providerWindows} range={range} />
			<div style={{ marginTop: 18, paddingTop: 16, borderTop: "1px solid var(--line-1)" }}>
				<div
					style={{
						display: "flex",
						alignItems: "flex-start",
						justifyContent: "space-between",
						gap: 12,
						flexWrap: "wrap",
						marginBottom: 12,
					}}
				>
					<div>
						<h3 style={{ fontSize: 13, fontWeight: 550, margin: 0 }}>Codex full-rate · rolling 24h</h3>
						<p className="dim" style={{ fontSize: 12, margin: "3px 0 0" }}>
							ModelDial full-rate (100% − rate), weighted by your local openai-codex requests.
						</p>
					</div>
					<a
						href="https://modeldial.com/status"
						target="_blank"
						rel="noreferrer"
						style={{ color: "var(--ink-2)", fontSize: 12, textDecoration: "underline" }}
					>
						ModelDial status ↗
					</a>
				</div>
				<QueryView query={fullRate} skeleton={<Skeleton height={210} style={{ borderRadius: 8 }} />}>
					{stats => <CodexFullRate stats={stats} />}
				</QueryView>
			</div>
		</Card>
	);
}

function ProviderUsageCard({
	provider,
	stats,
	providerWindows,
	range,
	stale,
	index,
}: {
	provider: ProviderRosterEntry;
	stats: ProviderDashboardStats;
	providerWindows: QueryResult<UsageWindowSeries[]>;
	range: ProviderWindowRange;
	stale: boolean;
	index: number;
}) {
	const usage = stats.providers.find(row => row.provider === provider.provider);
	const points = stats.series.filter(point => point.provider === provider.provider);
	const cost =
		usage && usage.unpricedRequests > 0 && usage.totalCost > 0
			? `≥${formatCost(usage.totalCost)}`
			: formatEstimatedCost(usage?.totalCost ?? 0, usage?.unpricedRequests ?? 0);
	return (
		<Card title={provider.label} description="Local usage · last 24 hours" stale={stale} index={index}>
			<div className="stack" style={{ gap: 12 }}>
				<StatGrid min={170}>
					<Stat label="Requests" value={formatCompact(usage?.totalRequests ?? 0)} />
					<Stat label="Tokens" value={formatCompact(usage?.totalTokens ?? 0)} />
					<Stat
						label="API-equivalent cost"
						value={cost}
						hint={
							usage && usage.unpricedRequests > 0
								? `${formatCompact(usage.unpricedRequests)} unpriced requests excluded`
								: undefined
						}
					/>
				</StatGrid>
				<WeeklyQuotaEstimates provider={provider.provider} query={providerWindows} range={range} />
				{points.length === 0 ? (
					<EmptyState title="No provider usage in the last 24 hours" />
				) : (
					<Chart
						slots={points.length}
						tickLabel={index => format(new Date(points[index].timestamp), "HH:mm")}
						tooltipTitle={index => format(new Date(points[index].timestamp), "MMM d, HH:mm")}
						series={[
							{
								key: `${provider.provider}-tokens`,
								label: "Tokens",
								color: "var(--chart-blue)",
								kind: "area",
								values: points.map(point => point.totalTokens),
							},
						]}
						height={180}
						format={formatCompact}
						formatTooltip={formatCompact}
					/>
				)}
			</div>
		</Card>
	);
}

function WeeklyQuotaEstimates({
	provider,
	query,
	range,
}: {
	provider: string;
	query: QueryResult<UsageWindowSeries[]>;
	range: ProviderWindowRange;
}) {
	const rangeLabel = PROVIDER_WINDOW_RANGE_LABELS[range];
	const rangePhrase = range === "all" ? rangeLabel : `the ${rangeLabel}`;
	const visibleQuery = query.stale ? { ...query, data: null } : query;
	const codexWeekly = provider === "openai-codex";
	return (
		<div
			style={{
				paddingTop: 12,
				borderTop: "1px solid var(--line-1)",
			}}
		>
			<div className="dim" style={{ fontSize: 12, marginBottom: 8 }}>
				Weekly quota reset-cycle estimates · {rangeLabel}
			</div>
			<QueryView query={visibleQuery} skeleton={<Skeleton height={42} style={{ borderRadius: 8 }} />}>
				{series => {
					const windows = series.filter(item => item.provider === provider && item.weeklyQuota === true);
					if (windows.length === 0) {
						return (
							<div className="dim" style={{ fontSize: 12 }}>
								No weekly quota history found for {rangePhrase}.
							</div>
						);
					}
					return (
						<div className="stack" style={{ gap: 16 }}>
							{windows.map(item => {
								const estimate = item.resetUsage;
								return (
									<div
										key={`${item.accountKey}:${item.windowKey}`}
										style={{
											display: "grid",
											gap: 10,
										}}
									>
										<div
											style={{
												display: "flex",
												alignItems: "baseline",
												justifyContent: "space-between",
												gap: 12,
												flexWrap: "wrap",
											}}
										>
											<strong style={{ fontSize: 13, fontWeight: 550 }}>{item.windowLabel}</strong>
											<span className="dim" style={{ fontSize: 11 }}>
												{item.accountLabel}
											</span>
										</div>
										{estimate === undefined ? (
											<div className="dim" style={{ fontSize: 12 }}>
												Not enough weekly quota history to estimate usage for {rangePhrase}.
											</div>
										) : !codexWeekly ? (
											<div className="dim" style={{ fontSize: 12 }}>
												Average daily {formatPercent(estimate.perDay)} of weekly quota/day · Utilization{" "}
												{formatPercent(estimate.utilization)} · Unused at resets{" "}
												{formatPercent(estimate.unusedAtResets)} (total lost) · {estimate.cycles} completed{" "}
												{estimate.cycles === 1 ? "cycle" : "cycles"}
											</div>
										) : (
											<StatGrid min={185}>
												<Stat
													label="Average daily quota consumption"
													value={formatPercent(estimate.perDay)}
													hint={`of weekly quota / day · ${rangeLabel}`}
													title="Observed weekly-quota consumption divided by the selected number of days."
												/>
												<Stat
													label="Utilization"
													value={formatPercent(estimate.utilization)}
													hint="against time-proportional quota"
												/>
												<Stat
													label="Unused at resets"
													value={formatPercent(estimate.unusedAtResets)}
													hint="total weekly quota forfeited"
												/>
												<Stat
													label="Completed cycles"
													value={formatCompact(estimate.cycles)}
													hint="observed quota resets"
												/>
											</StatGrid>
										)}
										{codexWeekly && (
											<HourlyQuotaChart
												points={item.points}
												pointsDownsampled={item.pointsDownsampled}
												range={range}
											/>
										)}
									</div>
								);
							})}
						</div>
					);
				}}
			</QueryView>
		</div>
	);
}

function HourlyQuotaChart({
	points,
	pointsDownsampled = false,
	range,
}: {
	points: UsageWindowSeries["points"];
	pointsDownsampled?: boolean;
	range: ProviderWindowRange;
}) {
	const hourly = hourlyQuotaConsumption(points);
	const observed = hourly.filter(point => point.consumedFraction !== null);
	const rangeLabel = PROVIDER_WINDOW_RANGE_LABELS[range];
	if (pointsDownsampled) {
		return (
			<EmptyState
				title="Hourly detail unavailable for this range"
				hint="The quota history was downsampled to keep the dashboard responsive. Choose a shorter range for hourly values."
			/>
		);
	}
	if (observed.length === 0) {
		return (
			<EmptyState
				title="No consecutive hourly quota snapshots"
				hint={`Hourly changes are shown only between nearby recorded snapshots; gaps in ${rangeLabel} are left unknown.`}
			/>
		);
	}
	if (observed.every(point => point.consumedFraction === 0)) {
		return (
			<EmptyState
				title="No quota increase in adjacent hourly samples"
				hint="The observed quota usage did not increase between consecutive snapshots."
			/>
		);
	}

	return (
		<div className="stack" style={{ gap: 5 }}>
			<div className="dim" style={{ fontSize: 12 }}>
				Hourly quota consumption · {rangeLabel}
			</div>
			<p className="dim" style={{ fontSize: 11, margin: 0 }}>
				Each bar is the increase in weekly quota used since the previous nearby snapshot. Missing intervals are not
				interpolated.
			</p>
			<Chart
				slots={hourly.length}
				tickLabel={index => format(new Date(hourly[index].timestamp), "MMM d HH")}
				tooltipTitle={index => quotaIntervalLabel(hourly[index])}
				series={[
					{
						key: "hourly-quota",
						label: "Quota consumed",
						color: "var(--chart-primary)",
						kind: "bars",
						values: hourly.map(point => point.consumedFraction),
					},
				]}
				format={formatPercent}
				formatTooltip={formatPercent}
				height={220}
				emptyLabel="No quota increase between these observations"
				tooltipExtra={index => quotaIntervalDetails(hourly[index])}
			/>
		</div>
	);
}

function quotaIntervalLabel(point: HourlyQuotaConsumptionPoint): string {
	const end = format(new Date(point.timestamp), "MMM d, yyyy HH:mm");
	if (point.previousTimestamp === null) return `No prior hourly snapshot · ${end}`;
	const start = format(new Date(point.previousTimestamp), "MMM d, yyyy HH:mm");
	return `${start} – ${end}`;
}

function quotaIntervalDetails(point: HourlyQuotaConsumptionPoint) {
	if (point.previousTimestamp === null) {
		return (
			<div className="chart-tooltip-row">
				<span className="chart-tooltip-label">Interval</span>
				<span className="chart-tooltip-value">No prior sample</span>
			</div>
		);
	}
	const elapsed = point.timestamp - point.previousTimestamp;
	return (
		<>
			<div className="chart-tooltip-row">
				<span className="chart-tooltip-label">Observed interval</span>
				<span className="chart-tooltip-value">{formatElapsed(elapsed)}</span>
			</div>
			{point.reset && (
				<div className="chart-tooltip-row">
					<span className="chart-tooltip-label">Quota reset</span>
					<span className="chart-tooltip-value">new cycle</span>
				</div>
			)}
		</>
	);
}

function CodexFullRate({ stats }: { stats: CodexFullRateStats }) {
	const matchedText =
		stats.totalRequests === 0
			? "No local requests in the last 24 hours"
			: `${stats.matchedRequests} of ${stats.totalRequests} requests matched`;

	return (
		<div className="stack" style={{ gap: 12 }}>
			<StatGrid min={190}>
				<Stat
					label="My average full-rate"
					value={stats.averageFullRate === null ? "—" : formatPercent(stats.averageFullRate / 100)}
					hint={matchedText}
					title="Request-weighted average of 100% − ModelDial rate, using only local openai-codex requests with a matching hourly sample."
				/>
				<Stat
					label="Request coverage"
					value={`${stats.matchedRequests} / ${stats.totalRequests}`}
					hint={
						stats.totalRequests === 0
							? "No local requests in the last 24 hours"
							: `${formatPercent(stats.matchedRequests / stats.totalRequests)} of local requests matched`
					}
				/>
			</StatGrid>
			{stats.status === "offline" ? (
				<EmptyState
					title="ModelDial data unavailable"
					hint="The latest Codex full-rate signal could not be loaded."
				/>
			) : stats.points.length === 0 ? (
				<EmptyState
					title="No sufficient hourly samples"
					hint="ModelDial has no valid Codex samples for the last 24 hours."
				/>
			) : (
				<Chart
					slots={stats.points.length}
					tickLabel={index => format(new Date(stats.points[index].hourStart * 1000), "HH:mm")}
					tooltipTitle={index => formatInterval(stats.points[index])}
					series={[
						{
							key: "full-rate",
							label: "Full-rate",
							color: "var(--chart-primary)",
							kind: "line",
							values: stats.points.map(point => point.fullRate),
						},
					]}
					yMax={100}
					format={value => formatPercent(value / 100)}
					formatTooltip={value => formatPercent(value / 100)}
					height={190}
					tooltipExtra={index => (
						<div className="chart-tooltip-row">
							<span className="chart-tooltip-label">Matched local requests</span>
							<span className="chart-tooltip-value">{stats.points[index].localRequests}</span>
						</div>
					)}
				/>
			)}
		</div>
	);
}

function formatInterval(point: CodexFullRateStats["points"][number]): string {
	const start = format(new Date(point.hourStart * 1000), "MMM d, HH:mm");
	const end = format(new Date(point.hourEnd * 1000), "HH:mm");
	return `${start} – ${end}`;
}

function WeeklySummary({ summary }: { summary: ProviderWeeklyValueStats }) {
	if (summary.status === "missing") {
		return (
			<EmptyState
				title="No recent weekly Codex quota snapshot"
				hint="Usage snapshots are recorded when quota is refreshed in OMP. This page does not fetch billing data."
			/>
		);
	}

	if (summary.status === "incomplete") {
		const used =
			summary.usedFraction === null
				? "Quota use unavailable"
				: `${formatPercent(Math.min(1, Math.max(0, summary.usedFraction)))} used`;
		const observed =
			summary.snapshotAt === null ? "" : ` · last quota snapshot ${formatRelativeTime(summary.snapshotAt)}`;
		return (
			<EmptyState
				title="Weekly quota snapshot is incomplete"
				hint={`${used} · reset boundary unavailable${observed}. Local spend cannot be tied to a quota week.`}
			/>
		);
	}

	const usedFraction = summary.usedFraction === null ? null : Math.min(1, Math.max(0, summary.usedFraction));
	const remainingFraction = usedFraction === null ? null : 1 - usedFraction;
	const spent = summary.apiEquivalentSpent ?? 0;
	const spendLabel = summary.unpricedRequests > 0 ? `≥${formatCost(spent)}` : formatCost(spent);
	let estimateContext = "";
	if (summary.status === "stale") {
		estimateContext =
			summary.resetsAt !== null && summary.resetsAt <= Date.now()
				? "window reset; no remaining value estimated"
				: "Snapshot is outside this reset window; estimate unavailable";
	} else if (usedFraction !== null && usedFraction >= 1) {
		estimateContext = "quota fully used at snapshot";
	} else if (summary.estimatedRemaining === null) {
		if (usedFraction === null) estimateContext = "quota use unavailable; estimate unavailable";
		else if ((summary.unpricedRequestsAtSnapshot ?? 0) > 0) {
			const count = summary.unpricedRequestsAtSnapshot ?? 0;
			estimateContext = `${count} unpriced request${count === 1 ? "" : "s"} at snapshot; estimate unavailable`;
		} else if (usedFraction === 0) estimateContext = "no quota use at snapshot; estimate unavailable";
		else estimateContext = "no priced spend at snapshot; estimate unavailable";
	} else if (summary.apiEquivalentSpentAtSnapshot !== null) {
		estimateContext = `estimate based on ${formatCost(summary.apiEquivalentSpentAtSnapshot)} local spend at snapshot`;
	}
	const spendAsOf = summary.spendAsOf === null ? "unknown" : formatTimestamp(summary.spendAsOf);
	const snapshotAge = summary.snapshotAt === null ? "unknown" : formatRelativeTime(summary.snapshotAt);
	const resetContext =
		summary.resetsAt === null || summary.windowStart === null
			? "Reset boundary unavailable"
			: `Quota window ${formatTimestamp(summary.windowStart)} – ${formatTimestamp(summary.resetsAt)}`;

	return (
		<div className="stack" style={{ gap: 14 }}>
			<StatGrid min={170}>
				<Stat label="Quota used" value={usedFraction === null ? "—" : formatPercent(usedFraction)} />
				<Stat label="API-equivalent usage" value={spendLabel} />
				<Stat label="Quota left" value={remainingFraction === null ? "—" : formatPercent(remainingFraction)} />
				<Stat
					label="Est. value left"
					value={summary.estimatedRemaining === null ? "—" : formatCost(summary.estimatedRemaining)}
				/>
			</StatGrid>
			<div className="dim" style={{ whiteSpace: "normal" }}>
				{resetContext} · quota snapshot {formatTimestamp(summary.snapshotAt ?? Date.now())} ({snapshotAge}) ·{" "}
				{estimateContext} · local spend through {spendAsOf}
				{summary.unpricedRequests > 0 &&
					` · ${summary.unpricedRequests} unpriced request${summary.unpricedRequests === 1 ? "" : "s"} excluded`}
			</div>
		</div>
	);
}

function formatTimestamp(timestamp: number): string {
	return format(new Date(timestamp), "MMM d, yyyy HH:mm");
}

function readSelectedProviders(): string[] {
	if (typeof window === "undefined") return DEFAULT_PROVIDERS;
	try {
		const stored = window.localStorage.getItem(PROVIDER_SELECTION_KEY);
		if (stored === null) return DEFAULT_PROVIDERS;
		const parsed: unknown = JSON.parse(stored);
		if (!Array.isArray(parsed)) return DEFAULT_PROVIDERS;
		return [...new Set(parsed.filter((value): value is string => typeof value === "string" && value.length > 0))];
	} catch {
		return DEFAULT_PROVIDERS;
	}
}
