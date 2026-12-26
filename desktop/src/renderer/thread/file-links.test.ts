import { describe, expect, it } from "bun:test";
import { findThreadFileLinks, isThreadFileHref, parseThreadFileTarget, threadFileHref } from "./file-links";

describe("thread file links", () => {
	it("follows the CLI path:line and path:line:column conventions", () => {
		expect(parseThreadFileTarget("file.ts:42")).toEqual({ path: "file.ts", line: 42 });
		expect(parseThreadFileTarget("src/a.ts:42:3")).toEqual({ path: "src/a.ts", line: 42, column: 3 });
		expect(parseThreadFileTarget("src/a.ts:42-49")).toEqual({ path: "src/a.ts", line: 42, endLine: 49 });
		expect(parseThreadFileTarget("src/a.ts#L42-L49")).toEqual({ path: "src/a.ts", line: 42, endLine: 49 });
		const range = { path: "src/a.ts", line: 42, endLine: 49 };
		expect(parseThreadFileTarget(threadFileHref(range))).toEqual(range);
		expect(threadFileHref(range)).toBe("src/a.ts#L42-L49");
		const column = { path: "src/a.ts", line: 42, column: 3 };
		expect(threadFileHref(column)).toBe("src/a.ts:42:3");
		expect(parseThreadFileTarget(threadFileHref(column))).toEqual(column);
	});

	it("opens and autolinks copied path:L12-28 locations, including Unicode file names", () => {
		expect(parseThreadFileTarget("src/配置.ts:L12-28")).toEqual({
			path: "src/配置.ts",
			line: 12,
			endLine: 28,
		});
		expect(parseThreadFileTarget("file.ts:L12-12")).toEqual({ path: "file.ts", line: 12, endLine: 12 });
		expect(parseThreadFileTarget("custom://host/file.ts:L12-28")).toBeUndefined();
		expect(parseThreadFileTarget("custom:src/file.ts:L12-28")).toBeUndefined();
		expect(parseThreadFileTarget("file.ts:L0-2")).toBeUndefined();
		expect(parseThreadFileTarget("file.ts:L12-11")).toBeUndefined();
		expect(
			findThreadFileLinks("请检查 src/配置.ts:L12-28 和 file.ts:L12-12。").map(link => [
				link.target.path,
				link.target.line,
				link.target.endLine,
			]),
		).toEqual([
			["src/配置.ts", 12, 28],
			["file.ts", 12, 12],
		]);
	});

	it("decodes explicit Unicode, spaced, absolute, and file URL targets", () => {
		expect(parseThreadFileTarget("src/%E6%BA%90%20file.ts#L7-L9")).toEqual({
			path: "src/源 file.ts",
			line: 7,
			endLine: 9,
		});
		expect(parseThreadFileTarget("src/%E6%BA%90%20file.ts:42:3")).toEqual({
			path: "src/源 file.ts",
			line: 42,
			column: 3,
		});
		expect(parseThreadFileTarget("/workspace/project/src/a.ts:42:3")).toEqual({
			path: "/workspace/project/src/a.ts",
			line: 42,
			column: 3,
		});
		expect(parseThreadFileTarget("file:///workspace/project/%E6%BA%90%20file.ts#L4")).toEqual({
			path: "/workspace/project/源 file.ts",
			line: 4,
		});
		const spacedRange = { path: "src/源 file.ts", line: 7, endLine: 9 };
		expect(threadFileHref(spacedRange)).toBe("src/%E6%BA%90%20file.ts#L7-L9");
		expect(parseThreadFileTarget(threadFileHref(spacedRange))).toEqual(spacedRange);
	});

	it("recognizes only local file references and rejects unsafe schemes", () => {
		expect(isThreadFileHref("https://example.invalid/src/a.ts")).toBe(false);
		expect(isThreadFileHref("javascript:alert(1)")).toBe(false);
		expect(isThreadFileHref("file://other-host/project/a.ts")).toBe(false);
		expect(parseThreadFileTarget("README")).toEqual({ path: "README" });
		expect(parseThreadFileTarget("Makefile")).toEqual({ path: "Makefile" });
		expect(parseThreadFileTarget("src/a.ts:0")).toBeUndefined();
		expect(parseThreadFileTarget("src/a.ts#L9-L4")).toBeUndefined();
	});

	it("finds plain prose locations without mistaking a URL for a local path", () => {
		const links = findThreadFileLinks(
			"检查 file.ts:42、src/a.ts:42:3 和 /workspace/p/a.ts:4。再看 src/end.ts:7.保留 https://host.invalid/p/a.ts:42。",
		);
		expect(links.map(link => [link.target.path, link.target.line, link.target.column])).toEqual([
			["file.ts", 42, undefined],
			["src/a.ts", 42, 3],
			["/workspace/p/a.ts", 4, undefined],
			["src/end.ts", 7, undefined],
		]);
		expect(findThreadFileLinks("read_file · src/a.ts").map(link => link.target)).toEqual([{ path: "src/a.ts" }]);
		expect(findThreadFileLinks("1.2.3 98.6 GPT-6.3 example.com example.com:42 A/B")).toEqual([]);
	});

	it("links only explicit quoted @paths with spaces and leaves email text alone", () => {
		const text = "引用 @\"资料/需要引用.txt\" 和 @'src/drag projects.ts'；邮箱 user@example.com";
		const links = findThreadFileLinks(text);

		expect(links.map(link => [text.slice(link.start, link.end), link.target.path])).toEqual([
			['@"资料/需要引用.txt"', "资料/需要引用.txt"],
			["@'src/drag projects.ts'", "src/drag projects.ts"],
		]);
	});
});
