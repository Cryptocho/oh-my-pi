import { fileReferenceToken } from "./session";

export interface InputHistoryCursor {
	items: string[];
	index: number;
}

export interface AtMentionRange {
	start: number;
	end: number;
	query: string;
	/** The reference button starts a search without inserting a literal @ into the draft. */
	suffixLength?: number;
}

/** The @ completion owns only the current line prefix immediately before the caret. */
export function findAtMention(text: string, caret: number, previous?: AtMentionRange | null): AtMentionRange | null {
	const end = Math.max(0, Math.min(text.length, caret));
	if (previous?.suffixLength != null && end === text.length - previous.suffixLength && end >= previous.start) {
		const query = text.slice(previous.start, end);
		if (!query.includes("\n")) return { ...previous, query, end };
	}
	const lineStart = text.lastIndexOf("\n", Math.max(0, end - 1)) + 1;
	let start = text.lastIndexOf("@", end - 1);
	while (start >= lineStart) {
		const before = start === 0 ? "" : text[start - 1]!;
		if (!before || /[\s([{<"'`]/u.test(before)) break;
		start = text.lastIndexOf("@", start - 1);
	}
	if (start < lineStart) return null;
	const rawQuery = text.slice(start + 1, end);
	const quote = rawQuery[0] === '"' || rawQuery[0] === "'" ? rawQuery[0] : undefined;
	if (quote && rawQuery.slice(1).includes(quote)) return null;
	return { start, end, query: quote ? rawQuery.slice(1) : rawQuery };
}

/** An open @path prefix for continuing search inside a selected directory. */
export function fileReferencePrefix(path: string): string | null {
	if (!path || /[\r\n]/u.test(path)) return null;
	const directory = path.endsWith("/") ? path : `${path}/`;
	const token = fileReferenceToken(directory);
	if (!token) return null;
	return token.startsWith('@"') || token.startsWith("@'") ? token.slice(0, -1) : token;
}

export function moveInputHistory(
	cursor: InputHistoryCursor | null,
	items: string[],
	draft: string,
	direction: -1 | 1,
): { cursor: InputHistoryCursor; text: string } {
	const current = cursor ?? { items: [...items, draft], index: items.length };
	current.index = Math.max(0, Math.min(current.items.length - 1, current.index + direction));
	return { cursor: current, text: current.items[current.index]! };
}
