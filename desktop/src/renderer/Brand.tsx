import { useId } from "react";
import { LOGO, LOGO_WIDTH } from "../../../packages/coding-agent/src/ui/welcome/logo";

// A terminal cell occupies 2 × 4 units. Keep the dither at the foot of the short leg.
const silhouette = LOGO.map((row, y) =>
	Array.from(row, (cell, x) => {
		if (cell === " ") return "";
		const shape = cell === "▒" ? "h1v1h-1z m1 1h1v1h-1z m-1 1h1v1h-1z m1 1h1v1h-1z" : "h2v4h-2z";
		return `M${2 * x} ${4 * y}${shape}`;
	}).join(""),
).join("");

export function Brand({ size = 30, animate = false }: { size?: number; animate?: boolean }) {
	const gradient = useId();
	const width = LOGO_WIDTH * 2;
	const height = LOGO.length * 4;
	const shineId = `brand-shine-${gradient}`;
	const clipId = `brand-clip-${gradient}`;
	return (
		<svg
			className={`brand-logo${animate ? " brand-logo-animated" : ""}`}
			width={size}
			height={(size * height) / width}
			viewBox={`0 0 ${width} ${height}`}
			aria-hidden="true"
		>
			<defs>
				<linearGradient id={gradient} x2="100%" y2="100%">
					<stop stopColor="#f84fcc" />
					<stop offset=".5" stopColor="#9362f4" />
					<stop offset="1" stopColor="#00dbe4" />
				</linearGradient>
				{animate && (
					<>
						<linearGradient
							id={shineId}
							gradientUnits="userSpaceOnUse"
							x1="0"
							y1="0"
							x2={width}
							y2={height}
						>
							<stop stopColor="white" stopOpacity="0" />
							<stop offset=".44" stopColor="white" stopOpacity="0" />
							<stop offset=".5" stopColor="white" stopOpacity=".96" />
							<stop offset=".56" stopColor="white" stopOpacity="0" />
							<stop offset="1" stopColor="white" stopOpacity="0" />
						</linearGradient>
						<clipPath id={clipId}>
							<path d={silhouette} />
						</clipPath>
					</>
				)}
			</defs>
			<path fill={`url(#${gradient})`} d={silhouette} />
			{animate && (
				<g clipPath={`url(#${clipId})`}>
					<g className="brand-shine">
						<rect x={-width} y={-height} width={3 * width} height={3 * height} fill={`url(#${shineId})`} />
					</g>
				</g>
			)}
		</svg>
	);
}
