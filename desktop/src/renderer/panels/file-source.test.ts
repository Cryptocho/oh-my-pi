import { expect, test } from "bun:test";
import { addressedSelection, clampPageOffset, highlightedLines, sourcePages, sourceSelection } from "./file-source";

test("可换行源码把嵌套的跨行高亮分开，不能将用户文字识别成标签", () => {
	const lines = highlightedLines(
		'<span class="hljs-comment">/*<span class="a">一\n二</span>\n&lt;span&gt;*/</span> a',
	);
	expect(lines).toEqual([
		'<span class="hljs-comment">/*<span class="a">一</span></span>',
		'<span class="hljs-comment"><span class="a">二</span></span>',
		'<span class="hljs-comment">&lt;span&gt;*/</span> a',
	]);
});

test("源文件选区使用原文件行号，保留缩进和中文字，选至行首不多算一行", () => {
	const [page] = sourcePages("上一行\r\n\tconst 云 = '𠀀';\r\n  下一行\r\n结束\r\n", 813);
	const selectedText = "\tconst 云 = '𠀀';\n  下一行\n";
	expect(sourceSelection(page!, page!.text.indexOf("\t"), selectedText)).toEqual({
		line: 814,
		endLine: 815,
		selectedText,
	});
	expect(sourceSelection(page!, 0, selectedText)).toBeUndefined();
	expect(addressedSelection(page!, { projectId: "a", relativePath: "src/云.ts", line: 815, endLine: 816 })).toEqual({
		line: 815,
		endLine: 816,
		selectedText: "  下一行\n结束",
	});
});

test("密集换行文件的分页不会改写空行、遗漏行号或将尾部换行当作额外行", () => {
	const text = `${"\n".repeat(4000)}最后一行\n`;
	const pages = sourcePages(text, 201);
	expect(pages.map(page => page.text).join("\n")).toBe(text.slice(0, -1));
	expect(pages.at(-1)?.last).toBe(4201);
	for (const page of pages) expect(page.last - page.first).toBeLessThan(1000);
});

test("链接指定的行范围跨越分页点时，仍能一次引用整段", () => {
	const target = { projectId: "a", relativePath: "x.ts", line: 1000, endLine: 1002 };
	const pages = sourcePages(`${"上下文\n".repeat(999)}甲\n乙\n丙\n后文`, 1, target);
	const page = pages.find(item => item.first <= target.line && item.last >= target.line)!;
	expect(addressedSelection(page, target)?.selectedText).toBe("甲\n乙\n丙");
});

test("从链接定位的中间页仍可向前翻到之前的源码页", () => {
	const pages = sourcePages(`${"line\n".repeat(2100)}end`, 1, {
		projectId: "a",
		relativePath: "large.ts",
		line: 1100,
	});
	const initial = pages.findIndex(page => page.last >= 1100);
	const previousOffset = clampPageOffset(-1, initial, pages.length);
	expect(initial).toBe(1);
	expect(initial + previousOffset).toBe(0);
});

test("超长行必须明确截断，不能拆开 Unicode 字符、伪造完整摘录或影响后续行", () => {
	const text = `前言\n${"a".repeat(65535)}𠀀末尾\n正文`;
	const pages = sourcePages(text, 34);
	const clipped = pages.find(page => page.clipped)!;
	expect(clipped.text.length).toBeLessThanOrEqual(65536);
	expect(clipped.text.endsWith("a")).toBe(true);
	expect(addressedSelection(clipped, { projectId: "a", relativePath: "代码", line: 35 })).toBeUndefined();
	expect(sourceSelection(pages.at(-1)!, 0, "正文")).toEqual({ line: 36, endLine: 36, selectedText: "正文" });
});
