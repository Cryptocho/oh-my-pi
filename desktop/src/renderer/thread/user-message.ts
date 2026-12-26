import { findThreadFileLinks, type ThreadFileMatch } from "./file-links";

const PREVIEW_LINE_LIMIT = 5;
const PREVIEW_CHARACTER_LIMIT = 360;
const COLLAPSE_LINE_THRESHOLD = 8;
const COLLAPSE_CHARACTER_THRESHOLD = 420;

export interface UserMessagePreview {
	collapsed: boolean;
	preview: string;
	lineCount: number;
	characterCount: number;
}

interface TextRange {
	start: number;
	end: number;
}

function sliceWholeCharacter(text: string, limit: number): string {
	let end = Math.min(text.length, limit);
	if (end > 0) {
		const last = text.charCodeAt(end - 1);
		if (last >= 0xd800 && last <= 0xdbff) end--;
	}
	return text.slice(0, end);
}

function lineCount(text: string): number {
	let count = 1;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code === 13) {
			count++;
			if (text.charCodeAt(index + 1) === 10) index++;
		} else if (code === 10) count++;
	}
	return count;
}

function firstLines(text: string, limit: number): string {
	let count = 0;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code === 13 || code === 10) {
			count++;
			if (code === 13 && text.charCodeAt(index + 1) === 10) index++;
			if (count === limit) return text.slice(0, index + 1);
		}
	}
	return text;
}

function fencedCodeRanges(text: string): TextRange[] {
	const ranges: TextRange[] = [];
	let open: { start: number; closePattern: RegExp } | undefined;
	for (let start = 0; start < text.length;) {
		let end = start;
		while (end < text.length && text.charCodeAt(end) !== 10 && text.charCodeAt(end) !== 13) end++;
		const line = text.slice(start, end);
		const next = text.charCodeAt(end) === 13 && text.charCodeAt(end + 1) === 10 ? end + 2 : end + 1;
		if (!open) {
			const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
			if (marker) {
				const markerCharacter = marker[0] === "~" ? "~" : "`";
				open = {
					start,
					closePattern: new RegExp(`^ {0,3}${markerCharacter}{${marker.length},}[ \\t]*$`, "u"),
				};
			}
		} else if (open.closePattern.test(line)) {
			ranges.push({ start: open.start, end: Math.min(next, text.length) });
			open = undefined;
		}
		if (end === text.length) break;
		start = Math.min(next, text.length);
	}
	if (open) ranges.push({ start: open.start, end: text.length });
	return ranges;
}

/** A conservative visual preview; the source remains untouched for display, copying, and quoting. */
export function prepareUserMessagePreview(text: string): UserMessagePreview {
	const totalLines = lineCount(text);
	const collapsed = text.length > COLLAPSE_CHARACTER_THRESHOLD || totalLines > COLLAPSE_LINE_THRESHOLD;
	if (!collapsed) {
		return { collapsed: false, preview: text, lineCount: totalLines, characterCount: text.length };
	}
	let preview = firstLines(text, PREVIEW_LINE_LIMIT);
	if (preview.length > PREVIEW_CHARACTER_LIMIT) preview = sliceWholeCharacter(preview, PREVIEW_CHARACTER_LIMIT);
	if (preview.length < text.length) preview += "…";
	return { collapsed: true, preview, lineCount: totalLines, characterCount: text.length };
}

/** User-authored messages link only explicit @path mentions and CLI-style path:line locations. */
export function findExplicitUserFileReferences(text: string): ThreadFileMatch[] {
	const fencedRanges = fencedCodeRanges(text);
	let rangeIndex = 0;
	return findThreadFileLinks(text)
		.filter(match => match.target.line !== undefined || text[match.start] === "@" || text[match.start - 1] === "@")
		.map(match => (text[match.start - 1] === "@" ? { ...match, start: match.start - 1 } : match))
		.filter(match => {
			while (rangeIndex < fencedRanges.length && fencedRanges[rangeIndex]!.end <= match.start) rangeIndex++;
			const range = fencedRanges[rangeIndex];
			return range === undefined || match.start >= range.end || match.end <= range.start;
		});
}
