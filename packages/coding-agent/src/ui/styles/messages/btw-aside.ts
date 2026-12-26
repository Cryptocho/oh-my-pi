/** `omp.btw.aside` (`col`): a historical BTW injection card behind its accent rail. */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

defineRolePainter("col", "omp.btw.aside", (node, cx): Block => {
	const theme = cx.theme;
	// The theme's rail glyph (`btw.rail`: `▎`, `|` in ASCII) and the space after it.
	const glyph = `${theme.symbols.symbol("btw.rail")} `;
	const tone = node.props().tone;
	const rail = theme.fg(tone === "success" ? "success" : "accent", glyph);
	const inner = Math.max(1, cx.width - visibleWidth(glyph));
	const rows: string[] = [];
	for (const child of node.children()) {
		for (const row of cx.paint(child, inner).rows) rows.push(`${rail}${row}`);
	}
	return rows.length > 0 ? { rows } : EMPTY_BLOCK;
});
