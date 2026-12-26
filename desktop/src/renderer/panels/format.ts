const COUNT_UNITS = ["", "K", "M", "B"] as const;

export function formatCompactCount(value: number): string {
	if (!Number.isFinite(value)) return "—";
	const sign = value < 0 ? "-" : "";
	const absolute = Math.abs(value);
	if (absolute < 1_000) return `${sign}${Math.round(absolute).toLocaleString("en-US")}`;

	let scaled = absolute;
	let unit = 0;
	while (scaled >= 1_000 && unit < COUNT_UNITS.length - 1) {
		scaled /= 1_000;
		unit++;
	}
	let rounded = Number(scaled.toFixed(2));
	if (rounded >= 1_000 && unit < COUNT_UNITS.length - 1) {
		rounded /= 1_000;
		unit++;
	}
	return `${sign}${rounded.toFixed(2).replace(/\.?0+$/, "")}${COUNT_UNITS[unit]}`;
}

export function formatCost(value: number): string {
	return Number.isFinite(value) ? `$${value.toFixed(2)}` : "—";
}

export function formatDuration(valueMs: number | null): string {
	if (valueMs === null || !Number.isFinite(valueMs)) return "—";
	if (valueMs < 1_000) return `${Math.round(valueMs)} ms`;
	return `${(valueMs / 1_000).toFixed(1)} 秒`;
}

export function formatTotalDuration(valueMs: number): string {
	return Number.isFinite(valueMs) ? `${(valueMs / 3_600_000).toFixed(2)} 小时` : "—";
}

export function formatDateTime(timestamp: number): string {
	const date = new Date(timestamp);
	if (!Number.isFinite(date.getTime())) return "—";
	return new Intl.DateTimeFormat("zh-CN", {
		dateStyle: "medium",
		timeStyle: "short",
	}).format(date);
}
