import { describe, expect, it } from "bun:test";
import { findExplicitUserFileReferences, prepareUserMessagePreview } from "./user-message";

describe("user message compact preview", () => {
	it("keeps short messages unchanged", () => {
		const text = "问题？\n引用两行。\n@src/file.ts";
		expect(prepareUserMessagePreview(text)).toEqual({
			collapsed: false,
			preview: text,
			lineCount: 3,
			characterCount: text.length,
		});
	});

	it("summarizes a long raw message without rewriting its source", () => {
		const text = [
			"外部文本文件 拖入 外部.txt：",
			"```text",
			"外部正文",
			"```",
			"选定文件片段 (src/anchors.ts:57-58)：",
			"```ts",
			"// LINE57_REAL_TARGET 真定位",
			"// LINE58_REAL_SELECTION 引用范围",
			"```",
			'@"资料/需要引用.txt"',
		].join("\n");
		const preview = prepareUserMessagePreview(text);

		expect(preview.collapsed).toBe(true);
		expect(preview.lineCount).toBe(10);
		expect(preview.characterCount).toBe(text.length);
		expect(preview.preview).toContain("外部文本文件 拖入 外部.txt");
		expect(preview.preview).not.toContain("LINE58_REAL_SELECTION");
		expect(text).toContain("LINE58_REAL_SELECTION");
	});

	it("does not split a surrogate pair when limiting an exceptionally long line", () => {
		const text = `${"字".repeat(359)}😀${"后".repeat(100)}`;
		const preview = prepareUserMessagePreview(text);
		const displayed = preview.preview.slice(0, -1);

		expect(preview.collapsed).toBe(true);
		expect(displayed).not.toMatch(/[\uD800-\uDBFF]$/u);
	});

	it("summarizes explicit file references without treating prose filenames or email as attachments", () => {
		const text = [
			"外部文本文件 拖入 外部.txt：",
			"选定文件片段 (src/anchors.ts:57-58)：",
			'@"资料/需要引用.txt"',
			"@src/relative.ts",
			"user@example.com",
		].join("\n");
		const references = findExplicitUserFileReferences(text);

		expect(references.map(reference => [text.slice(reference.start, reference.end), reference.target.path])).toEqual([
			["src/anchors.ts:57-58", "src/anchors.ts"],
			['@"资料/需要引用.txt"', "资料/需要引用.txt"],
			["@src/relative.ts", "src/relative.ts"],
		]);
	});

	it("does not mistake file-looking content inside pasted code fences for project references", () => {
		const text = [
			"selected src/anchors.ts:57-58",
			"```text",
			"src/external.ts:7",
			'@"quoted/path.ts"',
			"```",
			"@src/relative.ts",
		].join("\n");

		expect(findExplicitUserFileReferences(text).map(reference => text.slice(reference.start, reference.end))).toEqual(
			["src/anchors.ts:57-58", "@src/relative.ts"],
		);
	});
});
