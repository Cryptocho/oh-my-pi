import * as React from "react";
import { Icon } from "../Icon";
import type { RendererAPI, ReportSource } from "../session";
import { formatCompactCount } from "./format";

export function ReportSourcePicker({
	sources,
	value,
	onChange,
}: {
	sources: ReportSource[];
	value: string;
	onChange: (sourceId: string) => void;
}) {
	return (
		<label className="panel-source">
			<span>数据来源</span>
			<select className="ui-field" value={value} onChange={event => onChange(event.target.value)}>
				{sources.map(source => (
					<option key={source.id} value={source.id}>
						{source.label}
					</option>
				))}
			</select>
		</label>
	);
}

export function ReportSources({
	api,
	children,
}: {
	api: RendererAPI;
	children: (state: {
		sources: ReportSource[];
		sourceId: string;
		setSourceId: (value: string) => void;
		loading: boolean;
		error: string | null;
	}) => React.ReactNode;
}) {
	const [state, setState] = React.useState<{
		sources: ReportSource[];
		sourceId: string;
		loading: boolean;
		error: string | null;
	}>({ sources: [], sourceId: "", loading: true, error: null });

	React.useEffect(() => {
		let current = true;
		const refresh = async () => {
			try {
				const sources = await api.getReportSources();
				if (!current) return;
				const preferred = sources.find(source => source.kind === "local") ?? sources[0];
				setState(previous => ({
					sources,
					sourceId: sources.some(source => source.id === previous.sourceId)
						? previous.sourceId
						: preferred?.id ?? "",
					loading: false,
					error: null,
				}));
			} catch (error) {
				if (!current) return;
				setState(previous => ({ ...previous, loading: false, error: errorMessage(error) }));
			}
		};
		void refresh();
		const unsubscribe = api.remote?.subscribe(event => {
			if (event.type === "changed") {
				setState(previous => {
					const localSources = previous.sources.filter(source => source.kind === "local");
					const remoteSources: ReportSource[] = event.discovery.instances
						.filter(instance => instance.online)
						.map(instance => ({
							id: `remote:${instance.computerId}:${instance.instanceId}`,
							label: instance.ownerName
								? `${instance.computerLabel} — ${instance.ownerName}`
								: instance.computerLabel,
							kind: "remote",
						}));
					const sources = [...localSources, ...remoteSources];
					const preferred = sources.find(source => source.kind === "local") ?? sources[0];
					return {
						...previous,
						sources,
						sourceId: sources.some(source => source.id === previous.sourceId)
							? previous.sourceId
							: preferred?.id ?? "",
						error: null,
					};
				});
			} else if (event.type === "error") {
				setState(previous => ({ ...previous, error: event.message }));
			}
		});
		return () => {
			current = false;
			unsubscribe?.();
		};
	}, [api]);

	const setSourceId = React.useCallback((sourceId: string) => {
		setState(previous => ({ ...previous, sourceId }));
	}, []);

	return <>{children({ ...state, setSourceId })}</>;
}

export function ReportRefreshButton({
	loading,
	onClick,
}: {
	loading: boolean;
	onClick: () => void;
}) {
	return (
		<button className="ui-icon-btn" type="button" onClick={onClick} disabled={loading} title="刷新报表">
			<Icon name="refresh" />
		</button>
	);
}

export function TrendBars({
	title,
	points,
	formatValue = formatCompactCount,
}: {
	title: string;
	points: Array<{ label: string; value: number }>;
	formatValue?: (value: number) => string;
}) {
	const visible = points.slice(-120);
	const maximum = Math.max(1, ...visible.map(point => point.value));
	if (visible.length === 0) return <p className="panel-muted">所选时间范围暂无活动。</p>;
	return (
		<div className="panel-trend" role="img" aria-label={title}>
			<div className="panel-trend-bars">
				{visible.map((point, index) => (
					<span
						className="panel-trend-bar"
						key={`${point.label}-${index}`}
						style={{ height: `${Math.max(2, (point.value / maximum) * 100)}%` }}
						title={`${point.label} · ${formatValue(point.value)}`}
					/>
				))}
			</div>
			<div className="panel-trend-axis">
				<span>{visible[0]?.label}</span>
				<span>{visible.at(-1)?.label}</span>
			</div>
			{points.length > visible.length && (
				<p className="panel-muted panel-trend-note">显示最近 {visible.length} 个时间点</p>
			)}
		</div>
	);
}

export function ReportState({
	loading,
	error,
	empty,
	onRetry,
}: {
	loading: boolean;
	error: string | null;
	empty: string;
	onRetry?: () => void;
}) {
	if (loading) {
		return (
			<div className="panel-state">
				<Icon name="loader" size={18} />
				<span>正在载入真实数据…</span>
			</div>
		);
	}
	if (error) {
		return (
			<div className="panel-state panel-state-error" role="alert">
				<Icon name="alert" size={18} />
				<span>{error}</span>
				{onRetry && (
					<button type="button" className="ui-btn" onClick={onRetry}>
						重试
					</button>
				)}
			</div>
		);
	}
	return <div className="panel-state panel-muted">{empty}</div>;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function dateLabel(value: number): string {
	return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" }).format(value);
}

export function rateLabel(value: number): string {
	return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}
