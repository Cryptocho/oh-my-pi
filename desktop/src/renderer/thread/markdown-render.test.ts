import { describe, expect, it } from "bun:test";
import { IncrementalMarkdown, parseMarkdownBlocks } from "./markdown-render";
import type { MarkdownBlock } from "./markdown-render";

function rendered(blocks: MarkdownBlock[]): string {
	return blocks.map(block => block.kind === "html" ? block.html : block.highlighted).join("\n");
}

describe("thread Markdown worker renderer", () => {
	it("renders GFM tables and disabled task checkboxes while keeping HTML, links, and images inert", () => {
		const blocks = parseMarkdownBlocks([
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
		].join("\n"));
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
