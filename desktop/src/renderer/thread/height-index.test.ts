import { describe, expect, it } from "bun:test";
import { HeightIndex } from "./height-index";

describe("Thread variable-height index", () => {
	it("keeps row lookup and scroll offsets correct after real row measurements and a prepended history page", () => {
		const index = new HeightIndex();
		index.sync(["m2", "m3", "m4"], () => 80);
		index.update(1, 240);
		index.update(2, 120);
		expect(index.offset(2)).toBe(320);
		expect(index.indexAt(315)).toBe(1);

		index.sync(["m0", "m1", "m2", "m3", "m4"], () => 90);
		expect(index.height(2)).toBe(80);
		expect(index.height(3)).toBe(240);
		expect(index.offset(4)).toBe(500);
		expect(index.indexAt(410)).toBe(3);
	});

	it("resolves offsets in a 10,000-row transcript without storing a full rendered list", () => {
		const index = new HeightIndex();
		index.sync(
			Array.from({ length: 10_000 }, (_, row) => `row-${row}`),
			() => 72,
		);
		index.update(8_200, 1_240);
		expect(index.offset(8_201)).toBe(8_200 * 72 + 1_240);
		expect(index.indexAt(8_200 * 72 + 900)).toBe(8_200);
		expect(index.total).toBe(9_999 * 72 + 1_240);
	});

	it("retains the measured height needed to restore an anchor deep inside a long reply", () => {
		const index = new HeightIndex();
		index.sync(["before", "long-reply", "after"], () => 90);
		index.update(1, 8_400);
		const savedOffset = index.offset(1) + 5_000;

		index.sync(["before", "long-reply", "after"], () => 3_600);

		expect(index.height(1)).toBe(8_400);
		expect(index.indexAt(savedOffset)).toBe(1);
		expect(index.offset(1) + 5_000).toBe(savedOffset);
	});

	it("keeps a block-relative Markdown reading position stable as earlier lazy blocks are measured", () => {
		const index = new HeightIndex();
		index.sync(["intro", "heading", "paragraph", "current"], () => 50);
		const anchor = { blockIndex: 3, offsetWithinBlock: 18 };
		let scrollTop = index.offset(anchor.blockIndex) + anchor.offsetWithinBlock;

		for (const [row, height] of [
			[0, 82],
			[1, 34],
			[2, 116],
		]) {
			const viewportBlock = index.indexAt(scrollTop);
			const previousHeight = index.height(row);
			if (index.update(row, height) && row < viewportBlock) scrollTop += height - previousHeight;
		}

		expect(scrollTop).toBe(index.offset(anchor.blockIndex) + anchor.offsetWithinBlock);
		expect(index.indexAt(scrollTop)).toBe(anchor.blockIndex);
	});
});
