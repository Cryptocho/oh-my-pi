import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { useEffect, useMemo, useState } from "react";
import { getSessionAgentTrace } from "../api";
import { formatInteger } from "../data/formatters";
import type { TraceAgentEvent, TraceAgentInvocation } from "../types";
import { Badge, Card, Drawer, ErrorState, KeyValues, Skeleton } from "../ui";

export type AgentTraceLoader = (
	file: string,
	invocation: Pick<TraceAgentInvocation, "agent" | "agentId" | "traceId" | "trackId">,
	signal: AbortSignal,
) => Promise<TraceAgentEvent[]>;

const loadAgentTrace: AgentTraceLoader = async (file, invocation, signal) =>
	(await getSessionAgentTrace(file, invocation, signal)).events;

function outcomeTone(outcome: string): "neutral" | "ok" | "warn" | "bad" | "accent" {
	if (["applied", "completed", "delivered", "published"].includes(outcome)) return "ok";
	if (["failed", "error", "rejected"].includes(outcome)) return "bad";
	if (["abandoned", "cancelled", "dropped", "published without review"].includes(outcome)) return "warn";
	if (["in progress", "pending"].includes(outcome)) return "accent";
	return "neutral";
}

function outcomeLabel(outcome: string): string {
	return outcome === "coalesced" ? "coalesced · no separate request" : outcome;
}

function visibleOutcome(invocation: TraceAgentInvocation): string {
	return invocation.effectiveDelivery ?? invocation.outcome;
}

function clock(time: number): string {
	return new Date(time).toLocaleTimeString();
}

const READABLE_DETAILS: Array<[string, string]> = [
	["systemPrompt", "System prompt"],
	["userPrompt", "Review / user prompt"],
	["review", "Review"],
	["visibleOutput", "Advisor note / visible output"],
	["response", "Memory output"],
	["note", "Note"],
	["reason", "Reason"],
	["workerTraceFile", "Worker trace path (text only)"],
];

function ReadableEventDetails({ details }: { details: Record<string, unknown> }) {
	const fields = READABLE_DETAILS.flatMap(([key, label]) => {
		const text = details[key];
		return typeof text === "string" ? [{ key, label, text }] : [];
	});
	return (
		<div className="agent-trace-detail-stack">
			{fields.map(field => (
				<div className="agent-trace-readable" key={field.key}>
					<div className="section-label">{field.label}</div>
					<pre className="code-block agent-trace-text">{field.text}</pre>
				</div>
			))}
			<details className="agent-trace-raw">
				<summary>Raw event JSON</summary>
				<pre className="code-block agent-trace-json">{JSON.stringify(details, null, 2)}</pre>
			</details>
		</div>
	);
}

