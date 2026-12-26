import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { signal } from "@oh-my-pi/pi-tui";
import "../../../src/ui/styles/messages";
import { printRows } from "../../../src/ui/print-rows";
import {
	AssistantMessageBlock,
	type AssistantMessageModel,
} from "../../../src/ui/transcript/messages/assistant-message";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/render";
import { setMarkdownLook } from "@oh-my-pi/pi-tui/text/markdown/look";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { assistantMessage } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const withContent = (content: AssistantMessage["content"]) => assistantMessage(content, { timestamp: Date.now() });
const createAssistantMessage = (markdown: string) => withContent([{ type: "text", text: markdown }]);
const FLOWCHART = "```mermaid\nflowchart TD\n  Start-->Stop\n```";

/** A settled assistant block's plain rows at `width` (no terminal images). */
function render(message: AssistantMessage, model: Partial<AssistantMessageModel> = {}, width = 120): string {
	const full: AssistantMessageModel = { message: signal(message), finalized: signal(true), ...model };
	return printRows(() => AssistantMessageBlock({ model: full }), width)
		.map(line => Bun.stripANSI(line).trimEnd())
		.join("\n");
}

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	resetSettingsForTest();
});

describe("assistant message mermaid markdown", () => {
	it("renders fenced Mermaid ASCII without a terminal image protocol", () => {
		const rendered = render(createAssistantMessage(FLOWCHART));
		expect(rendered).toContain("Start");
		expect(rendered).toContain("Stop");
		expect(rendered).toMatch(/[►▼]/);
		for (const source of ["Start--", "```mermaid", "flowchart TD"]) expect(rendered).not.toContain(source);
	});

	it("aligns box borders for CJK labels in display columns", () => {
		// Hangul is 2 terminal columns wide, so every row of a single-node diagram
		// must measure the same display width or the right border drifts.
		const rendered = render(createAssistantMessage("```mermaid\nflowchart TD\n  A[수집 스케줄러]\n```"));
		const boxRows = rendered.split("\n").filter(line => /[┌│└]/.test(line));
		expect(boxRows.length).toBeGreaterThanOrEqual(3);
		expect(new Set(boxRows.map(line => Bun.stringWidth(line))).size).toBe(1);
	});

	it("falls back to the fenced code block when Mermaid rendering fails", () => {
		expect(render(createAssistantMessage("```mermaid\nthis is not mermaid\n```"))).toContain("this is not mermaid");
	});
});

describe("assistant message markdown look", () => {
	afterEach(() => setMarkdownLook({ colorful: true, mermaid: true, linkUrls: true }));

	it("draws headings in mdHeading when colorful Markdown is off", () => {
		setMarkdownLook({ colorful: false, mermaid: true, linkUrls: true });
		const message = createAssistantMessage("# Title\n\nbody");
		const rows = printRows(
			() => AssistantMessageBlock({ model: { message: signal(message), finalized: signal(true) } }),
			40,
		);
		const heading = rows.find(row => Bun.stripANSI(row).includes("Title"))!;
		const headingOf = (colorful: boolean): string =>
			renderMarkdown("# Title", 40, { theme: currentTheme(), colorful })[0]!.trim();
		expect(headingOf(false)).not.toBe(headingOf(true));
		expect(heading).toContain(headingOf(false));
	});

	it("keeps mermaid fences as code when mermaid rendering is off", () => {
		setMarkdownLook({ colorful: true, mermaid: false, linkUrls: true });
		expect(render(createAssistantMessage(FLOWCHART))).toContain("flowchart TD");
	});
});

describe("assistant message images", () => {
	it("renders assistant images in content order and honors image visibility", () => {
		const message = withContent([
			{ type: "text", text: "Before image" },
			{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
			{ type: "text", text: "After image" },
		]);
		const shown = render(message, {}, 80);
		expect(shown.indexOf("Before image")).toBeLessThan(shown.indexOf("[Image: image/png]"));
		expect(shown.indexOf("[Image: image/png]")).toBeLessThan(shown.indexOf("After image"));
		expect(render(message, { showImages: signal(false) }, 80)).not.toContain("[Image: image/png]");
	});
});
