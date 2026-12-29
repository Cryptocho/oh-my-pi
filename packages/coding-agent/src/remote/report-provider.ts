import { Database } from "bun:sqlite";
import {
	computeResetUsageByRange,
	isWeeklyUsageWindow,
	resetUsageHistoryKey,
	RESET_USAGE_RANGES,
	resolveUsedFraction,
	type ResetUsageByRange,
	type UsageLimit,
	type UsageReport,
	usageLimitWindowSeriesId,
} from "@oh-my-pi/pi-ai";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { readTokenThroughput, type TokenThroughput } from "@oh-my-pi/pi-utils/token-throughput";
import {
	getModelDashboardStats,
	getOverviewStats,
	getProviderDashboardStats,
	getTimeRangeConfig,
} from "@oh-my-pi/omp-stats/aggregator";
import { getSpotlightDashboardStats } from "@oh-my-pi/omp-stats/spotlight-aggregator";
import { currentDb, getDailyActivity, initDb, unpricedRequestSql } from "@oh-my-pi/omp-stats/db";
import type {
	AggregatedStats,
	AgentTypeStats,
	DailyActivityPoint,
	ModelPerformancePoint,
	ModelStats,
	ModelTimeSeriesPoint,
	ProviderAggregate,
	SpotlightAgentScope,
	SpotlightDashboardStats,
	SideChannelStats,
	TimeSeriesPoint,
} from "@oh-my-pi/omp-stats/shared-types";
import { loadDailyActivity } from "../stats/activity-client";
import { buildProviderCards } from "../ui/overlays/panels/usage-dashboard-model";
import type { RemoteActor } from "./protocol";

export type DashboardReportRange = "1h" | "24h" | "2d" | "3d" | "7d" | "30d" | "90d" | "all";
export type RemoteReportKind = "usage" | "dashboard" | "throughput";

export interface RemoteReportRequest {
	type: "report";
	id: string;
	computerId: string;
	instanceId: string;
	report: RemoteReportKind;
	range?: DashboardReportRange;
	/** Usage only: explicitly request fresh provider quota reports; initial loads use cached data. */
	refresh?: boolean;
}

export interface RemoteQuotaAmount {
	unit: "percent" | "tokens" | "requests" | "credits" | "usd" | "kwh" | "minutes" | "bytes" | "unknown";
	used?: number;
	limit?: number;
	remaining?: number;
}

export type RemoteQuotaStatus = "ok" | "warning" | "exhausted" | "unknown";

export interface RemoteQuotaWindow {
	label: string;
	windowTag?: string;
	fraction?: number;
	remainingFraction?: number;
	status: RemoteQuotaStatus;
	resetsAt?: number;
	resetLabel?: string;
	expired: boolean;
	amount?: RemoteQuotaAmount;
	/** Present only when this stable/legacy window identity is weekly. */
	weeklyQuota?: true;
	/** Per-account/window estimates; missing keys lack enough observations/baseline. */
	resetUsageByRange?: ResetUsageByRange;
}

export interface RemoteUsageReport {
	snapshotAt: number;
	checkedAt?: number;
	snapshotSource: "session" | "history";
	providers: Array<{
		provider: string;
		name: string;
		status: RemoteQuotaStatus;
		accountCount: number;
		unavailableCount?: number;
		unlimited?: boolean;
		idle?: boolean;
		resetCredits?: { bankedCount: number; redeemableCount: number; soonestExpiryAt?: number };
		windows: RemoteQuotaWindow[];
		accounts: Array<{
			key: string;
			status: "available" | "unavailable";
			windows: RemoteQuotaWindow[];
		}>;
	}>;
	activity: {
		from: string;
		through: string;
		costAvailable: boolean;
		totalRequests: number;
		totalTokens: number;
		totalCost: number;
		daily: Array<{ day: string; requests: number; totalTokens: number; cost: number }>;
	};
	truncated: boolean;
}

export interface RemoteDashboardBreakdown {
	requests: number;
	successfulRequests: number;
	failedRequests: number;
	errorRate: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	apiEquivalentCost: number;
	unpricedRequests: number;
}

export interface RemoteDashboardReport {
	/** Present on hosts that can serve the dedicated live throughput report. */
	supportsThroughput?: true;
	range: DashboardReportRange;
	period: { from: number | null; fromDay?: string | null; through: number; currentDay: string };
	summary: RemoteDashboardBreakdown & {
		cacheRate: number;
		cacheSavings: number;
		costAvailable: boolean;
		activeTimeMs: number;
		avgDurationMs: number | null;
		avgTtftMs: number | null;
		avgTokensPerSecond: number | null;
		costBreakdown: { input: number; output: number; cacheRead: number; cacheWrite: number };
	};
	series: Array<{
		timestamp: number;
		/** Host-local calendar date for daily buckets; absent for shorter intervals. */
		day?: string;
		requests: number;
		errors: number;
		tokens: number;
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		cost: number;
		activeTimeMs: number;
	}>;
	models: RemoteDashboardModel[];
	/** Missing on older hosts. Values are aligned by index with `series` timestamps. */
	modelSeries?: RemoteDashboardModelSeries[];
	modelPerformanceSeries?: RemoteDashboardModelPerformanceSeries[];
	providers: Array<{ provider: string; totals: RemoteDashboardBreakdown }>;
	attribution: Array<{
		kind: "main" | "subagent" | "advisor" | "side-channel";
		name?: string;
		decision?: boolean;
		totals: Omit<
			RemoteDashboardBreakdown,
			"successfulRequests" | "failedRequests" | "errorRate" | "unpricedRequests"
		>;
	}>;
	costSeries: Array<{
		timestamp: number;
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		unpricedRequests: number;
		costAvailable: boolean;
	}>;
	/** Missing when the peer predates Spotlight reporting or its stats source is unavailable. */
	spotlight?: RemoteDashboardSpotlightReport[];
	truncated: boolean;
}

export interface RemoteDashboardModelTotals extends RemoteDashboardBreakdown {
	cacheRate: number;
	cacheSavings: number;
	totalPremiumRequests: number;
	totalAiuNano: number | null;
	firstTimestamp: number;
	lastTimestamp: number;
	avgDurationMs: number | null;
	avgTtftMs: number | null;
	avgTokensPerSecond: number | null;
}

export interface RemoteDashboardModel {
	model: string;
	provider: string;
	totals: RemoteDashboardModelTotals;
	/** Per-day averages over the independent trailing 168h window, including idle days. */
	rollingTokensPerDay?: RemoteDashboardModelTokensPerDay;
}

export interface RemoteDashboardModelTokensPerDay {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
}

export interface RemoteDashboardModelSeries {
	model: string;
	provider: string;
	requests: Array<number | null>;
}

export interface RemoteDashboardModelPerformanceSeries {
	model: string;
	provider: string;
	avgTtftMs: Array<number | null>;
	avgTokensPerSecond: Array<number | null>;
}

export interface RemoteDashboardSpotlightReport {
	agent: SpotlightAgentScope;
	sessions: number;
	holdouts: number;
	scoreFree: number;
	results: number;
	shaped: number;
	savedTokens: number;
	recoveredTokens: number;
	netTokens: RemoteSpotlightEstimate;
	netUsd: RemoteSpotlightEstimate;
	spotlightUsd: number;
	scoringQueries: number;
	scoringPromptTokens: number | null;
	shapeMs: number;
	overhead: {
		shapeMsP50: number | null;
		shapeMsP90: number | null;
		spotlightMsP50: number | null;
		spotlightMsP90: number | null;
		failureRate: number | null;
	};
	activity: Array<{
		timestamp: number;
		results: number;
	}>;
}

