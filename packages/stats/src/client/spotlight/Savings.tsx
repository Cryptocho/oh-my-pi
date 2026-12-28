import { useMemo, useState } from "react";
import { type ChartSeries, Legend, TimeChart, Waterfall, type WaterfallStep } from "../charts";
import { formatCompact, formatCost, formatInteger } from "../data/formatters";
import { bucketAxis, rangeMeta } from "../data/range";
import { densify } from "../data/series";
import type { SpotlightAdjustedTool, SpotlightDashboardStats, SpotlightToolRow, TimeRange } from "../types";
import { Card, Segmented } from "../ui";
import {
	bucketNoun,
	formatInterval,
	formatShare,
	formatSignedCompact,
	formatSignedCost,
	foldTools,
	OTHER_TOOLS,
	RECOVERY_KIND,
	RECOVERY_KINDS,
	toolIcon,
} from "./meta";

type Unit = "tokens" | "usd";

const UNIT_OPTIONS = [
	{ value: "tokens", label: "Tokens" },
	{ value: "usd", label: "$" },
] as const;

function UnitToggle({ value, onChange }: { value: Unit; onChange: (unit: Unit) => void }) {
	return <Segmented size="sm" aria-label="Unit" options={UNIT_OPTIONS} value={value} onChange={onChange} />;
}

export interface SavingsProps {
	stats: SpotlightDashboardStats;
	range: TimeRange;
	stale: boolean;
}

/** Cumulative gross vs net per bucket, with what recoveries took back hanging below zero. */
export function SavingsOverTime({ stats, range, stale }: SavingsProps) {
	const [unit, setUnit] = useState<Unit>("tokens");
	const meta = rangeMeta(range);

	const chart = useMemo(() => {
		const buckets = bucketAxis(
			range,
			stats.series.map(b => b.timestamp),
			meta.bucketMs,
		);
		const usd = unit === "usd";
		const saved = densify(stats.series, buckets, b => (usd ? b.savedUsd : b.savedTokens));
		const net = densify(stats.series, buckets, b => (usd ? b.netUsd : b.netTokens));
		let grossRun = 0;
		let netRun = 0;
		const series: ChartSeries[] = [
			{
				key: "gross",
				label: "Gross (cumulative)",
				color: "var(--spot-gross)",
				kind: "area",
				values: saved.map(v => (grossRun += v)),
			},
			{
				key: "clawback",
				label: usd ? "Recoveries + scoring cost" : "Fetched back",
				color: "var(--spot-clawback)",
				kind: "bars",
				values: saved.map((v, i) => net[i] - v),
			},
			{
				key: "net",
				label: "Net of every fetch-back (cumulative)",
				color: "var(--spot-net)",
				kind: "line",
				values: net.map(v => (netRun += v)),
			},
		];
		return { buckets, series };
	}, [stats.series, range, meta.bucketMs, unit]);

	const format = unit === "usd" ? formatSignedCost : formatSignedCompact;
	return (
		<Card
			index={1}
			title="Savings over time"
			description={`Measured gross and net per ${bucketNoun(meta.bucketMs)}; every observed fetch-back counts against savings`}
			actions={<UnitToggle value={unit} onChange={setUnit} />}
			stale={stale}
			footer={
				unit === "usd"
					? "Dollars price saved and fetched-back tokens at later requests' cache rates (plus one cache write); Spotlight scoring cost is included."
					: "Gross is what cuts removed against what plain would have shown; measured net subtracts every observed fetch-back. Each lands in the bucket of its own timestamp."
			}
		>
			<div className="spot-chart-legend">
				<Legend items={chart.series.map(s => ({ key: s.key, label: s.label, color: s.color }))} />
			</div>
			<TimeChart
				buckets={chart.buckets}
				bucketMs={meta.bucketMs}
				series={chart.series}
				stacked={false}
				// Tall enough to sit level with the bridge and per-tool list beside it.
				height={480}
				format={format}
				formatTooltip={
					unit === "usd" ? formatSignedCost : v => (v < 0 ? `−${formatInteger(-v)}` : formatInteger(v))
				}
				showTotal={false}
				emptyLabel="No shortened results in this range"
			/>
		</Card>
	);
}

