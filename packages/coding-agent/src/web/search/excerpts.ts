/**
 * Full source excerpts behind the shortened ones in a search result. Save all long snippets once per search and add a
 * raw local line range for each source, so `read` can reopen exactly the text the provider returned.
 */
import { flattenLine, logger, spillUrl } from "@oh-my-pi/pi-utils";
import { throwIfAborted } from "../../tools/tool-errors";
import type { SearchResultDetails } from "./types";

type SearchToolResult = { content: Array<{ type: "text"; text: string }>; details: SearchResultDetails };

/** Saves text as a new session spill and returns its id; undefined without a session store. */
export type SaveSpill = (text: string) => Promise<string | undefined>;

/** Longest source excerpt the result text shows whole; `formatForLLM` cuts longer ones. */
const MAX_SOURCE_EXCERPT_CHARS = 240;

/**
 * `result` with a raw read range per shortened source excerpt. Ranges count sanitized text, so secrets are never
 * written and redactions that change line breaks still point at the intended source. A pointer is only emitted when
 * its spill was saved successfully.
 */
export async function linkFullExcerpts(
	result: SearchToolResult,
	save: SaveSpill,
	sanitize: (text: string) => string = text => text,
	signal?: AbortSignal,
): Promise<SearchToolResult> {
	throwIfAborted(signal);
	if (result.details.error) return result;
	let spill = "";
	let line = 1;
	const ranges: Array<{ index: number; from: number; to: number }> = [];
	for (const [i, { title, url, snippet }] of result.details.response.sources.entries()) {
		if (!snippet || snippet.length <= MAX_SOURCE_EXCERPT_CHARS) continue;
		if (spill) {
			spill += "\n";
			line++;
		}
		// Keep the title and URL outside the range, which reopens the excerpt alone.
		spill += `${flattenLine(sanitize(`[${i + 1}] ${title} ${url}`))}\n`;
		line++;
		const safe = sanitize(snippet);
		const excerpt = safe.endsWith("\n") ? safe : `${safe}\n`;
		const lineCount = excerpt.split("\n").length - 1;
		spill += excerpt;
		ranges.push({ index: i + 1, from: line, to: line + lineCount - 1 });
		line += lineCount;
	}
	if (ranges.length === 0) return result;

	let id: string | undefined;
	try {
		id = await save(spill);
	} catch (error) {
		throwIfAborted(signal);
		logger.warn("Failed to save full web search excerpts", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	throwIfAborted(signal);
	if (!id) return result;

	const url = spillUrl(id);
	const pointers = ranges.map(({ index, from, to }) => `[${index}] ${url}:${from}-${to}:raw`);
	const text = `${result.content[0]!.text}\n\nFull text of the shortened excerpts, readable without fetching the pages:\n${pointers.join("\n")}`;
	throwIfAborted(signal);
	return { ...result, content: [{ type: "text", text }] };
}