export interface RemoteSpotlightEstimate {
	value: number | null;
	lo: number | null;
	hi: number | null;
}

export type RemoteReportReply =
	| {
			type: "report";
			id: string;
			instanceId: string;
			report: "usage";
			data: RemoteUsageReport;
	  }
	| {
			type: "report";
			id: string;
			instanceId: string;
			report: "dashboard";
			data: RemoteDashboardReport;
	  }
	| {
			type: "report";
			id: string;
			instanceId: string;
			report: "throughput";
			data: TokenThroughput;
	  }
	| { type: "error"; id?: string; code: string; message: string };

export interface RemoteReportHandler {
	handle(request: RemoteReportRequest, actor: RemoteActor): Promise<RemoteReportReply>;
}

export interface RemoteUsageSnapshot {
	recordedAt: number;
	provider: string;
	/** Internal grouping key only; never copied to a remote response. */
	accountKey: string;
	/** Internal grouping key only; never copied to a remote response. */
	limitId: string;
	windowLabel: string | null;
	usedFraction: number | null;
	status: string | null;
	resetsAt: number | null;
}

export interface RemoteLiveUsageSnapshot {
	reports: readonly UsageReport[];
	/** Unavailable account identities are intentionally omitted; only provider keys cross the wire. */
	unavailableAccounts: readonly { provider: string }[];
	checkedAt?: number;
}

export interface RemoteLiveUsageSource {
	load(options: { refresh: boolean }): Promise<RemoteLiveUsageSnapshot | undefined>;
}

interface RemoteReportBucket {
	timestamp: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	unpricedRequests: number;
	pricedRequests: number;
	activeTimeMs: number;
}

export interface RemoteDashboardSource {
	overview: {
		overall: AggregatedStats;
		byAgentType: AgentTypeStats[];
		bySideChannel: SideChannelStats[];
		timeSeries: TimeSeriesPoint[];
	};
	models: ModelStats[];
	modelSeries?: ModelTimeSeriesPoint[];
	modelPerformanceSeries?: ModelPerformancePoint[];
	/** Independent trailing-7d model totals, regardless of the requested report range. */
	rollingModels?: ModelStats[];
	providers: ProviderAggregate[];
	costTotals: { input: number; output: number; cacheRead: number; cacheWrite: number };
	activeTimeMs: number;
	costBuckets: RemoteReportBucket[];
	truncated: boolean;
}

export interface RemoteReportStatsSource {
	loadDashboard(range: DashboardReportRange): Promise<RemoteDashboardSource>;
	loadSpotlight?(range: DashboardReportRange, agent: SpotlightAgentScope): Promise<SpotlightDashboardStats>;
	loadActivity(days: number): Promise<DailyActivityPoint[]>;
	/** Refreshes Stats through the same incremental worker used by `/usage`. */
	refresh?(): Promise<void>;
	currentDay?(): Promise<string>;
}

export interface RemoteReportProviderOptions {
	computerId: string;
	instanceId: string;
	stats?: RemoteReportStatsSource;
	usageSnapshots?: () => Promise<readonly RemoteUsageSnapshot[]>;
	liveUsage?: RemoteLiveUsageSource;
}

const DAILY_MS = 24 * 60 * 60 * 1000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_PROVIDERS = 32;
const MAX_ACCOUNTS = 64;
const MAX_WINDOWS = 32;
const MAX_DAILY_ACTIVITY = 365;
const MAX_SERIES = 366;
const MAX_MODELS = 100;
const MAX_ATTRIBUTION = 32;
const ALLOWED_RANGES = new Set<DashboardReportRange>(["1h", "24h", "2d", "3d", "7d", "30d", "90d", "all"]);
const SPOTLIGHT_SCOPES: readonly SpotlightAgentScope[] = ["all", "main", "subagent"];

/**
 * On-demand, local-only reporting over aggregate Stats data and persisted usage
 * snapshots. It never reads provider credentials, transcripts, or request detail.
 */
export class RemoteReportProvider implements RemoteReportHandler {
	readonly #computerId: string;
	readonly #instanceId: string;
	readonly #stats: RemoteReportStatsSource;
	readonly #usageSnapshots: () => Promise<readonly RemoteUsageSnapshot[]>;
	readonly #liveUsage: RemoteLiveUsageSource | undefined;

	constructor(options: RemoteReportProviderOptions) {
		this.#computerId = options.computerId;
		this.#instanceId = options.instanceId;
		this.#stats = options.stats ?? localStatsSource;
		this.#usageSnapshots = options.usageSnapshots ?? (() => readLocalUsageSnapshots(getAgentDbPath()));
		this.#liveUsage = options.liveUsage;
	}

