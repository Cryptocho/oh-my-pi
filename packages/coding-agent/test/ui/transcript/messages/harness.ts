/**
 * Corpus checks for `transcript/<screen>` message blocks.
 *
 * A screen test builds the block for a case, then replays the case's stage
 * labels as model changes. Terminal rows are compared at every recorded width.
 *
 * Rows a screen does not match on purpose are listed deviations
 * (`../../deviations.ts`); one naming its stages and widths that starts
 * matching fails the test so the list stays honest.
 */

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Accessor, createRoot, isUiNode, type JSXNode, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, type StaticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { firstCellDiff } from "@oh-my-pi/pi-tui/testing/cells";
import { CORPUS_DIR, type CorpusCase, corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import "../../../../src/ui/styles/messages";
import { captureStage, skipsAt } from "../../deviations";

/** The single node a component renders. */
export function single(node: JSXNode): UiNode {
	if (isUiNode(node)) return node;
	throw new Error("expected the component to render one node");
}

/** The node a dynamic component (a region) currently renders. */
export function region(node: JSXNode): Accessor<UiNode> {
	const nodes = resolveChildren(node);
	return () => {
		const list = nodes();
		if (list.length !== 1) throw new Error(`expected one node, the region holds ${list.length}`);
		return list[0]!;
	};
}

/** A block under test and how its model moves through the stages. */
export interface StageDriver {
	/** The block's node (an accessor when the block is a region whose node changes). */
	readonly node: UiNode | Accessor<UiNode>;
	/** Apply the change a stage label stands for (stage 0 is the initial state). */
	apply?(label: string, index: number): void;
	/** The viewport rows the transcript allocates to the block, when it fixes them. */
	height?(): number | undefined;
}

/** Builds the block of a case. */
export type CaseBuilder = (corpusCase: CorpusCase, env: StaticEnvironment) => StageDriver;

/** Results of one screen run (for the deviation report). */
export interface ScreenResult {
	readonly screen: string;
	stages: number;
	rowsPassed: number;
	readonly deviations: string[];
}

const results: ScreenResult[] = [];

/** Every result recorded so far in this process. */
export function screenResults(): readonly ScreenResult[] {
	return results;
}

/** One test per case of `transcript/<screen>`; skipped when the corpus is absent. */
export function screenSuite(screen: string, build: CaseBuilder): void {
	const dir = path.join(CORPUS_DIR, "transcript", screen);
	const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(file => file.endsWith(".dark.json")) : [];
	const result: ScreenResult = {
		screen,
		stages: 0,
		rowsPassed: 0,
		deviations: [],
	};
	results.push(result);
	describe.skipIf(files.length === 0)(`transcript/${screen}`, () => {
		for (const file of files.sort()) {
			const kase = file.replace(/\.dark\.json$/, "");
			test(kase, async () => {
				const corpusCase = (await Bun.file(path.join(dir, file)).json()) as CorpusCase;
				const env = corpusEnvironment(corpusCase.theme);
				const failures: string[] = [];
				const stale: string[] = [];
				createRoot(dispose => {
					const driver = build(corpusCase, env);
					corpusCase.stages.forEach((stage, index) => {
						if (index > 0) driver.apply?.(stage.label, index);
						result.stages++;
						const node = isUiNode(driver.node) ? driver.node : driver.node();
						const ref = {
							screen: `transcript/${screen}`,
							case: kase,
							index,
							label: stage.label,
						};
						let rowsOk = true;
						const painted: Record<string, readonly string[]> = {};
						for (const width of corpusCase.widths) {
							const expected = stage.rows[String(width)] ?? [];
							const actual = paintNode(env, node, width, driver.height?.()).rows;
							painted[String(width)] = actual;
							const diff = firstCellDiff(expected, actual);
							const why = skipsAt(ref, "rows", width);
							if (diff && !why) {
								rowsOk = false;
								failures.push(`stage ${index} (${stage.label}) @${width}: ${diff}`);
							} else if (diff && why) {
								rowsOk = false;
								result.deviations.push(`${kase} stage ${index} (${stage.label}) @${width}: ${why.reason}`);
							} else if (why?.stages && why.widths) {
								stale.push(`${kase}/${index}/${width}`);
							}
						}
						captureStage({
							screen: ref.screen,
							file: `${kase}.dark.json`,
							index,
							label: stage.label,
							rows: painted,
						});
						if (rowsOk) result.rowsPassed++;
					});
					dispose();
				});
				if (failures.length > 0) throw new Error(`\n${failures.join("\n")}`);
				expect(stale).toEqual([]);
			});
		}
	});
}
