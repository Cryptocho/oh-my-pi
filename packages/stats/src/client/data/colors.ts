/**
 * Categorical series colors. Every multi-series chart and table swatch draws
 * from {@link SERIES_COLORS}; ranking keeps the busiest series on the most
 * legible hues and the same key on the same hue across charts of one page.
 */

/** CSS tokens keep charts and their swatches in sync across theme changes. */
export const SERIES_COLORS = [
	"var(--chart-primary)",
	"var(--chart-secondary)",
	"var(--chart-mauve)",
	"var(--chart-yellow)",
	"var(--chart-green)",
	"var(--chart-blue)",
	"var(--chart-peach)",
	"var(--chart-teal)",
	"var(--chart-lavender)",
	"var(--chart-red)",
];

/** Neutral used for "Other" rollups and unknown buckets. */
export const OTHER_COLOR = "var(--chart-other)";

/** Stable identity of a model across providers: `model::provider`. */
export function modelKey(model: string, provider: string): string {
	return `${model}::${provider}`;
}

/**
 * Assign colors by descending weight (ties broken by key) so a model's hue is
 * determined by its rank, not by response order. Used by every per-model view.
 */
export function buildModelColorLookup(
	records: readonly { model: string; provider: string; totalRequests: number }[],
): Map<string, string> {
	return buildColorLookup(
		records.map(record => ({ key: modelKey(record.model, record.provider), weight: record.totalRequests })),
	);
}

/**
 * Generic form of {@link buildModelColorLookup} for any keyed, weighted series.
 * `palette` narrows the hues when some are spoken for on the same chart.
 */
export function buildColorLookup(
	items: readonly { key: string; weight: number }[],
	palette: readonly string[] = SERIES_COLORS,
): Map<string, string> {
	const ranked = [...items].sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
	return new Map(ranked.map((item, index) => [item.key, palette[index % palette.length]]));
}
