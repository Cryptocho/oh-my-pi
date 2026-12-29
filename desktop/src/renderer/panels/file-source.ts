import type { ProjectFileTarget } from "../../bridge";

// Limit both the number of rows laid out by Chromium and the work sent to the shared Markdown worker.
const MAX_ROWS = 1000;
const MAX_CHARS = 64 * 1024;

export interface SourcePage {
	first: number;
	last: number;
	text: string;
	clipped: boolean;
}

export function clampPageOffset(offset: number, initial: number, pageCount: number): number {
	return Math.max(-initial, Math.min(offset, Math.max(0, pageCount - 1 - initial)));
}

export function sourcePages(content: string, firstLine: number, target?: ProjectFileTarget): SourcePage[] {
	const text = content.replaceAll("\r\n", "\n");
	const pages: SourcePage[] = [];
	let start = 0;
	let first = firstLine;
	let line = first;
	let targetOffset = 0;
	for (let offset = 0; offset < text.length; line++) {
		const newline = text.indexOf("\n", offset);
		const end = newline < 0 ? text.length : newline;
		if (target?.line === line) targetOffset = offset;
		while (line > first && (line - first >= MAX_ROWS || end - start > MAX_CHARS)) {
			// If a page break bisects a linked range, move it to the beginning of that range.
			const keepRange = target?.line && target.line > first && target.line < line && (target.endLine ?? 0) >= line;
			const split = keepRange ? targetOffset : offset;
			const next = keepRange ? target.line! : line;
			pages.push({ first, last: next - 1, text: text.slice(start, split - 1), clipped: false });
			first = next;
			start = split;
		}
		if (end - start > MAX_CHARS) {
			// Minified files can put an entire MiB on one line. Never split a surrogate pair or invent line numbers.
			const limit = start + MAX_CHARS;
			const stop = /[\uD800-\uDBFF]/.test(text[limit - 1]!) ? limit - 1 : limit;
			pages.push({ first, last: line, text: text.slice(start, stop), clipped: true });
			first = line + 1;
			start = end + 1;
		}
		offset = end + 1;
	}
	if (first < line) {
		pages.push({
			first,
			last: line - 1,
			text: text.slice(start, text.endsWith("\n") ? -1 : undefined),
			clipped: false,
		});
	}
	return pages;
}

export interface SourceSelection {
	line: number;
	endLine: number;
	selectedText: string;
}

// highlight.js escapes the source and emits nested spans, some spanning several source lines.
// Reopen those spans on the next line so a wrapped row can still share its height with the gutter.
export function highlightedLines(markup: string): string[] {
	const stack: string[] = [];
	return markup.split("\n").map(line => {
		const prefix = stack.join("");
		for (const [tag] of line.matchAll(/<span\b[^>]*>|<\/span>/g)) {
			if (tag === "</span>") stack.pop();
			else stack.push(tag);
		}
		return prefix + line + "</span>".repeat(stack.length);
	});
}

export function sourceSelection(page: SourcePage, offset: number, selectedText: string): SourceSelection | undefined {
	if (!selectedText.trim() || offset < 0 || !page.text.startsWith(selectedText, offset)) return;
	const line = page.first + page.text.slice(0, offset).split("\n").length - 1;
	const endLine = line + selectedText.replace(/\n$/, "").split("\n").length - 1;
	return { line, endLine, selectedText };
}

export function addressedSelection(page: SourcePage, target: ProjectFileTarget): SourceSelection | undefined {
	const { line, endLine = line } = target;
	if (!line || !endLine || line < page.first || endLine > page.last || page.clipped) return;
	const selectedText = page.text
		.split("\n")
		.slice(line - page.first, endLine - page.first + 1)
		.join("\n");
	if (selectedText.trim()) return { line, endLine, selectedText };
}

export function formatBytes(value: number): string {
	if (!Number.isFinite(value) || value < 0) return "大小未知";
	if (value < 1024) return `${value} B`;
	if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
	return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}
