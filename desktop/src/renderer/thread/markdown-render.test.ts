import { describe, expect, it } from "bun:test";
import { IncrementalMarkdown, parseMarkdownBlocks } from "./markdown-render";
import type { MarkdownBlock } from "./markdown-render";
import { parseThreadFileTarget } from "./file-links";

function rendered(blocks: MarkdownBlock[]): string {
	return blocks.map(block => (block.kind === "html" ? block.html : block.highlighted)).join("\n");
}

describe("thread Markdown worker renderer", () => {
	it("renders GFM tables and disabled task checkboxes while keeping HTML, links, and images inert", () => {
		const blocks = parseMarkdownBlocks(
			[
				"| 名称 | 状态 |",
				"| --- | --- |",
				"| worker | running |",
				"",
				"- [ ] 待办",
				"",
				"<img src=x onerror=alert(1)>",
				"",
				"[危险](javascript:alert(1))",
				"",
				"![远程图片](https://example.invalid/image.png)",
			].join("\n"),
		);
		const html = rendered(blocks);

		expect(html).toContain("<table>");
		expect(html).toContain('<input class="task-list-item-checkbox" disabled="" type="checkbox">');
		expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
		expect(html).not.toContain("<img");
		expect(html).not.toContain('<a href="javascript:');
		expect(html).toContain("[图片附件：远程图片]");
	});

	it("reconciles streamed tables, list continuations, references, and split fences with a full parse at completion", () => {
		const source = [
			"[指南][guide]",
			"",
			"| 项目 | 状态 |",
			"| --- | --- |",
			"| worker | active |",
			"",
			"- 第一项",
			"",
			"  延续内容",
			"",
			"```ts",
			"const ready: boolean = true;",
			"```",
			"",
			"[guide]: https://example.invalid/docs",
		].join("\n");
		const chunks = [
			"[指南][gui",
			"de]\n\n| 项目 | 状态 |\n| ---",
			" | --- |\n| worker | active |\n\n- 第一项\n\n  延续内容\n\n`",
			"``ts\nconst ready: boolean = true;\n``",
			"`\n\n[guide]: https://example.invalid/docs",
		];
		const stream = new IncrementalMarkdown();
		stream.replace("", true);
		for (const chunk of chunks) stream.append(chunk);
		const finalBlocks = stream.finish().blocks;

		expect(finalBlocks).toEqual(parseMarkdownBlocks(source));
		expect(rendered(finalBlocks)).toContain("<table>");
		expect(rendered(finalBlocks)).toContain('href="https://example.invalid/docs"');
	});

	it("highlights an unfinished fenced code block without waiting for its closing fence", () => {
		const block = parseMarkdownBlocks("```ts\nconst ready: boolean = true;")[0];
		expect(block?.kind).toBe("code");
		if (!block || block.kind !== "code") return;
		expect(block.language).toBe("ts");
		expect(block.highlighted).toContain("hljs");
	});

	it("highlights tab-indented source while keeping its original code and trailing line boundary", () => {
		const source = [
			'import { CUSTOM_STATUS_LINE_DEFAULTS } from "../../../config/status-line-schema";',
			"export const STATUS_LINE_PRESETS = {",
			'\tcompact: { leftSegments: ["vim", "model"] },',
			"};",
		].join("\n");
		const block = parseMarkdownBlocks(`\`\`\`typescript\n${source}\n\`\`\``)[0];
		expect(block?.kind).toBe("code");
		if (!block || block.kind !== "code") return;
		expect(block.code).toBe(`${source}\n`);
		expect(block.code).toContain('\tcompact: { leftSegments: ["vim", "model"] },');
		expect(block.highlighted).toContain('<span class="hljs-keyword">import</span>');
		expect(block.highlighted).toContain('class="hljs-string"');
	});

	it("links plain, inline-code, and explicit project paths without touching fenced code or unsafe schemes", () => {
		const blocks = parseMarkdownBlocks(
			[
				"Read file.ts:42 and `src/a.ts:42:3`; see [a spaced file](<src/%E6%BA%90%20file.ts#L7-L9>).",
				"",
				"[web](https://example.invalid/docs) [local](file:///workspace/project/src/a.ts#L8-L10) [bad](javascript:alert(1))",
				"",
				"```text",
				"src/not-a-link.ts:42",
				"```",
			].join("\n"),
		);
		const html = rendered(blocks);

		expect(html).toContain('class="thread-file-link" href="file.ts:42"');
		expect(html).toContain('class="thread-file-link" href="src/a.ts:42:3"');
		expect(html).toContain('href="src/%E6%BA%90%20file.ts#L7-L9"');
		expect(html).toContain('href="https://example.invalid/docs"');
		expect(html).toContain('href="file:///workspace/project/src/a.ts#L8-L10"');
		expect(html).not.toContain('href="javascript:');
		expect(html).toContain("src/not-a-link.ts:42");
		expect(html).not.toContain('class="thread-file-link" href="src%2Fnot-a-link.ts');
	});

	it("keeps numeric, domain, and label-like inline code inert while honoring explicit extensionless links", () => {
		const html = rendered(
			parseMarkdownBlocks(
				"Values `1.2.3`, `98.6`, `GPT-6.3`, `example.com`, and `A/B`; open [README](README) or [Makefile](Makefile).",
			),
		);

		expect(html.match(/class="thread-file-link"/g)).toHaveLength(2);
		expect(html).toContain("<code>1.2.3</code>");
		expect(html).toContain("<code>A/B</code>");
		expect(html).toContain('href="README" class="thread-file-link"');
		expect(html).toContain('href="Makefile" class="thread-file-link"');
	});

	it("keeps bare and inline-code #L ranges intact through generated href parsing", () => {
		const html = rendered(parseMarkdownBlocks("Open src/app.ts#L42-L49 or `src/app.ts#L42-L49`."));
		const hrefs = [...html.matchAll(/<a class="thread-file-link" href="([^"]+)"/gu)].flatMap(match =>
			match[1] ? [match[1]] : [],
		);

		expect(hrefs).toEqual(["src/app.ts#L42-L49", "src/app.ts#L42-L49"]);
		expect(hrefs.map(parseThreadFileTarget)).toEqual([
			{ path: "src/app.ts", line: 42, endLine: 49 },
			{ path: "src/app.ts", line: 42, endLine: 49 },
		]);
	});

	it("resets snapshot text at text_start, then reconciles deltas and the authoritative final block", () => {
		const stream = new IncrementalMarkdown();
		stream.replace("隔离测试就绪。", true);
		stream.replace("", true);
		stream.append("隔离测试");
		stream.append("就绪。");
		const final = stream.replace("隔离测试就绪。", false);
		const html = rendered(final.blocks);

		expect(html.match(/隔离测试就绪。/g)).toHaveLength(1);
	});
});