	async handle(request: RemoteReportRequest, actor: RemoteActor): Promise<RemoteReportReply> {
		if (
			!request ||
			request.type !== "report" ||
			typeof request.id !== "string" ||
			request.id.length === 0 ||
			request.id.length > 128 ||
			typeof request.computerId !== "string" ||
			request.computerId.length === 0 ||
			request.computerId.length > 128 ||
			typeof request.instanceId !== "string" ||
			request.instanceId.length === 0 ||
			request.instanceId.length > 128 ||
			(request.range !== undefined && typeof request.range !== "string")
		) {
			return reportError(
				typeof request?.id === "string" ? request.id : undefined,
				"invalid_payload",
				"Invalid report request.",
			);
		}
		if (
			!actor ||
			typeof actor.identityId !== "string" ||
			typeof actor.deviceId !== "string" ||
			typeof actor.connectionId !== "string" ||
			actor.identityId.length === 0 ||
			actor.deviceId.length === 0 ||
			actor.connectionId.length === 0 ||
			actor.identityId.length > 128 ||
			actor.deviceId.length > 128 ||
			actor.connectionId.length > 128
		) {
			return reportError(request.id, "invalid_payload", "Invalid authenticated actor.");
		}
		if (request.computerId !== this.#computerId) {
			return reportError(request.id, "wrong_computer", "The selected computer is unavailable.");
		}
		if (request.instanceId !== this.#instanceId) {
			return reportError(request.id, "instance_offline", "The selected OMP instance is unavailable.");
		}
		if (request.report === "throughput") {
			if (request.range !== undefined || request.refresh !== undefined) {
				return reportError(
					request.id,
					request.range !== undefined ? "invalid_range" : "invalid_payload",
					"Throughput does not accept range or refresh.",
				);
			}
			const data = await readTokenThroughput().catch(() => undefined);
			if (!data) return reportError(request.id, "report_unavailable", "Token throughput is unavailable.");
			return this.#boundedReply({
				type: "report",
				id: request.id,
				instanceId: this.#instanceId,
				report: "throughput",
				data,
			});
		}
		if (request.report !== "usage" && request.report !== "dashboard") {
			return reportError(request.id, "invalid_payload", "Unknown report type.");
		}
		if (request.report === "usage") {
			if (request.range !== undefined)
				return reportError(request.id, "invalid_range", "Usage has no date-range filter.");
			if (request.refresh !== undefined && typeof request.refresh !== "boolean") {
				return reportError(request.id, "invalid_payload", "Invalid refresh flag.");
			}
			const data = await this.#usageReport(request.refresh === true).catch(() => undefined);
			if (!data) return reportError(request.id, "report_unavailable", "Usage data is unavailable.");
			return this.#boundedReply({
				type: "report",
				id: request.id,
				instanceId: this.#instanceId,
				report: "usage",
				data,
			});
		}
		const range = request.range ?? "24h";
		if (!ALLOWED_RANGES.has(range)) return reportError(request.id, "invalid_range", "Unsupported dashboard range.");
		if (request.refresh !== undefined)
			return reportError(request.id, "invalid_payload", "Dashboard does not accept refresh.");
		const data = await this.#dashboardReport(range).catch(() => undefined);
		if (!data) return reportError(request.id, "report_unavailable", "Dashboard data is unavailable.");
		return this.#boundedReply({
			type: "report",
			id: request.id,
			instanceId: this.#instanceId,
			report: "dashboard",
			data,
		});
	}

	async #usageReport(refresh: boolean): Promise<RemoteUsageReport> {
		await this.#refreshStats();
		const nowMs = Date.now();
		const [live, activity, statsDay] = await Promise.all([
			this.#loadLiveUsage(refresh),
			this.#stats.loadActivity(MAX_DAILY_ACTIVITY).catch(() => []),
			this.#stats.currentDay?.().catch(() => undefined),
		]);
		const snapshots = live ? [] : await this.#usageSnapshots().catch(() => []);
		const through = statsDay ? safeText(statsDay, 10) : localDate(nowMs);
		const from = localDateDaysBefore(through, MAX_DAILY_ACTIVITY - 1);
		const orderedActivity = activity
			.filter(point => point.day >= from && point.day <= through)
			.slice(-MAX_DAILY_ACTIVITY)
			.map(point => ({
				day: safeText(point.day, 10),
				requests: safeCount(point.requests),
				totalTokens: safeCount(point.totalTokens),
				cost: safeNumber(point.cost),
			}));
		const resetUsage = computeResetUsageByRange(snapshots, nowMs);
		const liveReport = live ? toLiveUsageReport(live, nowMs) : undefined;
		const grouped = liveReport ? undefined : groupUsageSnapshots(snapshots, nowMs, resetUsage);
		const activityRequests = orderedActivity.reduce((total, point) => total + point.requests, 0);
		const activityTokens = orderedActivity.reduce((total, point) => total + point.totalTokens, 0);
		const activityCost = orderedActivity.reduce((total, point) => total + point.cost, 0);
		return {
			snapshotAt:
				liveReport?.snapshotAt ??
				snapshots.reduce((latest, snapshot) => Math.max(latest, safeCount(snapshot.recordedAt)), 0),
			...(liveReport?.checkedAt !== undefined ? { checkedAt: liveReport.checkedAt } : {}),
			snapshotSource: liveReport ? "session" : "history",
			providers: liveReport?.providers ?? grouped?.providers ?? [],
			activity: {
				from,
				through,
				costAvailable: activityCost !== 0,
				totalRequests: safeCount(activityRequests),
				totalTokens: safeCount(activityTokens),
				totalCost: safeNumber(activityCost),
				daily: orderedActivity,
			},
			truncated: (liveReport?.truncated ?? grouped?.truncated ?? false) || activity.length > MAX_DAILY_ACTIVITY,
		};
	}

	async #loadLiveUsage(refresh: boolean): Promise<RemoteLiveUsageSnapshot | undefined> {
		if (!this.#liveUsage) return undefined;
		if (refresh) {
			try {
				const fresh = await this.#liveUsage.load({ refresh: true });
				if (fresh) return fresh;
			} catch {
				// A provider failure does not hide the last known quota snapshot.
			}
		}
		try {
			return await this.#liveUsage.load({ refresh: false });
		} catch {
			return undefined;
		}
	}

	async #refreshStats(): Promise<void> {
		try {
			await this.#stats.refresh?.();
		} catch {
			// Keep the cached Stats DB report when incremental session sync is unavailable.
		}
	}

	async #dashboardReport(range: DashboardReportRange): Promise<RemoteDashboardReport> {
		await this.#refreshStats();
		const [source, spotlightResults] = await Promise.all([
			this.#stats.loadDashboard(range),
			Promise.all(
				SPOTLIGHT_SCOPES.map(async agent => {
					try {
						const stats = await this.#stats.loadSpotlight?.(range, agent);
						return stats
							? { report: mapSpotlightReport(stats, agent), truncated: stats.series.length > MAX_SERIES }
							: undefined;
					} catch {
						return undefined;
					}
				}),
			),
		]);
		const spotlight = spotlightResults.filter(
			(item): item is { report: RemoteDashboardSpotlightReport; truncated: boolean } => item !== undefined,
		);
		const period = getTimeRangeConfig(range);
		const currentDay = await this.#stats.currentDay?.().catch(() => undefined);
		const overall = source.overview.overall;
		const summary = mapAggregated(overall);
		const costs = source.costTotals;
		const costAvailable = summary.requests > summary.unpricedRequests;
		const byTime = new Map(source.costBuckets.map(bucket => [bucket.timestamp, bucket]));
		const selectedModels = source.models.slice(0, MAX_MODELS);
		const modelKeys = new Set(selectedModels.map(model => modelProviderKey(model.model, model.provider)));
		const overviewSeries = source.overview.timeSeries.slice(-MAX_SERIES);
		const timestamps = overviewSeries.map(point => point.timestamp);
		const timestampKeys = new Set(timestamps);
		const modelSeriesDropped = (source.modelSeries ?? []).some(
			point => !modelKeys.has(modelProviderKey(point.model, point.provider)) || !timestampKeys.has(point.timestamp),
		);
		const modelPerformanceSeriesDropped = (source.modelPerformanceSeries ?? []).some(
			point => !modelKeys.has(modelProviderKey(point.model, point.provider)) || !timestampKeys.has(point.timestamp),
		);
		const requestSeries = buildModelSeriesValues(source.modelSeries ?? [], selectedModels, timestamps, point =>
			safeCount(point.requests),
		);
		const ttftSeries = buildModelSeriesValues(
			source.modelPerformanceSeries ?? [],
			selectedModels,
			timestamps,
			point => safeNullable(point.avgTtft),
		);
		const tokensPerSecondSeries = buildModelSeriesValues(
			source.modelPerformanceSeries ?? [],
			selectedModels,
			timestamps,
			point => safeNullable(point.avgTokensPerSecond),
		);
		const modelSeries = requestSeries.map(({ model, provider, values }) => ({ model, provider, requests: values }));
		const modelPerformanceSeries = selectedModels.map((model, index) => ({
			model: safeText(model.model, 96),
			provider: safeText(model.provider, 64),
			avgTtftMs: ttftSeries[index]?.values ?? [],
			avgTokensPerSecond: tokensPerSecondSeries[index]?.values ?? [],
		}));
		const rollingModels = source.rollingModels
			? new Map(source.rollingModels.map(model => [modelProviderKey(model.model, model.provider), model]))
			: undefined;
		const series = overviewSeries.map(point => ({
			timestamp: safeCount(point.timestamp),
			...(period.bucketMs === DAILY_MS ? { day: localDate(point.timestamp) } : {}),
			requests: safeCount(point.requests),
			errors: safeCount(point.errors),
			tokens: safeCount(point.tokens),
			inputTokens: safeCount(byTime.get(point.timestamp)?.inputTokens ?? 0),
			outputTokens: safeCount(byTime.get(point.timestamp)?.outputTokens ?? 0),
			cacheReadTokens: safeCount(byTime.get(point.timestamp)?.cacheReadTokens ?? 0),
			cacheWriteTokens: safeCount(byTime.get(point.timestamp)?.cacheWriteTokens ?? 0),
			cost: safeNumber(point.cost),
			activeTimeMs: safeCount(byTime.get(point.timestamp)?.activeTimeMs ?? 0),
		}));
		const models = selectedModels.map(model => ({
			model: safeText(model.model, 96),
			provider: safeText(model.provider, 64),
			totals: {
				...mapAggregated(model),
				cacheRate: safeNumber(model.cacheRate),
				cacheSavings: safeNumber(model.cacheSavings),
				totalPremiumRequests: safeNumber(model.totalPremiumRequests),
				totalAiuNano: model.totalAiuNano === null ? null : safeCount(model.totalAiuNano),
				firstTimestamp: safeCount(model.firstTimestamp),
				lastTimestamp: safeCount(model.lastTimestamp),
				avgDurationMs: safeNullable(model.avgDuration),
				avgTtftMs: safeNullable(model.avgTtft),
				avgTokensPerSecond: safeNullable(model.avgTokensPerSecond),
			},
			...(rollingModels
				? {
						rollingTokensPerDay: mapModelTokensPerDay(
							rollingModels.get(modelProviderKey(model.model, model.provider)),
						),
					}
				: {}),
		}));
		const providers = source.providers.slice(0, MAX_PROVIDERS).map(provider => ({
			provider: safeText(provider.provider, 64),
			totals: mapProviderAggregate(provider),
		}));
		const attribution = [
			...source.overview.byAgentType.map(item => ({
				kind: item.agentType,
				totals: mapUsageTotals(item),
			})),
			...source.overview.bySideChannel.map(item => ({
				kind: "side-channel" as const,
				name: safeText(item.category, 64),
				decision: item.decision,
				totals: mapUsageTotals(item),
			})),
		].slice(0, MAX_ATTRIBUTION);
		const costSeries = source.costBuckets.slice(-MAX_SERIES).map(bucket => ({
			timestamp: bucket.timestamp,
			input: safeNumber(bucket.input),
			output: safeNumber(bucket.output),
			cacheRead: safeNumber(bucket.cacheRead),
			cacheWrite: safeNumber(bucket.cacheWrite),
			unpricedRequests: safeCount(bucket.unpricedRequests),
			costAvailable: safeCount(bucket.pricedRequests) > 0,
		}));
		const allLengths =
			source.overview.timeSeries.length > MAX_SERIES ||
			source.models.length > MAX_MODELS ||
			modelSeriesDropped ||
			modelPerformanceSeriesDropped ||
			source.providers.length > MAX_PROVIDERS ||
			source.overview.byAgentType.length + source.overview.bySideChannel.length > MAX_ATTRIBUTION ||
			spotlight.some(item => item.truncated);
		return {
			supportsThroughput: true,
			range,
			period: {
				from: period.cutoff,
				fromDay: period.bucketMs === DAILY_MS && period.cutoff !== null ? localDate(period.cutoff) : null,
				through: Date.now(),
				currentDay: currentDay ?? localDate(Date.now()),
			},
			summary: {
				...summary,
				cacheRate: safeNumber(overall.cacheRate),
				cacheSavings: safeNumber(overall.cacheSavings),
				costAvailable,
				activeTimeMs: safeCount(source.activeTimeMs),
				avgDurationMs: safeNullable(overall.avgDuration),
				avgTtftMs: safeNullable(overall.avgTtft),
				avgTokensPerSecond: safeNullable(overall.avgTokensPerSecond),
				costBreakdown: {
					input: safeNumber(costs.input),
					output: safeNumber(costs.output),
					cacheRead: safeNumber(costs.cacheRead),
					cacheWrite: safeNumber(costs.cacheWrite),
				},
			},
			series,
			models,
			...(source.modelSeries && source.modelPerformanceSeries ? { modelSeries, modelPerformanceSeries } : {}),
			providers,
			attribution,
			costSeries,
			...(spotlight.length > 0 ? { spotlight: spotlight.map(item => item.report) } : {}),
			truncated: source.truncated || allLengths,
		};
	}

	#boundedReply(reply: Extract<RemoteReportReply, { type: "report" }>): RemoteReportReply {
		if (byteLength(reply) <= MAX_RESPONSE_BYTES) return reply;
		if (reply.report === "throughput") {
			return reportError(reply.id, "report_too_large", "The report exceeds the response limit.");
		}
		reply.data.truncated = true;
		if (reply.report === "usage") {
			reply.data.providers = reply.data.providers.slice(0, 8);
			for (const provider of reply.data.providers) {
				provider.accounts = provider.accounts.slice(0, 8);
				provider.windows = provider.windows.slice(0, 8);
				for (const account of provider.accounts) account.windows = account.windows.slice(0, 8);
			}
		} else {
			reply.data.series = reply.data.series.slice(-180);
			reply.data.costSeries = reply.data.costSeries.slice(-180);
			reply.data.models = reply.data.models.slice(0, 50);
			reply.data.modelSeries = undefined;
			reply.data.modelPerformanceSeries = undefined;
			reply.data.providers = reply.data.providers.slice(0, 24);
			reply.data.attribution = reply.data.attribution.slice(0, 16);
		}
		return byteLength(reply) <= MAX_RESPONSE_BYTES
			? reply
			: reportError(reply.id, "report_too_large", "The report exceeds the response limit.");
	}
}