/** Bridge from gross to measured net, with a holdout adjustment when its control sample exists. */
export function WhereSavingsWent({ stats, stale }: Omit<SavingsProps, "range">) {
	const [unit, setUnit] = useState<Unit>("tokens");
	const { gross, clawback, compounding, adjusted } = stats;

	const steps = useMemo((): WaterfallStep[] => {
		const usd = unit === "usd";
		const top = usd ? compounding.savedUsd : gross.savedTokens;
		const share = (v: number) => (top > 0 ? formatShare(v / top) : "");
		const kindSteps = RECOVERY_KINDS.map((kind): WaterfallStep => {
			const totals = clawback.byKind[kind];
			const value = usd ? totals.usd : totals.tokens;
			return {
				key: kind,
				label: (
					<>
						<span className="spot-step-swatch" style={{ background: RECOVERY_KIND[kind].color }} />
						{RECOVERY_KIND[kind].plural}
						<span className="dim num">{formatInteger(totals.events)}</span>
					</>
				),
				kind: "delta",
				value: -value,
				color: RECOVERY_KIND[kind].color,
				note: share(value),
				title: RECOVERY_KIND[kind].rule,
			};
		});
		const steps: WaterfallStep[] = [
			{
				key: "gross",
				label: usd ? "Gross saved" : "Gross vs plain",
				kind: "total",
				value: top,
				color: "var(--spot-gross)",
				title: usd
					? "Avoided context priced at each later request's cache-read rate, plus one cache write"
					: "Σ (plain − shortened) tokens over shortened results; a cut that showed more than plain counts negative",
			},
			...kindSteps,
		];
		if (usd) {
			steps.push(
				{
					key: "turns",
					label: (
						<>
							<span className="spot-step-swatch" style={{ background: "var(--spot-turns)" }} />
							Extra turns
							<span className="dim num">{formatInteger(clawback.turns)}</span>
						</>
					),
					kind: "delta",
					value: -clawback.turnsUsd,
					color: "var(--spot-turns)",
					note: share(clawback.turnsUsd),
					title: "Provider cost of requests that issued nothing but recovery calls",
				},
				{
					key: "spotlight",
					label: (
						<>
							<span className="spot-step-swatch" style={{ background: "var(--spot-cost)" }} />
							Scoring cost
						</>
					),
					kind: "delta",
					value: -compounding.spotlightUsd,
					color: "var(--spot-cost)",
					note: share(compounding.spotlightUsd),
					title: "Spotlight's own scoring cost",
				},
			);
		}
		// What the net does not charge the cuts: their fetch-backs the holdout baseline explains, plus fetch-backs of
		// results shaping left whole (all of it without holdouts).
		const unadjusted = usd ? compounding.netUsd : clawback.netTokens;
		const adjustedNet = usd ? adjusted.netUsd.value : adjusted.netTokens.value;
		const hasHoldoutAdjustedNet = stats.holdouts > 0 && adjustedNet !== null;
		if (hasHoldoutAdjustedNet) {
			const anyway = adjustedNet - unadjusted;
			steps.push({
				key: "anyway",
				label: (
					<>
						<span className="spot-step-swatch" style={{ background: "var(--spot-anyway)" }} />
						Back anyway
					</>
				),
				kind: "delta",
				value: anyway,
				color: "var(--spot-anyway)",
				note: share(anyway),
				title: "Fetch-backs that are not the cuts' cost: what held-out results (shown whole) show the agent makes regardless, per tool and whether plain capped the result, plus fetch-backs of results shaping left whole",
			});
		}
		const net = hasHoldoutAdjustedNet ? adjustedNet : unadjusted;
		steps.push({
			key: "net",
			label: hasHoldoutAdjustedNet ? "Holdout-adjusted net" : "Measured net (all fetch-backs counted)",
			kind: "total",
			value: net,
			color: "var(--spot-net-fill)",
			note: share(net),
		});
		return steps;
	}, [unit, gross, clawback, compounding, adjusted, stats.holdouts]);
	const hasHoldoutBaseline = stats.holdouts > 0;

	return (
		<Card
			index={2}
			title="Where the savings went"
			description="Gross, minus each way hidden output came back"
			actions={<UnitToggle value={unit} onChange={setUnit} />}
			stale={stale}
			footer={
				unit === "usd"
					? hasHoldoutBaseline
						? "Recoveries are priced as carried context; extra turns are requests that only recovered; Spotlight scoring cost is its own bill. The holdout baseline removes only fetch-backs expected anyway."
						: "Recoveries are priced as carried context; extra turns are requests that only recovered; Spotlight scoring cost is its own bill. With no held-out control results, every observed fetch-back is counted."
					: hasHoldoutBaseline
						? `Recovered tokens are the full results of recovery calls (estimated as chars ÷ 4 where no exact count exists). The holdout baseline removes only fetch-backs expected anyway; while a side with cuts has under ${formatInteger(adjusted.minHoldouts)} held-out results, all its cuts take the pooled rate.`
						: "Recovered tokens are the full results of recovery calls (estimated as chars ÷ 4 where no exact count exists). With no held-out control results, every observed fetch-back is counted against savings."
			}
		>
			<Waterfall steps={steps} format={unit === "usd" ? formatCost : formatCompact} />
			<div className="spot-by-tool">
				<div className="section-label">
					{hasHoldoutBaseline ? "Net by tool, tokens" : "Measured net by tool, tokens (all fetch-backs counted)"}
				</div>
				<ToolNetList byTool={gross.byTool} adjusted={adjusted.byTool} />
			</div>
		</Card>
	);
}

/** Tools the net-by-tool list names before folding the rest into `other`. */
const NET_LIST_TOOLS = 3;

/** One row of the net-by-tool list: a tool, or the folded rest summed. */
interface ToolNetRow {
	tool: string;
	totals: SpotlightToolRow;
	recovered: number;
	measuredNet: number;
	excess: number | null;
	title: string | undefined;
}

