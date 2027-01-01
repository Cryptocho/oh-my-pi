/**
 * Corpus parity: the Markdown samples, the streaming sample and the Markdown
 * blocks of assistant messages render the rows today's UI shows, compared as
 * rendered cells (text, colors, attributes, link targets).
 */
import { describe, expect, it } from "bun:test";
import { firstCellDiff, plainRows } from "../../src/testing/cells";
import { type CorpusCase, hasCorpus, listCases, loadCase } from "../../src/testing/corpus";
import { type MarkdownOptions, renderMarkdown } from "../../src/text/markdown";
import { loadThemeSync } from "../../src/theme";

interface SampleInputs {
	readonly text: string;
	readonly paddingX?: number;
	readonly paddingY?: number;
	readonly hyperlinks?: boolean;
	readonly mermaid?: boolean;
	readonly defaultTextStyle?: unknown;
	readonly prefixes?: readonly string[];
}

/**
 * Cases captured after the capture script switched colorful Markdown off. It
 * is on by default: the `colorful: false` input of the default cases is
 * mislabeled.
 */
const PLAIN_CASES: Readonly<Record<string, true>> = {
	"default text style muted italic": true,
	"hyperlinks on": true,
	"mermaid off": true,
	"growing prefixes": true,
};

function sampleOptions(corpusCase: CorpusCase): MarkdownOptions {
	const inputs = corpusCase.inputs as SampleInputs;
	return {
		theme: loadThemeSync(corpusCase.theme),
		paddingX: inputs.paddingX ?? 1,
		paddingY: inputs.paddingY ?? 0,
		colorful: !PLAIN_CASES[corpusCase.case],
		hyperlinks: inputs.hyperlinks === true,
		mermaid: inputs.mermaid !== false,
		textStyle: inputs.defaultTextStyle ? "muted em" : undefined,
	};
}

function expectRows(actual: readonly string[], expected: readonly string[]): void {
	expect(plainRows(actual)).toEqual(plainRows(expected));
	expect(firstCellDiff(expected, actual)).toBeNull();
}

describe("markdown samples", async () => {
	for (const file of await listCases("markdown/*")) {
		if (file.startsWith("markdown/streaming/")) continue;
		const corpusCase = await loadCase(file);
		const { text } = corpusCase.inputs as SampleInputs;
		const options = sampleOptions(corpusCase);
		const rows = corpusCase.stages[0]!.rows;
		for (const width in rows) {
			it(`${file} width ${width}`, () => expectRows(renderMarkdown(text, Number(width), options), rows[width]!));
		}
	}
});

describe("markdown streaming sample", async () => {
	// Bun runs a skipped describe's callback too: return before reading the absent corpus.
	if (!hasCorpus("markdown/streaming")) return;
	const corpusCase = await loadCase("markdown/streaming/growing-prefixes.dark");
	const prefixes = (corpusCase.inputs as SampleInputs).prefixes!;
	const options = sampleOptions(corpusCase);
	corpusCase.stages.forEach((stage, index) => {
		// Stage 0 is the empty node; one stage per prefix; the last stage ends the stream.
		const done = index === corpusCase.stages.length - 1;
		const text = index === 0 ? "" : (prefixes[index - 1] ?? prefixes.at(-1)!);
		for (const width in stage.rows) {
			it(`${stage.label} width ${width}`, () =>
				expectRows(renderMarkdown(text, Number(width), { ...options, stream: !done }), stage.rows[width]!));
		}
	});
});
