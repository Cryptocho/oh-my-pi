import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import markdownItTaskLists from "markdown-it-task-lists";
import hljs from "highlight.js/lib/common";

export type MarkdownBlock =
	| { kind: "html"; html: string; start: number }
	| { kind: "code"; code: string; language: string; highlighted: string; lines: number; start: number };

const safeHref = (href: string): boolean => {
	return /^https?:\/\//i.test(href);
};

function highlightCode(code: string, language: string): string {
	if (!language || !hljs.getLanguage(language)) return escapeHtml(code);
	try {
		return hljs.highlight(code, { language, ignoreIllegals: true }).value;
	} catch {
		return escapeHtml(code);
	}
}

const markdown = new MarkdownIt({
	html: false,
	linkify: true,
	typographer: false,
	breaks: false,
	highlight: (code, language, _attributes) => highlightCode(code, language),
});
markdown.validateLink = safeHref;
markdown.use(markdownItTaskLists, { enabled: false, label: true, labelAfter: false });

const defaultLinkOpen = markdown.renderer.rules.link_open;
markdown.renderer.rules.link_open = (tokens, index, options, env, self) => {
	const token = tokens[index]!;
	const href = token.attrGet("href");
	if (!href || !safeHref(href)) {
		token.attrSet("href", "#");
		token.attrSet("aria-disabled", "true");
	} else {
		token.attrSet("target", "_blank");
		token.attrSet("rel", "noopener noreferrer");
	}
	return defaultLinkOpen
		? defaultLinkOpen(tokens, index, options, env, self)
		: self.renderToken(tokens, index, options);
};
markdown.renderer.rules.image = (tokens, index) => {
	const token = tokens[index]!;
	const alt = token.content || token.attrGet("alt") || "图片附件";
	return `<span class="thread-markdown-image">[图片附件：${escapeHtml(alt)}]</span>`;
};

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, char => {
		switch (char) {
			case "&":
				return "&amp;";
			case "<":
				return "&lt;";
			case ">":
				return "&gt;";
			case '"':
				return "&quot;";
			default:
				return "&#39;";
		}
	});
}

function lineOffsets(source: string): number[] {
	const offsets = [0];
	for (let index = 0; index < source.length; index++) {
		if (source.charCodeAt(index) === 10) offsets.push(index + 1);
	}
	return offsets;
}

function topLevelGroups(tokens: Token[]): Token[][] {
	const groups: Token[][] = [];
	let current: Token[] = [];
	for (const token of tokens) {
		if (current.length > 0 && token.level === 0 && token.nesting >= 0) {
			groups.push(current);
			current = [];
		}
		current.push(token);
		if (
			current.length === 1 &&
			token.level === 0 &&
			token.nesting === 0 &&
			(token.type === "fence" || token.type === "code_block" || token.type === "hr" || token.type === "html_block")
		) {
			groups.push(current);
			current = [];
		}
	}
	if (current.length > 0) groups.push(current);
	return groups;
}

export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
	if (source.length === 0) return [];
	const env = {};
	const tokens = markdown.parse(source, env);
	const offsets = lineOffsets(source);
	const blocks: MarkdownBlock[] = [];
	for (const group of topLevelGroups(tokens)) {
		const first = group[0]!;
		const startLine = first.map?.[0] ?? 0;
		const start = offsets[startLine] ?? source.length;
		if (group.length === 1 && (first.type === "fence" || first.type === "code_block")) {
			const language = first.info.trim().split(/\s+/, 1)[0] ?? "";
			blocks.push({
				kind: "code",
				code: first.content,
				language,
				highlighted: first.type === "fence" ? highlightCode(first.content, language) : escapeHtml(first.content),
				lines: first.content.length === 0 ? 0 : (first.content.match(/\n/g)?.length ?? 0) + 1,
				start,
			});
			continue;
		}
		blocks.push({
			kind: "html",
			html: markdown.renderer.render(group, markdown.options, env),
			start,
		});
	}
	return blocks;
}

export interface MarkdownPatch {
	replaceFrom: number;
	blocks: MarkdownBlock[];
	count: number;
}

/** Keeps finished top-level blocks and reparses only the still-open Markdown tail. */
export class IncrementalMarkdown {
	#stable: MarkdownBlock[] = [];
	#tail = "";
	#sourceParts: string[] = [];

	replace(source: string, streaming: boolean): MarkdownPatch {
		const blocks = parseMarkdownBlocks(source);
		this.#sourceParts = streaming ? [source] : [];
		if (!streaming || blocks.length === 0) {
			this.#stable = streaming ? [] : blocks;
			this.#tail = streaming ? source : "";
			return {
				replaceFrom: 0,
				blocks: streaming ? blocks : this.#stable,
				count: blocks.length,
			};
		}
		const last = blocks.at(-1)!;
		this.#stable = blocks.slice(0, -1);
		this.#tail = source.slice(last.start);
		const tailBlocks = parseMarkdownBlocks(this.#tail);
		return {
			replaceFrom: 0,
			blocks: [...this.#stable, ...tailBlocks],
			count: this.#stable.length + tailBlocks.length,
		};
	}

	append(delta: string): MarkdownPatch {
		if (!delta) return { replaceFrom: this.#stable.length, blocks: [], count: this.#stable.length };
		const replaceFrom = this.#stable.length;
		this.#sourceParts.push(delta);
		this.#tail += delta;
		const blocks = parseMarkdownBlocks(this.#tail);
		if (blocks.length > 1) {
			const stableTail = blocks.slice(0, -1);
			this.#stable.push(...stableTail);
			const last = blocks.at(-1)!;
			this.#tail = this.#tail.slice(last.start);
			const tailBlocks = parseMarkdownBlocks(this.#tail);
			return {
				replaceFrom,
				blocks: [...stableTail, ...tailBlocks],
				count: this.#stable.length + tailBlocks.length,
			};
		}
		return { replaceFrom, blocks, count: this.#stable.length + blocks.length };
	}

	finish(): MarkdownPatch {
		const blocks = parseMarkdownBlocks(this.#sourceParts.join(""));
		this.#stable = blocks;
		this.#tail = "";
		this.#sourceParts = [];
		return { replaceFrom: 0, blocks, count: this.#stable.length };
	}
}