const localStatsSource: RemoteReportStatsSource = {
	async refresh() {
		await loadDailyActivity(() => {});
	},
	async loadDashboard(range) {
		const modelDashboardRequest = getModelDashboardStats(range);
		const rollingModelsRequest = range === "7d" ? modelDashboardRequest : getModelDashboardStats("7d");
		const [overview, modelDashboard, providerDashboard, rollingModels] = await Promise.all([
			getOverviewStats(range),
			modelDashboardRequest,
			getProviderDashboardStats(range),
			rollingModelsRequest,
		]);
		const details = await readLocalCostBuckets(range);
		return {
			overview,
			models: modelDashboard.byModel,
			modelSeries: modelDashboard.modelSeries,
			modelPerformanceSeries: modelDashboard.modelPerformanceSeries,
			rollingModels: rollingModels.byModel,
			providers: providerDashboard.providers,
			costTotals: details.totals,
			activeTimeMs: details.activeTimeMs,
			costBuckets: details.buckets,
			truncated: details.truncated,
		};
	},
	async loadSpotlight(range, agent) {
		return await getSpotlightDashboardStats(range, agent);
	},
	async loadActivity(days) {
		return await getDailyActivity(Math.min(MAX_DAILY_ACTIVITY, Math.max(1, Math.floor(days))));
	},
	async currentDay() {
		const database = await initDb();
		const row = database.query("SELECT date('now', 'localtime') AS day").get() as { day: string };
		return row.day;
	},
};

