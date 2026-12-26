/** The `memory` look used by the local `learn` tool. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { MemoryTerm } from "../../tools/memory";
import { expandHint, standaloneErrorRows } from "./frame";
import { defineToolLook, toolProps } from "./look";

/** Learned content listed while collapsed. */
const COLLAPSED_ITEMS = 8;

function paintMemory(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as MemoryTerm | undefined;
	if (!term) return { rows: [] };
	const theme = cx.theme;
	if (term.error !== undefined) return { rows: standaloneErrorRows(cx, term.error) };
	const expanded = props.collapsed === false;
	const glyph = !term.result
		? theme.fg("muted", theme.symbols.symbol("status.pending"))
		: props.tone === "warning"
			? theme.fg("warning", theme.symbols.symbol("status.warning"))
			: theme.fg("accent", theme.symbols.symbol("tool.memory"));
	let head = `${glyph} ${theme.fg("accent", term.title)}`;
	if (term.outcome) head += ` ${theme.fg("dim", term.outcome)}`;
	const rows = term.result ? [truncate(head, cx.width, "")] : wrap(head, cx.width);
	const more = (text: string | undefined) =>
		rows.push(truncate(`  ${text ? `${theme.fg("dim", text)} ` : ""}${expandHint(theme)}`, cx.width, ""));
	if (term.items && term.items.length > 0) {
		const items = term.items;
		const shown = expanded ? items : items.slice(0, COLLAPSED_ITEMS);
		const prefix = `  ${theme.fg("muted", theme.symbols.symbol("format.bullet"))} `;
		const contentWidth = Math.max(1, cx.width - visibleWidth(prefix));
		for (const item of shown) rows.push(`${prefix}${theme.fg("muted", truncate(item, contentWidth))}`);
		if (shown.length < items.length) more(`${theme.symbols.ellipsis} ${items.length - shown.length} more`);
	}
	return { rows };
}

defineToolLook("memory", { paint: paintMemory, margin: true });
