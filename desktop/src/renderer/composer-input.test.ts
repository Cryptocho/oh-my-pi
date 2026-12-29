import { describe, expect, it } from "bun:test";
import { fileReferencePrefix, findAtMention, moveInputHistory, type InputHistoryCursor } from "./composer-input";

describe("composer input attachments", () => {
	it("keeps the file button search active while typing without consuming the existing draft suffix", () => {
		const initial = { start: 2, end: 2, query: "", suffixLength: 2 };
		const typed = findAtMention("查看文件预览细节", 6, initial);
		expect(typed).toEqual({ ...initial, end: 6, query: "文件预览" });
		expect(findAtMention("查看文件预览细节", 8, typed)).toBeNull();
		expect(findAtMention("查看文件\n细节", 5, typed)).toBeNull();
	});

	it("searches a Unicode and spaced @path query without consuming text after the caret", () => {
		const text = "帮我看看 @src/你好 world.ts 后面的说明";
		const caret = text.indexOf(" 后面的");
		expect(findAtMention(text, caret)).toEqual({
			start: text.indexOf("@"),
			end: caret,
			query: "src/你好 world.ts",
		});
	});

	it("keeps an at-sign inside a path as part of the query", () => {
		expect(findAtMention("@src/邮箱@work.ts", "@src/邮箱@work.ts".length)).toEqual({
			start: 0,
			end: "@src/邮箱@work.ts".length,
			query: "src/邮箱@work.ts",
		});
	});

	it("searches a quoted spaced path without treating its closing quote as another completion", () => {
		expect(findAtMention('@"src/有 空格.ts', '@"src/有 空格.ts'.length)).toEqual({
			start: 0,
			end: '@"src/有 空格.ts'.length,
			query: "src/有 空格.ts",
		});
		expect(findAtMention('@"src/有 空格.ts"', '@"src/有 空格.ts"'.length)).toBeNull();
	});

	it("does not open path completion for an email-like @ or a previous line", () => {
		expect(findAtMention("name@example.com", 8)).toBeNull();
		expect(findAtMention("@first\nnext", " @first\n".length)).toBeNull();
	});

	it("leaves a quoted or bare @path prefix open while drilling into a directory", () => {
		expect(fileReferencePrefix("src/components")).toBe("@src/components/");
		expect(fileReferencePrefix("src/my folder")).toBe('@"src/my folder/');
		expect(fileReferencePrefix('src/a"folder')).toBe("@'src/a\"folder/");
		expect(fileReferencePrefix("src/a\"b'c")).toBeNull();
	});

	it("keeps one history cursor across repeated ↑ and lets ↓ return to the original draft", () => {
		const items = ["earlier", "latest"];
		let cursor: InputHistoryCursor | null = null;
		let text = "unsent draft";
		let next = moveInputHistory(cursor, items, text, -1);
		cursor = next.cursor;
		text = next.text;
		expect(text).toBe("latest");

		next = moveInputHistory(cursor, items, text, -1);
		cursor = next.cursor;
		text = next.text;
		expect(text).toBe("earlier");

		next = moveInputHistory(cursor, items, text, 1);
		cursor = next.cursor;
		text = next.text;
		expect(text).toBe("latest");

		next = moveInputHistory(cursor, items, text, 1);
		expect(next.text).toBe("unsent draft");
	});
});