async function readLocalUsageSnapshots(dbPath: string): Promise<RemoteUsageSnapshot[]> {
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true });
		db.run("PRAGMA busy_timeout = 5000");
		return db
			.query(
				`SELECT recorded_at, provider, account_key, limit_id, window_label, used_fraction, status, resets_at
				 FROM usage_history
				 ORDER BY recorded_at DESC`,
			)
			.all()
			.map(row => {
				const value = row as {
					recorded_at: number;
					provider: string;
					account_key: string;
					limit_id: string;
					window_label: string | null;
					used_fraction: number | null;
					status: string | null;
					resets_at: number | null;
				};
				return {
					recordedAt: value.recorded_at,
					provider: value.provider,
					accountKey: value.account_key,
					limitId: value.limit_id,
					windowLabel: value.window_label,
					usedFraction: value.used_fraction,
					status: value.status,
					resetsAt: value.resets_at,
				};
			});
	} catch {
		return [];
	} finally {
		db?.close();
	}
}

function toLiveUsageReport(
	snapshot: RemoteLiveUsageSnapshot,
	nowMs: number,
): Pick<RemoteUsageReport, "snapshotAt" | "checkedAt" | "providers" | "truncated"> {
	const reports = snapshot.reports.slice(0, MAX_ACCOUNTS);
	const unavailableAccounts = snapshot.unavailableAccounts.slice(0, MAX_ACCOUNTS);
	const unavailableCards = unavailableAccounts.map(account => ({
		provider: safeText(account.provider, 64),
		label: "Unavailable account",
	}));
	const cards = buildProviderCards(reports, nowMs, unavailableCards);
	const reportsByProvider = new Map<string, UsageReport[]>();
	for (const report of reports) {
		const provider = safeText(report.provider, 64);
		let group = reportsByProvider.get(provider);
		if (!group) reportsByProvider.set(provider, (group = []));
		group.push(report);
	}
	const unavailableByProvider = new Map<string, number>();
	for (const account of snapshot.unavailableAccounts) {
		const provider = safeText(account.provider, 64);
		unavailableByProvider.set(provider, (unavailableByProvider.get(provider) ?? 0) + 1);
	}
	let accountDetailsCount = 0;
	let truncated =
		snapshot.reports.length > reports.length || snapshot.unavailableAccounts.length > unavailableAccounts.length;
	const providers: RemoteUsageReport["providers"] = [];
	for (const card of cards.slice(0, MAX_PROVIDERS)) {
		const provider = safeText(card.provider, 64);
		const accounts: RemoteUsageReport["providers"][number]["accounts"] = [];
		for (const [index, report] of (reportsByProvider.get(provider) ?? []).entries()) {
			if (accountDetailsCount >= MAX_ACCOUNTS) {
				truncated = true;
				break;
			}
			accountDetailsCount++;
			const windows = report.limits
				.slice(0, MAX_WINDOWS)
				.map((limit, windowIndex) => toLiveQuotaWindow(limit, windowIndex, nowMs));
			if (report.limits.length > MAX_WINDOWS) truncated = true;
			accounts.push({ key: `account-${index + 1}`, status: "available", windows });
		}
		const missing = unavailableByProvider.get(provider) ?? 0;
		for (let index = 0; index < missing; index++) {
			if (accountDetailsCount >= MAX_ACCOUNTS) {
				truncated = true;
				break;
			}
			accountDetailsCount++;
			accounts.push({
				key: `account-${(reportsByProvider.get(provider)?.length ?? 0) + index + 1}`,
				status: "unavailable",
				windows: [],
			});
		}
		const accountWindows = (reportsByProvider.get(provider) ?? []).flatMap(report =>
			report.limits.slice(0, MAX_WINDOWS).map((limit, index) => toLiveQuotaWindow(limit, index, nowMs)),
		);
		const windows = card.windows
			.slice(0, MAX_WINDOWS)
			.map((window, index) => toProviderQuotaWindow(window, index, nowMs, accountWindows));
		if (card.windows.length > MAX_WINDOWS) truncated = true;
		const resetCredits = card.resetCredits;
		providers.push({
			provider,
			name: safeText(card.name, 64),
			status:
				windows.length === 0 && card.unlimited ? "ok" : aggregateQuotaStatus(windows.map(window => window.status)),
			accountCount: safeCount(card.accounts),
			unavailableCount: safeCount(card.unavailableAccounts.length),
			unlimited: card.unlimited,
			idle: card.idle,
			...(resetCredits
				? {
						resetCredits: {
							bankedCount: safeCount(resetCredits.bankedCount),
							redeemableCount: safeCount(resetCredits.redeemableCount),
							...(resetCredits.soonestExpiryMs !== undefined
								? { soonestExpiryAt: safeNumber(nowMs + resetCredits.soonestExpiryMs) }
								: {}),
						},
					}
				: {}),
			windows,
			accounts,
		});
	}
	if (cards.length > MAX_PROVIDERS) truncated = true;
	const snapshotAt = reports.reduce((latest, report) => Math.max(latest, safeCount(report.fetchedAt)), 0);
	const checkedAt = safeCount(snapshot.checkedAt);
	return { snapshotAt, ...(checkedAt > 0 ? { checkedAt } : {}), providers, truncated };
}

function toLiveQuotaWindow(limit: UsageLimit, index: number, nowMs: number): RemoteQuotaWindow {
	const fraction = resolveUsedFraction(limit);
	const resetsAt = finiteOrUndefined(limit.window?.resetsAt);
	const windowTag = safeQuotaTag(limit.window?.label ?? limit.window?.id ?? limit.scope.windowId ?? null);
	const amount = toRemoteQuotaAmount(limit.amount);
	const weeklyQuota = isWeeklyUsageWindow(
		limit.window?.id ?? limit.scope.windowId,
		limit.window?.durationMs,
		limit.window?.label,
	);
	const resetUsageByRange = weeklyQuota ? safeResetUsageByRange(limit.resetUsageByRange) : undefined;
	return {
		label: `Quota ${index + 1}`,
		...(windowTag ? { windowTag } : {}),
		...(fraction !== undefined ? { fraction, remainingFraction: remainingFraction(fraction) } : {}),
		status: normalizeQuotaStatus(limit.status ?? null, fraction ?? null),
		...(resetsAt !== undefined ? { resetsAt: safeCount(resetsAt) } : {}),
		...(safeQuotaTag(limit.window?.resetLabel ?? null)
			? { resetLabel: safeQuotaTag(limit.window?.resetLabel ?? null) }
			: {}),
		expired: resetsAt !== undefined && resetsAt <= nowMs,
		...(amount ? { amount } : {}),
		...(weeklyQuota ? { weeklyQuota: true } : {}),
		...(resetUsageByRange ? { resetUsageByRange } : {}),
	};
}

