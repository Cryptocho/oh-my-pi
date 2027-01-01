/**
 * Corpus parity of the composer (`composer/editor`): every case replayed
 * stage by stage; rows (rendered cells) and hardware cursor at
 * every recorded width.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { type CorpusCase, CORPUS_DIR, corpusEnvironment, listCases, loadCase } from "@oh-my-pi/pi-tui/testing/corpus";
import settledFile from "./fixtures/settled-file-completion.json";
import { applyStage, compareStage, editorComposer } from "./harness";

const SCREEN = "composer/editor";

// The released capture sent `@日` in one batch, before its `@` lookup settled.
// With a pause at `@`, the editor draws this extra ANSI row.
function settledAnsiReference(c: CorpusCase, i: number): CorpusCase {
	const stage = c.stages[i]!;
	if (c.case !== "file autocomplete" || stage.label !== 'type " and @日"') return c;
	const row = c.theme === "light" ? settledFile.row.light : settledFile.row.dark;
	const rows = Object.fromEntries(
		Object.entries(stage.rows).map(([width, lines]) => [width, lines.includes(row) ? lines : [...lines, row]]),
	);
	return { ...c, stages: c.stages.with(i, { ...stage, rows }) };
}

describe.skipIf(!fs.existsSync(path.join(CORPUS_DIR, SCREEN)))(SCREEN, async () => {
	for (const file of await listCases(SCREEN)) {
		test(file, async () => {
			const corpusCase = await loadCase(file.replace(/\.json$/, ""));
			const env = corpusEnvironment(corpusCase.theme);
			await createRoot(async dispose => {
				const composer = editorComposer(corpusCase, env);
				const problems: string[] = [];
				for (let i = 0; i < corpusCase.stages.length; i++) {
					const stage = corpusCase.stages[i]!;
					if (i > 0) await applyStage(composer, env, stage.label);
					for (const problem of compareStage(settledAnsiReference(corpusCase, i), i, composer.node, env))
						problems.push(`[${i}] ${stage.label}: ${problem}`);
				}
				dispose();
				expect(problems).toEqual([]);
			});
		});
	}
});