/**
 * Each tool's gross as a bar, its fetch-back beyond the holdout baseline hatched off the end when available. Without a
 * baseline, the measured net counts every fetch-back. The top tools by saving are listed; the rest fold into `other`.
 */
function ToolNetList({
	byTool,
	adjusted,
}: {
	byTool: readonly SpotlightToolRow[];
	adjusted: readonly SpotlightAdjustedTool[];
}) {
	const adjustedByTool = new Map(adjusted.map(row => [row.tool, row]));
	// Fewer rows than other cards: the list sits under the waterfall, beside the savings chart it should not outgrow.
	const { listed, rest } = foldTools(byTool, NET_LIST_TOOLS);
	const rows: ToolNetRow[] = listed.map(totals => {
		const row = adjustedByTool.get(totals.tool);
		const excess = row !== undefined && row.holdouts > 0 ? row.excessTokens.value : null;
		const hasBaseline = excess !== null;
		const excessInterval = hasBaseline && row !== undefined ? formatInterval(row.excessTokens, formatCompact) : "";
		const baseline = row?.baselinePerCut.value ?? null;
		const recovered = row?.recoveredTokens ?? 0;
		return {
			tool: totals.tool,
			totals,
			recovered,
			measuredNet: totals.savedTokens - recovered,
			excess,
			title:
				row === undefined
					? undefined
					: [
							`${formatInteger(row.cuts)} cuts fetched back ${formatCompact(recovered)} tokens`,
							!hasBaseline || baseline === null
								? `Measured net: ${formatSignedCompact(totals.savedTokens - recovered)}; every fetch-back counted`
								: `${formatInteger(row.holdouts)} held-out results get ${formatCompact(baseline)} each fetched back anyway, pooled (cuts are priced apart by whether plain capped them once each side with cuts has enough held out)`,
							excessInterval === "" ? "" : `Beyond the baseline: ${excessInterval} (90%)`,
						]
							.filter(Boolean)
							.join("\n"),
		};
	});
	if (rest.length > 0) {
		const totals: SpotlightToolRow = {
			tool: OTHER_TOOLS,
			results: 0,
			shaped: 0,
			inTokens: 0,
			plainTokens: 0,
			outTokens: 0,
			savedTokens: 0,
			fullSavedTokens: 0,
		};
		let excess: number | null = null;
		let recovered = 0;
		let completeBaseline = true;
		for (const row of rest) {
			totals.results += row.results;
			totals.shaped += row.shaped;
			totals.savedTokens += row.savedTokens;
			const adjustedRow = adjustedByTool.get(row.tool);
			recovered += adjustedRow?.recoveredTokens ?? 0;
			const own = adjustedRow !== undefined && adjustedRow.holdouts > 0 ? adjustedRow.excessTokens.value : null;
			if (own === null) completeBaseline = false;
			else excess = (excess ?? 0) + own;
		}
		rows.push({
			tool: OTHER_TOOLS,
			totals,
			recovered,
			measuredNet: totals.savedTokens - recovered,
			excess: completeBaseline ? excess : null,
			title: `${formatInteger(rest.length)} more tools: ${rest.map(row => row.tool).join(", ")}`,
		});
	}
	const top = Math.max(0, ...rows.map(row => row.totals.savedTokens));
	return (
		<ul className="spot-tool-net">
			{rows.map(({ tool, totals, recovered, measuredNet, excess, title }) => {
				const net = excess === null ? measuredNet : totals.savedTokens - excess;
				const Icon = toolIcon(tool);
				// A tool whose cuts showed more than plain nets below zero: no bar.
				const width = top > 0 ? (Math.max(0, totals.savedTokens) / top) * 100 : 0;
				const excessShare =
					excess !== null && totals.savedTokens > 0 ? Math.min(1, excess / totals.savedTokens) : 0;
				return (
					<li key={tool} className="spot-tool-net-row" title={title}>
						<div className="row spot-tool-net-head">
							<Icon size={13} aria-hidden="true" />
							<span className="cell-primary">{tool}</span>
							<span className="dim num">
								{formatInteger(totals.shaped)} of {formatInteger(totals.results)} shortened
							</span>
							<span
								className="spot-tool-net-value num"
								title={excess === null ? "Measured net; all observed fetch-backs counted" : undefined}
							>
								{formatSignedCompact(net)}
							</span>
						</div>
						<div className="spot-tool-net-track" aria-hidden="true">
							<span className="spot-tool-net-bar" style={{ width: `${width}%` }}>
								<span className="spot-tool-net-excess" style={{ width: `${excessShare * 100}%` }} />
							</span>
						</div>
						<div className="micro spot-tool-net-detail">
							{formatSignedCompact(totals.savedTokens)} gross
							{excess !== null ? (
								<> − {formatCompact(excess)} beyond baseline</>
							) : (
								<> − {formatCompact(recovered)} fetched back, all counted</>
							)}
						</div>
					</li>
				);
			})}
		</ul>
	);
}