function toProviderQuotaWindow(
	window: ReturnType<typeof buildProviderCards>[number]["windows"][number],
	index: number,
	nowMs: number,
	accountWindows: readonly RemoteQuotaWindow[],
): RemoteQuotaWindow {
	const fraction = finiteOrUndefined(window.fraction);
	const resetsAt =
		finiteOrUndefined(window.allowance?.window?.resetsAt) ??
		(window.resetMs !== undefined ? nowMs + window.resetMs : undefined);
	const windowTag = safeQuotaTag(window.windowTag ?? window.allowance?.window?.label ?? null);
	const amount = window.allowance ? toRemoteQuotaAmount(window.allowance.amount) : undefined;
	const resetLabel = safeQuotaTag(window.allowance?.window?.resetLabel ?? null);
	const matches = accountWindows.filter(candidate =>
		windowTag
			? candidate.windowTag === windowTag
			: fraction !== undefined &&
				candidate.fraction !== undefined &&
				Math.abs(candidate.fraction - fraction) < 0.000_001,
	);
	const expired =
		resetsAt !== undefined
			? resetsAt <= nowMs
			: matches.length > 0
				? matches.every(candidate => candidate.expired)
				: accountWindows.length > 0 && accountWindows.every(candidate => candidate.expired);
	return {
		label: `Quota ${index + 1}`,
		...(windowTag ? { windowTag } : {}),
		...(fraction !== undefined ? { fraction, remainingFraction: remainingFraction(fraction) } : {}),
		status: normalizeQuotaStatus(window.status ?? null, fraction ?? null),
		...(resetsAt !== undefined ? { resetsAt: safeCount(resetsAt) } : {}),
		...(resetLabel ? { resetLabel } : {}),
		expired,
		...(amount ? { amount } : {}),
	};
}

function toRemoteQuotaAmount(amount: UsageLimit["amount"]): RemoteQuotaAmount | undefined {
	const used = finiteOrUndefined(amount.used);
	const limit = finiteOrUndefined(amount.limit);
	const remaining = finiteOrUndefined(amount.remaining);
	if (used === undefined && limit === undefined && remaining === undefined) return undefined;
	return {
		unit: amount.unit,
		...(used !== undefined ? { used } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(remaining !== undefined ? { remaining } : {}),
	};
}

function groupUsageSnapshots(
	snapshots: readonly RemoteUsageSnapshot[],
	nowMs: number,
	resetUsage: ReadonlyMap<string, ResetUsageByRange>,
): {
	providers: RemoteUsageReport["providers"];
	truncated: boolean;
} {
	const latest = new Map<string, RemoteUsageSnapshot>();
	const resetUsageByNormalizedKey = new Map<string, ResetUsageByRange>();
	const recent = [...snapshots].sort((a, b) => safeNumber(b.recordedAt) - safeNumber(a.recordedAt));
	for (const snapshot of recent) {
		const normalized: RemoteUsageSnapshot = {
			recordedAt: safeCount(snapshot.recordedAt),
			provider: safeText(snapshot.provider, 64),
			accountKey: safeInternalKey(snapshot.accountKey),
			limitId: safeInternalKey(snapshot.limitId),
			windowLabel: safeQuotaTag(snapshot.windowLabel) ?? null,
			usedFraction: finiteOrUndefined(snapshot.usedFraction) ?? null,
			status: snapshot.status,
			resetsAt: finiteOrUndefined(snapshot.resetsAt) ?? null,
		};
		const key = resetUsageHistoryKey(
			normalized.provider,
			normalized.accountKey,
			normalized.limitId,
			normalized.windowLabel,
		);
		const resetUsageByRange = resetUsage.get(
			resetUsageHistoryKey(snapshot.provider, snapshot.accountKey, snapshot.limitId, snapshot.windowLabel),
		);
		if (resetUsageByRange) resetUsageByNormalizedKey.set(key, resetUsageByRange);
		if (!latest.has(key)) latest.set(key, normalized);
	}
	const grouped = new Map<string, Map<string, RemoteUsageSnapshot[]>>();
	for (const snapshot of latest.values()) {
		const provider = safeText(snapshot.provider, 64);
		let accounts = grouped.get(provider);
		if (!accounts) grouped.set(provider, (accounts = new Map()));
		const account = snapshot.accountKey;
		let windows = accounts.get(account);
		if (!windows) accounts.set(account, (windows = []));
		windows.push(snapshot);
	}
	const sortedProviders = [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right));
	let accountsSeen = 0;
	let truncated = sortedProviders.length > MAX_PROVIDERS;
	const providers: RemoteUsageReport["providers"] = [];
	for (const [provider, accountMap] of sortedProviders.slice(0, MAX_PROVIDERS)) {
		const sortedAccounts = [...accountMap.entries()].sort(([left], [right]) => left.localeCompare(right));
		const accounts: RemoteUsageReport["providers"][number]["accounts"] = [];
		for (const [, rows] of sortedAccounts) {
			if (accountsSeen >= MAX_ACCOUNTS) {
				truncated = true;
				break;
			}
			accountsSeen++;
			const windows = rows
				.sort((left, right) => safeNumber(right.usedFraction) - safeNumber(left.usedFraction))
				.slice(0, MAX_WINDOWS)
				.map(snapshot =>
					toQuotaWindow(
						snapshot,
						nowMs,
						resetUsageByNormalizedKey.get(
							resetUsageHistoryKey(
								snapshot.provider,
								snapshot.accountKey,
								snapshot.limitId,
								snapshot.windowLabel,
							),
						),
					),
				);
			if (rows.length > MAX_WINDOWS) truncated = true;
			accounts.push({ key: `account-${accountsSeen}`, status: "available", windows });
		}
		const merged = new Map<string, RemoteUsageSnapshot[]>();
		for (const [, rows] of sortedAccounts.slice(0, accounts.length)) {
			for (const row of rows.slice(0, MAX_WINDOWS)) {
				const signature = `${usageLimitWindowSeriesId(row.limitId, row.windowLabel)}\u0000${safeQuotaTag(row.windowLabel) ?? ""}`;
				let matches = merged.get(signature);
				if (!matches) merged.set(signature, (matches = []));
				matches.push(row);
			}
		}
		const windows = [...merged.values()]
			.map(rows => aggregateQuotaRows(rows, nowMs))
			.sort((a, b) => (b.fraction ?? -1) - (a.fraction ?? -1));
		if (windows.length > MAX_WINDOWS) truncated = true;
		const fractions = windows.map(window => window.fraction).filter((value): value is number => value !== undefined);
		providers.push({
			provider,
			name: safeText(providerDisplayName(provider), 64),
			status: aggregateQuotaStatus(windows.map(window => window.status)),
			accountCount: accounts.length,
			...(windows.length === 0 ? {} : { unlimited: false }),
			...(fractions.length > 0 ? { idle: fractions.every(fraction => fraction < 0.005) } : {}),
			windows: windows.slice(0, MAX_WINDOWS),
			accounts,
		});
		if (sortedAccounts.length > accounts.length) truncated = true;
	}
	return { providers, truncated };
}

function toQuotaWindow(
	snapshot: RemoteUsageSnapshot,
	nowMs: number,
	resetUsageByRange?: ResetUsageByRange,
): RemoteQuotaWindow {
	const fraction = finiteOrUndefined(snapshot.usedFraction);
	const resetsAt = finiteOrUndefined(snapshot.resetsAt);
	const weeklyQuota = isWeeklyUsageWindow(undefined, undefined, snapshot.windowLabel);
	const safeResetUsage = weeklyQuota ? safeResetUsageByRange(resetUsageByRange) : undefined;
	return {
		label: safeQuotaTag(snapshot.windowLabel) ?? "Usage quota",
		...(safeQuotaTag(snapshot.windowLabel) ? { windowTag: safeQuotaTag(snapshot.windowLabel) } : {}),
		...(fraction !== undefined ? { fraction, remainingFraction: remainingFraction(fraction) } : {}),
		status: normalizeQuotaStatus(snapshot.status, snapshot.usedFraction),
		...(resetsAt !== undefined ? { resetsAt: safeCount(resetsAt) } : {}),
		expired: resetsAt !== undefined && resetsAt <= nowMs,
		...(weeklyQuota ? { weeklyQuota: true } : {}),
		...(safeResetUsage ? { resetUsageByRange: safeResetUsage } : {}),
	};
}

