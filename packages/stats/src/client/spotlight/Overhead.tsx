import { TriangleAlert } from "lucide-react";
import { Fragment } from "react";
import { formatCost, formatDurationMs, formatInteger } from "../data/formatters";
import type { SpotlightDashboardStats, SpotlightFailureCause, SpotlightOverhead } from "../types";
import { Badge, Card, type Column, errorRateTone, Table } from "../ui";
import { formatShare } from "./meta";

/** p50 with p90 beside it, dim. */
function Percentiles({ p50, p90 }: { p50: number | null; p90: number | null }) {
	if (p50 === null) return <span className="dim">–</span>;
	return (
		<span className="num">
			{formatDurationMs(p50)}
			<span className="dim"> / {formatDurationMs(p90)}</span>
		</span>
	);
}

/** Causes whose code words don't read well; the rest show their code with spaces. */
const CAUSE_LABELS: Record<string, string> = { no_credential: "not signed in", transport: "network" };

/** A failure cause as the card names it: `http_502` reads "HTTP 502", any other code its words. */
function causeLabel(cause: string): string {
	const http = /^http_(\d+)$/.exec(cause);
	if (http) return `HTTP ${http[1]}`;
	return CAUSE_LABELS[cause] ?? cause.replaceAll("_", " ");
}

/** Each cause with its share of the results that called Spotlight; its result count on hover. */
function FailureCauses({ causes }: { causes: readonly SpotlightFailureCause[] }) {
	if (causes.length === 0) return <span className="dim">–</span>;
	return (
		<span>
			{causes.map(({ cause, results, share }, i) => (
				<Fragment key={cause}>
					{i > 0 && <span className="dim"> · </span>}
					<span className="spot-nowrap" title={`${formatInteger(results)} results`}>
						{causeLabel(cause)} <span className="num">{formatShare(share)}</span>
					</span>
				</Fragment>
			))}
		</span>
	);
}

const COLUMNS: Column<SpotlightOverhead>[] = [
	{
		key: "failures",
		header: "Scoring failures",
		align: "right",
		sort: row => row.failureRate ?? -1,
		title: "Results whose Spotlight scoring failed or timed out; these used the no-score fallback",
		render: row =>
			row.failureRate === null ? (
				<span className="dim">–</span>
			) : (
				<Badge tone={errorRateTone(row.failureRate)} mono>
					{formatShare(row.failureRate)}
				</Badge>
			),
	},
	{
		key: "causes",
		header: "Failure causes",
		align: "right",
		sort: row => row.failureCauses[0]?.share ?? -1,
		wrap: true,
		title: "Why Spotlight scoring failed, as shares of results that called it. A result whose calls failed two ways counts under both; older journal entries may not record causes",
		render: row => <FailureCauses causes={row.failureCauses} />,
	},
	{
		key: "failedWait",
		header: "Shaping on failure",
		align: "right",
		sort: row => row.failedWaitMs,
		title: "Wall time shaping took on results with a failed scoring query; includes other shaping work in those tool calls",
		render: row =>
			row.failedWaitMs > 0 ? (
				<span className="num">{formatDurationMs(row.failedWaitMs)}</span>
			) : (
				<span className="dim">–</span>
			),
	},
	{
		key: "results",
		header: "Evaluated results",
		align: "right",
		sort: row => row.results,
		title: "Results evaluated by Spotlight, including held-out results",
		render: row => <span className="num">{formatInteger(row.results)}</span>,
	},
	{
		key: "shape",
		header: "Shaping p50 / p90",
		align: "right",
		sort: row => row.shapeMsP50 ?? -1,
		title: "Wall time shaping added to a tool call",
		render: row => <Percentiles p50={row.shapeMsP50} p90={row.shapeMsP90} />,
	},
	{
		key: "spotlight",
		header: "Scoring latency p50 / p90",
		align: "right",
		sort: row => row.spotlightMsP50 ?? -1,
		title: "Sum of Spotlight scoring-query time per result, over results whose queries all answered",
		render: row => <Percentiles p50={row.spotlightMsP50} p90={row.spotlightMsP90} />,
	},
	{
		key: "queries",
		header: "Scoring queries",
		align: "right",
		sort: row => row.scoringQueries,
		title: "Logical batched rank queries issued while shaping; provider fallback attempts may be journaled separately in provider/model usage.",
		render: row => <span className="num">{formatInteger(row.scoringQueries)}</span>,
	},
	{
		key: "promptTokens",
		header: "Scoring prompt tokens",
		align: "right",
		sort: row => row.scoringPromptTokens ?? -1,
		title: "Prompt tokens reported by successful Spotlight scoring queries; null when the journal has no token counts.",
		render: row =>
			row.scoringPromptTokens === null ? (
				<span className="dim">–</span>
			) : (
				<span className="num">{formatInteger(row.scoringPromptTokens)}</span>
			),
	},
	{
		key: "usd",
		header: "Scoring cost",
		align: "right",
		sort: row => row.spotlightUsd,
		title: "Per-result Spotlight scoring-cost mirror used in savings; provider/model usage may separately record the underlying attempts.",
		render: row => <span className="num">{formatCost(row.spotlightUsd)}</span>,
	},
];

/**
 * Failed scoring calls mean the cut came from the no-score fallback, not Spotlight scoring: every comparison then partly
 * measures the fallback. Called out above the table once the failure rate reaches the warning rate.
 */
function FailureCallout({ overhead }: { overhead: SpotlightOverhead }) {
	const rate = overhead.failureRate;
	if (rate === null) return null;
	const tone = errorRateTone(rate);
	if (tone === "ok") return null;
	const waitedMs = overhead.failedWaitMs;
	const unsigned = overhead.failureCauses.find(c => c.cause === "no_credential");
	return (
		<div className="spot-callout" data-tone={tone} role="note">
			<TriangleAlert size={16} aria-hidden="true" />
			<div>
				<div className="spot-callout-head">
					<span className="num">{formatShare(rate)}</span> of results with failed scoring
				</div>
				<p className="spot-callout-copy">
					A failed or timed-out scoring call leaves the cut to the no-score fallback, so those results measure the
					fallback rather than Spotlight scoring. Read every comparison on this page with that share in mind.
					{waitedMs > 0 && (
						<>
							{" "}
							Shaping took <span className="num">{formatDurationMs(waitedMs)}</span> on results with those
							failures.
						</>
					)}
					{unsigned && (
						<>
							{" "}
							<span className="num">{formatShare(unsigned.share)}</span> had no usable credential for the
							configured scoring provider.
						</>
					)}
				</p>
			</div>
		</div>
	);
}

/** What shaping costs in latency, reliability and scoring usage. */
export function Overhead({ stats, stale }: { stats: SpotlightDashboardStats; stale: boolean }) {
	const { overhead } = stats;
	const rows = overhead.results > 0 ? [overhead] : [];
	return (
		<Card
			index={3}
			title="Overhead"
			description="Spotlight scoring failures, added shaping latency, prompt tokens and cost"
			flush
			stale={stale}
			footer="Every evaluated result counts, held-out ones included: they were shaped too, just not shown. Scoring cost and prompt tokens come from the per-result journal mirror; provider/model totals may separately show underlying attempts."
		>
			{overhead.results > 0 && <FailureCallout overhead={overhead} />}
			<Table
				rows={rows}
				rowKey={() => "overhead"}
				columns={COLUMNS}
				dense
				empty={<div className="empty">No evaluated results in this range.</div>}
			/>
		</Card>
	);
}
