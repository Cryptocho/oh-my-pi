import { format } from "@oh-my-pi/pi-utils/dates";
import { getProviderWeeklyValueStats } from "../api";
import { formatCost, formatPercent, formatRelativeTime } from "../data/formatters";
import { useQuery } from "../data/query";
import type { ProviderWeeklyValueStats } from "../types";
import { Card, EmptyState, PageHeader, QueryView, Skeleton, Stat, StatGrid } from "../ui";

export interface ProvidersRouteProps {
	active: boolean;
}

export function ProvidersRoute({ active }: ProvidersRouteProps) {
	const weekly = useQuery(["provider-weekly-value"], ({ signal }) => getProviderWeeklyValueStats(signal), {
		enabled: active,
	});

	return (
		<div className="page">
			<PageHeader title="Providers" />
			<Card
				index={1}
				title="OpenAI Codex · weekly"
				description="Local openai-codex API-equivalent usage versus its weekly subscription quota."
				stale={weekly.stale}
			>
				<QueryView query={weekly} skeleton={<Skeleton height={84} style={{ borderRadius: 8 }} />}>
					{summary => <WeeklySummary summary={summary} />}
				</QueryView>
			</Card>
		</div>
	);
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