function safeResetUsageByRange(value: ResetUsageByRange | undefined): ResetUsageByRange | undefined {
	if (!value) return undefined;
	const result: ResetUsageByRange = {};
	for (const range of RESET_USAGE_RANGES) {
		const estimate = value[range];
		if (
			estimate &&
			Number.isFinite(estimate.consumed) &&
			Number.isFinite(estimate.perDay) &&
			Number.isFinite(estimate.utilization) &&
			Number.isFinite(estimate.unusedAtResets) &&
			Number.isInteger(estimate.cycles) &&
			estimate.cycles >= 0 &&
			Number.isFinite(estimate.days) &&
			estimate.days > 0
		) {
			result[range] = {
				consumed: Math.max(0, estimate.consumed),
				perDay: Math.max(0, estimate.perDay),
				utilization: Math.max(0, estimate.utilization),
				unusedAtResets: Math.max(0, estimate.unusedAtResets),
				cycles: safeCount(estimate.cycles),
				days: estimate.days,
			};
		}
	}
	if (Object.keys(result).length === 0) {
		return undefined;
	}
	return result;
}

function aggregateQuotaRows(rows: readonly RemoteUsageSnapshot[], nowMs: number): RemoteQuotaWindow {
	const fractions = rows
		.map(row => finiteOrUndefined(row.usedFraction))
		.filter((value): value is number => value !== undefined);
	const fullest = rows.reduce((best, row) =>
		safeNumber(row.usedFraction) > safeNumber(best.usedFraction) ? row : best,
	);
	const windowTag = safeQuotaTag(fullest.windowLabel);
	const resetsAt = finiteOrUndefined(fullest.resetsAt);
	const fraction =
		fractions.length > 0 ? fractions.reduce((total, value) => total + value, 0) / fractions.length : undefined;
	return {
		label: windowTag ?? "Usage quota",
		...(windowTag ? { windowTag } : {}),
		...(fraction !== undefined ? { fraction, remainingFraction: remainingFraction(fraction) } : {}),
		status: aggregateQuotaStatus(rows.map(row => normalizeQuotaStatus(row.status, row.usedFraction))),
		...(resetsAt !== undefined ? { resetsAt: safeCount(resetsAt) } : {}),
		expired: resetsAt !== undefined && resetsAt <= nowMs,
	};
}

function normalizeQuotaStatus(status: string | null, fraction: number | null): RemoteQuotaStatus {
	const usedFraction = finiteOrUndefined(fraction);
	if (status === "exhausted" || (usedFraction !== undefined && usedFraction >= 0.999)) return "exhausted";
	if (status === "warning") return "warning";
	if (status === "ok") return "ok";
	return "unknown";
}

function mapSpotlightReport(
	stats: SpotlightDashboardStats,
	agent: SpotlightAgentScope,
): RemoteDashboardSpotlightReport {
	return {
		agent,
		sessions: safeCount(stats.sessions),
		holdouts: safeCount(stats.holdouts),
		scoreFree: safeCount(stats.scoreFree),
		results: safeCount(stats.gross.results),
		shaped: safeCount(stats.gross.shaped),
		savedTokens: safeNumber(stats.gross.savedTokens),
		recoveredTokens: safeCount(stats.clawback.tokens),
		netTokens:
			stats.holdouts > 0 ? mapSpotlightEstimate(stats.adjusted.netTokens) : { value: null, lo: null, hi: null },
		netUsd: stats.holdouts > 0 ? mapSpotlightEstimate(stats.adjusted.netUsd) : { value: null, lo: null, hi: null },
		spotlightUsd: safeNumber(stats.overhead.spotlightUsd),
		scoringQueries: safeCount(stats.overhead.scoringQueries),
		scoringPromptTokens: safeNullable(stats.overhead.scoringPromptTokens),
		shapeMs: safeCount(stats.compounding.shapeMs),
		overhead: {
			shapeMsP50: safeNullable(stats.overhead.shapeMsP50),
			shapeMsP90: safeNullable(stats.overhead.shapeMsP90),
			spotlightMsP50: safeNullable(stats.overhead.spotlightMsP50),
			spotlightMsP90: safeNullable(stats.overhead.spotlightMsP90),
			failureRate: safeNullable(stats.overhead.failureRate),
		},
		activity: stats.series.slice(-MAX_SERIES).map(point => ({
			timestamp: safeCount(point.timestamp),
			results: safeCount(point.results),
		})),
	};
}

function mapSpotlightEstimate(estimate: SpotlightDashboardStats["adjusted"]["netTokens"]): RemoteSpotlightEstimate {
	return {
		value: safeNullable(estimate.value),
		lo: safeNullable(estimate.lo),
		hi: safeNullable(estimate.hi),
	};
}

function aggregateQuotaStatus(statuses: readonly RemoteQuotaStatus[]): RemoteQuotaStatus {
	if (statuses.includes("ok"))
		return statuses.some(status => status === "warning" || status === "exhausted") ? "warning" : "ok";
	if (statuses.includes("warning")) return "warning";
	if (statuses.includes("exhausted")) return "exhausted";
	return "unknown";
}

function mapAggregated(stats: AggregatedStats): RemoteDashboardBreakdown {
	return {
		requests: safeCount(stats.totalRequests),
		successfulRequests: safeCount(stats.successfulRequests),
		failedRequests: safeCount(stats.failedRequests),
		errorRate: safeNumber(stats.errorRate),
		inputTokens: safeCount(stats.totalInputTokens),
		outputTokens: safeCount(stats.totalOutputTokens),
		cacheReadTokens: safeCount(stats.totalCacheReadTokens),
		cacheWriteTokens: safeCount(stats.totalCacheWriteTokens),
		apiEquivalentCost: safeNumber(stats.totalCost),
		unpricedRequests: safeCount(stats.unpricedRequests),
	};
}

function modelProviderKey(model: string, provider: string): string {
	return JSON.stringify([model, provider]);
}

function buildModelSeriesValues<T extends { model: string; provider: string; timestamp: number }, V>(
	points: readonly T[],
	models: readonly Pick<ModelStats, "model" | "provider">[],
	timestamps: readonly number[],
	value: (point: T) => V,
): Array<{ model: string; provider: string; values: Array<V | null> }> {
	const timestampIndex = new Map(timestamps.map((timestamp, index) => [timestamp, index]));
	const values = new Map(
		models.map(model => [
			modelProviderKey(model.model, model.provider),
			new Array<V | null>(timestamps.length).fill(null),
		]),
	);
	for (const point of points) {
		const index = timestampIndex.get(point.timestamp);
		const row = values.get(modelProviderKey(point.model, point.provider));
		if (index !== undefined && row) row[index] = value(point);
	}
	return models.map(model => ({
		model: model.model,
		provider: model.provider,
		values: values.get(modelProviderKey(model.model, model.provider)) ?? [],
	}));
}

