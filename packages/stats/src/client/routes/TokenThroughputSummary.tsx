import type { TokenThroughput } from "@oh-my-pi/pi-utils/token-throughput";
import { useEffect, useState } from "react";
import { getTokenThroughput } from "../api";
import { formatCompact, formatTokensPerSecond } from "../data/formatters";

export function TokenThroughputSummary({ active }: { active: boolean }) {
	const [sample, setSample] = useState<TokenThroughput | null>(null);
	const [error, setError] = useState(false);
	const [inputHistory, setInputHistory] = useState<number[]>([]);
	const [outputHistory, setOutputHistory] = useState<number[]>([]);

	useEffect(() => {
		if (!active) return;

		let disposed = false;
		let inFlight = false;
		let refreshRequested = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let controller: AbortController | undefined;
		const visible = () => document.visibilityState === "visible";
		const clearTimer = () => {
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
		};

		const poll = () => {
			clearTimer();
			if (disposed || !visible()) return;
			if (inFlight) {
				refreshRequested = true;
				return;
			}
			inFlight = true;
			refreshRequested = false;
			controller = new AbortController();
			const request = controller;
			void getTokenThroughput(request.signal)
				.then(next => {
					if (disposed || request.signal.aborted || !visible()) return;
					setSample(next);
					setError(false);
					setInputHistory(previous => [...previous, next.inputTokensPerSecond].slice(-30));
					setOutputHistory(previous => [...previous, next.outputTokensPerSecond].slice(-30));
				})
				.catch(() => {
					if (!disposed && !request.signal.aborted && visible()) setError(true);
				})
				.finally(() => {
					inFlight = false;
					controller = undefined;
					if (disposed || !visible()) return;
					if (refreshRequested) {
						refreshRequested = false;
						poll();
					} else {
						timer = setTimeout(poll, 1_000);
					}
				});
		};

		const onVisibilityChange = () => {
			if (!visible()) {
				clearTimer();
				controller?.abort();
			} else {
				poll();
			}
		};

		document.addEventListener("visibilitychange", onVisibilityChange);
		poll();
		return () => {
			disposed = true;
			clearTimer();
			controller?.abort();
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [active]);

	return (
		<section
			className="models-throughput"
			aria-label="All-agent token throughput"
			data-testid="token-throughput"
			data-status={error ? "reconnecting" : sample ? "live" : "starting"}
		>
			<header className="models-throughput-heading">
				<span className="models-throughput-title">
					<span className="models-throughput-live" />
					ALL-AGENT THROUGHPUT
				</span>
				<span className="models-throughput-window">
					{sample ? `${sample.windowSeconds}s ROLLING` : error ? "RECONNECTING" : "STARTING"}
				</span>
			</header>
			<div className="models-throughput-gauges">
				<TokenGauge
					label="INPUT"
					rate={sample?.inputTokensPerSecond ?? 0}
					history={inputHistory}
					color="var(--chart-teal)"
					minScale={20}
					testId="input"
				/>
				<TokenGauge
					label="OUTPUT"
					rate={sample?.outputTokensPerSecond ?? 0}
					history={outputHistory}
					color="var(--chart-mauve)"
					minScale={20}
					testId="output"
				/>
			</div>
		</section>
	);
}

const GAUGE_START_ANGLE = 135;
const GAUGE_SWEEP_ANGLE = 270;
const GAUGE_CENTER_X = 80;
const GAUGE_CENTER_Y = 70;
const GAUGE_RADIUS = 52;
const GAUGE_ARC_LENGTH = (GAUGE_RADIUS * GAUGE_SWEEP_ANGLE * Math.PI) / 180;

function gaugePoint(angle: number, radius: number) {
	const radians = (angle * Math.PI) / 180;
	return {
		x: GAUGE_CENTER_X + Math.cos(radians) * radius,
		y: GAUGE_CENTER_Y + Math.sin(radians) * radius,
	};
}

function gaugeScale(peak: number, minimum: number): number {
	const desired = Math.max(minimum, peak * 1.2);
	const magnitude = 10 ** Math.floor(Math.log10(desired));
	const step = [1, 2, 5, 10].find(candidate => magnitude * candidate >= desired) ?? 10;
	return magnitude * step;
}

function formatGaugeRate(value: number): string {
	return value >= 1_000 ? formatCompact(value) : formatTokensPerSecond(value);
}

function TokenGauge({
	label,
	rate,
	history,
	color,
	minScale,
	testId,
}: {
	label: string;
	rate: number;
	history: readonly number[];
	color: string;
	minScale: number;
	testId: string;
}) {
	const peak = Math.max(0, ...history);
	const scale = gaugeScale(peak, minScale);
	const ratio = Math.min(1, Math.max(0, rate / scale));
	const peakRatio = Math.min(1, Math.max(0, peak / scale));
	const angle = GAUGE_START_ANGLE + ratio * GAUGE_SWEEP_ANGLE;
	const peakAngle = GAUGE_START_ANGLE + peakRatio * GAUGE_SWEEP_ANGLE;
	const needleAngle = angle + 90;
	const tickAngles = Array.from({ length: 11 }, (_, index) => GAUGE_START_ANGLE + index * (GAUGE_SWEEP_ANGLE / 10));
	const peakPoint = gaugePoint(peakAngle, GAUGE_RADIUS + 4);
	return (
		<div
			className="models-gauge"
			data-testid={`throughput-${testId}`}
			data-animate={history.length > 1}
			style={{ "--gauge-color": color } as React.CSSProperties}
		>
			<div className="models-gauge-topline">
				<span>{label}</span>
				<span className="models-gauge-peak">PEAK {formatGaugeRate(peak)}</span>
			</div>
			<svg className="models-gauge-dial" viewBox="0 0 160 134" aria-hidden="true">
				<path
					className="models-gauge-track"
					d={gaugeArcPath()}
					fill="none"
					stroke="currentColor"
					strokeWidth="8"
					strokeLinecap="round"
				/>
				<path
					className="models-gauge-fill"
					d={gaugeArcPath()}
					fill="none"
					stroke="var(--gauge-color)"
					strokeWidth="8"
					strokeLinecap="round"
					strokeDasharray={`${ratio * GAUGE_ARC_LENGTH} ${GAUGE_ARC_LENGTH}`}
				/>
				{tickAngles.map((tick, index) => {
					const outer = gaugePoint(tick, GAUGE_RADIUS - 9);
					const inner = gaugePoint(tick, GAUGE_RADIUS - (index % 2 === 0 ? 16 : 13));
					return (
						<line
							key={tick}
							x1={outer.x}
							y1={outer.y}
							x2={inner.x}
							y2={inner.y}
							className={index % 2 === 0 ? "models-gauge-tick major" : "models-gauge-tick"}
						/>
					);
				})}
				{peak > 0 && <circle className="models-gauge-peak-mark" cx={peakPoint.x} cy={peakPoint.y} r="2.5" />}
				<g
					className="models-gauge-needle"
					style={{
						transform: `rotate(${needleAngle}deg)`,
						transformOrigin: `${GAUGE_CENTER_X}px ${GAUGE_CENTER_Y}px`,
						transformBox: "view-box",
					}}
				>
					<line
						x1={GAUGE_CENTER_X}
						y1={GAUGE_CENTER_Y}
						x2={GAUGE_CENTER_X}
						y2={GAUGE_CENTER_Y - GAUGE_RADIUS + 10}
					/>
				</g>
				<circle className="models-gauge-hub" cx={GAUGE_CENTER_X} cy={GAUGE_CENTER_Y} r="5" />
				<text className="models-gauge-scale" x="18" y="109">
					0
				</text>
				<text className="models-gauge-scale" x="142" y="109" textAnchor="end">
					{formatCompact(scale)}
				</text>
				<text className="models-gauge-number" x={GAUGE_CENTER_X} y="119" textAnchor="middle">
					{formatGaugeRate(rate)}
				</text>
				<text className="models-gauge-unit" x={GAUGE_CENTER_X} y="131" textAnchor="middle">
					TOKENS / SEC
				</text>
			</svg>
		</div>
	);
}

function gaugeArcPath(): string {
	const points = Array.from({ length: 73 }, (_, index) =>
		gaugePoint(GAUGE_START_ANGLE + index * (GAUGE_SWEEP_ANGLE / 72), GAUGE_RADIUS),
	);
	return points
		.map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(2)},${point.y.toFixed(2)}`)
		.join(" ");
}
