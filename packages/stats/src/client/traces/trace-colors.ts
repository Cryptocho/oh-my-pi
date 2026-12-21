/**
 * Canvas palette for the trace flamegraph, resolved from the dashboard's CSS
 * design tokens so canvas drawing follows the active theme.
 */

import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { TraceSpanKind } from "../types";

/** Embedded viewers resolve canvas colors from their scoped style root. */
export const TraceThemeRoot = createContext<HTMLElement | null>(null);

export interface TraceTheme {
	/** Span fill per category. */
	category: Record<TraceSpanKind, string>;
	/** Error left-edge accent. */
	error: string;
	/** Error fill tint. */
	errorSoft: string;
	/** Marker diamond fill. */
	marker: string;
	/** Alternating turn-band fill. */
	turnBand: string;
	/** Ruler/lane hairlines. */
	grid: string;
	/** Ruler tick labels. */
	tick: string;
	/** Span label text drawn inside blocks. */
	spanText: string;
	/** Selection outline / minimap brush. */
	selection: string;
	/** Minimap brush fill. */
	brush: string;
	/** Canvas font stacks. */
	fontSans: string;
	fontMono: string;
}

/** CSS custom property backing each category (also used by DOM chips). */
export const CATEGORY_VARS: Record<TraceSpanKind, string> = {
	turn: "--ink-2",
	model: "--chart-primary",
	tool: "--warn",
	subagent: "--chart-secondary",
	background: "--ink-4",
};

function readTheme(root: HTMLElement): TraceTheme {
	const style = getComputedStyle(root);
	const v = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
	return {
		category: {
			turn: v(CATEGORY_VARS.turn, "#bac2de"),
			model: v(CATEGORY_VARS.model, "#89dceb"),
			tool: v(CATEGORY_VARS.tool, "#fab387"),
			subagent: v(CATEGORY_VARS.subagent, "#f5c2e7"),
			background: v(CATEGORY_VARS.background, "#9399b2"),
		},
		error: v("--bad", "#f38ba8"),
		errorSoft: v("--bad-soft", "rgba(243, 139, 168, 0.13)"),
		marker: v("--ink-1", "#cdd6f4"),
		turnBand: v("--hover", "rgba(205, 214, 244, 0.06)"),
		grid: v("--chart-grid", "rgba(205, 214, 244, 0.1)"),
		tick: v("--chart-axis", "#9399b2"),
		spanText: v("--ink-inverse", "#11111b"),
		selection: v("--focus", "#b4befe"),
		brush: v("--selected", "rgba(203, 166, 247, 0.16)"),
		fontSans: v("--font-sans", "system-ui, sans-serif"),
		fontMono: v("--font-mono", "ui-monospace, monospace"),
	};
}

/**
 * Current trace palette. Re-reads the tokens whenever the resolved theme
 * changes, without loading the live dashboard's theme preference store.
 */
export function useTraceTheme(): TraceTheme {
	const root = useContext(TraceThemeRoot) ?? document.documentElement;
	const [attrVersion, setAttrVersion] = useState(0);
	useEffect(() => {
		const observer = new MutationObserver(() => setAttrVersion(n => n + 1));
		const options = { attributes: true, attributeFilter: ["data-theme", "style", "class"] };
		observer.observe(document.documentElement, options);
		if (root !== document.documentElement) observer.observe(root, options);
		return () => observer.disconnect();
	}, [root]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: attrVersion triggers a CSS token re-read.
	return useMemo(() => readTheme(root), [root, attrVersion]);
}