function mapModelTokensPerDay(model: ModelStats | undefined): RemoteDashboardModelTokensPerDay {
	const inputTokens = safeNumber(model?.totalInputTokens) / 7;
	const outputTokens = safeNumber(model?.totalOutputTokens) / 7;
	const cacheReadTokens = safeNumber(model?.totalCacheReadTokens) / 7;
	const cacheWriteTokens = safeNumber(model?.totalCacheWriteTokens) / 7;
	return {
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
	};
}

function mapUsageTotals(
	stats: AgentTypeStats | SideChannelStats,
): Omit<RemoteDashboardBreakdown, "successfulRequests" | "failedRequests" | "errorRate" | "unpricedRequests"> {
	const requests = safeCount(stats.totalRequests);
	return {
		requests,
		inputTokens: safeCount(stats.totalInputTokens),
		outputTokens: safeCount(stats.totalOutputTokens),
		cacheReadTokens: safeCount(stats.totalCacheReadTokens),
		cacheWriteTokens: safeCount(stats.totalCacheWriteTokens),
		apiEquivalentCost: safeNumber(stats.totalCost),
	};
}

function mapProviderAggregate(stats: ProviderAggregate): RemoteDashboardBreakdown {
	const requests = safeCount(stats.totalRequests);
	const failedRequests = safeCount(stats.failedRequests);
	return {
		requests,
		successfulRequests: Math.max(0, requests - failedRequests),
		failedRequests,
		errorRate: requests > 0 ? failedRequests / requests : 0,
		inputTokens: safeCount(stats.totalInputTokens),
		outputTokens: safeCount(stats.totalOutputTokens),
		cacheReadTokens: safeCount(stats.totalCacheReadTokens),
		cacheWriteTokens: safeCount(stats.totalCacheWriteTokens),
		apiEquivalentCost: safeNumber(stats.totalCost),
		unpricedRequests: safeCount(stats.unpricedRequests),
	};
}

function readLocalCostBuckets(range: DashboardReportRange): Promise<{
	totals: RemoteDashboardSource["costTotals"];
	activeTimeMs: number;
	buckets: RemoteReportBucket[];
	truncated: boolean;
}> {
	const window = getTimeRangeConfig(range);
	return initDb().then(database => {
		const db = currentDb() ?? database;
		const where = window.cutoff === null ? "" : "WHERE timestamp >= ?";
		const params = window.cutoff === null ? [] : [window.cutoff];
		const total = db
			.query(
				`SELECT TOTAL(cost_input) AS input, TOTAL(cost_output) AS output,
					TOTAL(cost_cache_read) AS cache_read, TOTAL(cost_cache_write) AS cache_write,
					TOTAL(duration) AS active_time
				 FROM messages ${where}`,
			)
			.get(...params) as {
			input: number | null;
			output: number | null;
			cache_read: number | null;
			cache_write: number | null;
			active_time: number | null;
		};
		const bucketExpression =
			window.bucketMs === DAILY_MS
				? "date(timestamp / 1000, 'unixepoch', 'localtime')"
				: `(CAST(timestamp / ${window.bucketMs} AS INTEGER) * ${window.bucketMs})`;
		const rows = db
			.query(
				`SELECT ${bucketExpression} AS bucket,
					SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
					SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
					TOTAL(cost_input) AS input, TOTAL(cost_output) AS output,
					TOTAL(cost_cache_read) AS cache_read, TOTAL(cost_cache_write) AS cache_write,
					SUM(${unpricedRequestSql()}) AS unpriced_requests, COUNT(*) AS request_count,
					TOTAL(duration) AS active_time
				 FROM messages ${where}
				 GROUP BY bucket ORDER BY bucket DESC LIMIT ?`,
			)
			.all(...params, MAX_SERIES + 1) as Array<{
			bucket: number | string;
			input_tokens: number | null;
			output_tokens: number | null;
			cache_read_tokens: number | null;
			cache_write_tokens: number | null;
			input: number | null;
			output: number | null;
			cache_read: number | null;
			cache_write: number | null;
			unpriced_requests: number | null;
			request_count: number | null;
			active_time: number | null;
		}>;
		const truncated = rows.length > MAX_SERIES;
		const buckets = rows
			.slice(0, MAX_SERIES)
			.reverse()
			.map(row => ({
				timestamp: seriesTimestamp(row.bucket),
				inputTokens: safeCount(row.input_tokens),
				outputTokens: safeCount(row.output_tokens),
				cacheReadTokens: safeCount(row.cache_read_tokens),
				cacheWriteTokens: safeCount(row.cache_write_tokens),
				input: safeNumber(row.input),
				output: safeNumber(row.output),
				cacheRead: safeNumber(row.cache_read),
				cacheWrite: safeNumber(row.cache_write),
				unpricedRequests: safeCount(row.unpriced_requests),
				pricedRequests: Math.max(0, safeCount(row.request_count) - safeCount(row.unpriced_requests)),
				activeTimeMs: safeCount(row.active_time),
			}));
		return {
			totals: {
				input: safeNumber(total.input),
				output: safeNumber(total.output),
				cacheRead: safeNumber(total.cache_read),
				cacheWrite: safeNumber(total.cache_write),
			},
			activeTimeMs: safeCount(total.active_time),
			buckets,
			truncated,
		};
	});
}

function safeQuotaTag(value: string | null): string | undefined {
	if (typeof value !== "string" || !value || value.length > 32 || !/^[a-zA-Z0-9 ._-]+$/.test(value)) return undefined;
	return safeText(value, 32);
}

function safeText(value: unknown, maxLength: number): string {
	if (typeof value !== "string") return "unknown";
	const redacted = value
		.slice(0, Math.max(256, maxLength * 4))
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted]")
		.replace(/(?:^|[\s("'`])\/[^\s"'`]+/g, " [redacted]")
		.replace(/\b[A-Z]:\\[^\s"'`]+/g, "[redacted]")
		.trim()
		.slice(0, maxLength);
	return redacted || "unknown";
}

function safeInternalKey(value: unknown): string {
	return typeof value === "string" ? value.slice(0, 128) : "unknown";
}

function safeNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function safeCount(value: unknown): number {
	return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(safeNumber(value))));
}

function finiteOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function safeNullable(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function remainingFraction(fraction: number): number {
	return Math.max(0, Math.min(1, 1 - fraction));
}

function localDateDaysBefore(day: string, days: number): string {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!match) return localDate(Date.now() - days * DAILY_MS);
	const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
	date.setDate(date.getDate() - days);
	return localDate(date.getTime());
}

function localDate(timestamp: number): string {
	const date = new Date(timestamp);
	const year = date.getFullYear().toString().padStart(4, "0");
	const month = (date.getMonth() + 1).toString().padStart(2, "0");
	const day = date.getDate().toString().padStart(2, "0");
	return `${year}-${month}-${day}`;
}

function seriesTimestamp(bucket: number | string): number {
	if (typeof bucket === "string") return Date.parse(`${bucket}T00:00:00`);
	return safeCount(bucket);
}

function byteLength(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function reportError(id: string | undefined, code: string, message: string): RemoteReportReply {
	return { type: "error", ...(id ? { id } : {}), code, message };
}