export function AgentTracePanel({
	file,
	invocations,
	loadEvents,
	index,
}: {
	file: string;
	invocations: TraceAgentInvocation[];
	/** `null` disables loading for self-contained/offline viewers. */
	loadEvents?: AgentTraceLoader | null;
	index?: number;
}) {
	const [selected, setSelected] = useState<TraceAgentInvocation | null>(null);
	const [events, setEvents] = useState<TraceAgentEvent[] | null>(null);
	const [error, setError] = useState<Error | null>(null);
	const [loading, setLoading] = useState(false);
	const loader = loadEvents === undefined ? loadAgentTrace : loadEvents;

	const bounds = useMemo(() => {
		if (invocations.length === 0) return { start: 0, end: 1 };
		return {
			start: Math.min(...invocations.map(item => item.start)),
			end: Math.max(...invocations.map(item => item.end)),
		};
	}, [invocations]);

	useEffect(() => {
		setEvents(null);
		setError(null);
		if (!selected || !loader) {
			setLoading(false);
			return;
		}
		setLoading(true);
		const controller = new AbortController();
		loader(file, selected, controller.signal)
			.then(result => {
				if (!controller.signal.aborted) setEvents(result);
			})
			.catch(cause => {
				if (!controller.signal.aborted) setError(toError(cause));
			})
			.finally(() => {
				if (!controller.signal.aborted) setLoading(false);
			});
		return () => controller.abort();
	}, [file, loader, selected]);

	if (invocations.length === 0) return null;

	return (
		<>
			<Card
				index={index}
				className="agent-traces-card"
				title="Memory & Advisor activity"
				description="Session-scoped sidecar events. Open an invocation to inspect its redacted evidence and result."
			>
				<div className="agent-trace-list" aria-label="Memory and Advisor trace timeline">
					{invocations.map(invocation => {
						const duration = Math.max(0, bounds.end - bounds.start);
						const width = duration
							? Math.min(100, Math.max(1, ((invocation.end - invocation.start) / duration) * 100))
							: 2;
						const left = duration
							? Math.min(100 - width, Math.max(0, ((invocation.start - bounds.start) / duration) * 100))
							: 0;
						const preview = invocation.events.slice(0, 4).map(item => item.event);
						return (
							<button
								key={invocation.id}
								type="button"
								className="agent-trace-row"
								onClick={() => setSelected(invocation)}
								aria-label={`${invocation.agent} trace ${invocation.traceId}: ${visibleOutcome(invocation)}`}
							>
								<span className="agent-trace-row-main">
									<span className="agent-trace-title">
										<span className="agent-trace-name">
											{invocation.agent === "advisor" ? "Advisor" : "Memory"}
										</span>
										<span className="mono agent-trace-id" title={invocation.traceId}>
											{invocation.traceId}
										</span>
										<Badge tone={outcomeTone(visibleOutcome(invocation))}>
											{outcomeLabel(visibleOutcome(invocation))}
										</Badge>
									</span>
									<span className="agent-trace-meta">
										<span>{invocation.agentId}</span>
										<span className="mono">{invocation.trackId}</span>
										<span>{clock(invocation.start)}</span>
										{invocation.linkedTraceIds?.map(traceId => (
											<span key={traceId} className="mono" title={`Linked trace ${traceId}`}>
												linked → {traceId}
											</span>
										))}
										{invocation.usage && <span>{formatInteger(invocation.usage.totalTokens)} tokens</span>}
										{invocation.model && <span className="mono">{invocation.model}</span>}
									</span>
									<span className="agent-trace-events">
										{preview.join(" → ")}
										{invocation.eventCount > preview.length &&
											` → +${invocation.eventCount - preview.length}`}
									</span>
									<span className="agent-trace-rail" aria-hidden="true">
										<span className="agent-trace-bar" style={{ left: `${left}%`, width: `${width}%` }} />
									</span>
								</span>
							</button>
						);
					})}
				</div>
			</Card>

			{selected && (
				<Drawer
					open
					onClose={() => setSelected(null)}
					title={selected.agent === "advisor" ? "Advisor invocation" : "Memory invocation"}
					subtitle={
						<Badge tone={outcomeTone(visibleOutcome(selected))}>{outcomeLabel(visibleOutcome(selected))}</Badge>
					}
				>
					<div className="stack agent-trace-drawer">
						<KeyValues
							items={[
								{ key: "agent", label: "Agent", value: selected.agentId },
								{ key: "track", label: "Track", value: <span className="mono">{selected.trackId}</span> },
								{ key: "trace", label: "Trace ID", value: <span className="mono">{selected.traceId}</span> },
								...(selected.parentTraceId
									? [
											{
												key: "parent",
												label: "Parent trace",
												value: <span className="mono">{selected.parentTraceId}</span>,
											},
										]
									: []),
								...(selected.linkedTraceIds?.length
									? [
											{
												key: "linked",
												label: "Linked traces",
												value: <span className="mono">{selected.linkedTraceIds.join(", ")}</span>,
											},
										]
									: []),
								{
									key: "session",
									label: "Session",
									value: <span className="mono">{file.split(/[\\/]/).at(-1)}</span>,
								},
								{ key: "events", label: "Events", value: String(selected.eventCount) },
								...(selected.effectiveDelivery
									? [
											{
												key: "delivery",
												label: "Effective delivery",
												value: outcomeLabel(selected.effectiveDelivery),
											},
										]
									: []),
								...(selected.lastFailure
									? [
											{
												key: "last-failure",
												label: "Last failure before recovery",
												value: (
													<span className="mono">
														{selected.lastFailure.event} · {clock(selected.lastFailure.timestamp)}
													</span>
												),
											},
										]
									: []),
								...(selected.usage
									? [
											{
												key: "usage",
												label: "Input / output / cached",
												value: (
													<span className="num">
														{formatInteger(selected.usage.input)} / {formatInteger(selected.usage.output)}{" "}
														/ {formatInteger(selected.usage.cacheRead)}
													</span>
												),
											},
										]
									: []),
							]}
						/>
						{selected.agent === "advisor" && (
							<p className="muted agent-trace-note">
								Advisor tool arguments and results remain in the existing Advisor transcript track.
							</p>
						)}
						{loader === null ? (
							<p className="muted">Detailed sidecar records are unavailable in this offline view.</p>
						) : error ? (
							<ErrorState error={error} onRetry={() => setSelected({ ...selected })} />
						) : loading || events === null ? (
							<div className="stack">
								<Skeleton height={52} />
								<Skeleton height={140} />
							</div>
						) : events.length === 0 ? (
							<p className="muted">No detailed events remain for this invocation.</p>
						) : (
							<div className="agent-trace-event-list">
								{events.map((event, i) => (
									<section className="agent-trace-event" key={`${event.event}:${event.timestamp}:${i}`}>
										<header>
											<strong>{event.event}</strong>
											<time>{clock(Date.parse(event.timestamp))}</time>
										</header>
										{event.details && <ReadableEventDetails details={event.details} />}
										{event.details?.workerTraceNotFollowed === true && (
											<p className="muted agent-trace-note">
												Worker sidecar location is shown as text only; no external file was opened.
											</p>
										)}
									</section>
								))}
							</div>
						)}
					</div>
				</Drawer>
			)}
		</>
	);
}
