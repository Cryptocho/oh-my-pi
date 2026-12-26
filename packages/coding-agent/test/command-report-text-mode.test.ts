import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { jsx } from "@oh-my-pi/pi-tui";
import { getAgentDir, getMCPConfigPath, getProjectDir, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { useModeHarness } from "./helpers/tcodingagen19";

const ROWS = 32;

/** The viewport row showing `text` (blocks are indented), or -1. */
const rowOf = (screen: string[], text: string) => screen.findIndex(row => row.trim() === text);
const shows = (screen: string[], text: string) => screen.some(row => row.includes(text));

describe("text-mode command reports on a real terminal core", () => {
	const h = useModeHarness({
		model: getBundledModel("openai-codex", "gpt-6.3-astra")!,
		terminal: { columns: 120, rows: ROWS },
	});

	async function mountTranscript(rows: number): Promise<string> {
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		await h.term.settle();
		for (let i = 0; i < rows; i++) h.mode.present(() => jsx("text", { text: `TRANSCRIPT ${i}` }));
		const last = `TRANSCRIPT ${rows - 1}`;
		await h.term.waitFor(screen => rowOf(screen, last) !== -1);
		await h.term.settle();
		return last;
	}

	async function runCommand(command: string, shown: string): Promise<void> {
		h.term.type(command);
		await h.term.waitFor(screen => shows(screen, command));
		h.term.press("enter");
		await h.term.waitFor(screen => shows(screen, shown));
	}

	it("shows a report that fits above the editor like /btw and Esc takes it away", async () => {
		const last = await mountTranscript(40);
		// Typing the command opens the autocomplete menu, which pushes transcript rows into history
		// for good; open and close it once so the baseline already has that shift.
		h.term.type("/tools");
		await h.term.waitFor(screen => shows(screen, "Open debug tools selector"));
		for (let i = 0; i < "/tools".length; i++) h.term.press("backspace");
		await h.term.waitFor(screen => !shows(screen, "Open debug tools selector"));
		await h.term.settle();
		const lastRow = rowOf(h.term.screen(), last);
		await runCommand("/tools", "Available Tools");
		expect(shows(h.term.screen(), "to close")).toBe(true);
		// Inline: on the main screen, covering the live transcript rows; none of it reaches history.
		expect(h.term.engine.isMainScreen).toBe(true);
		expect(shows(h.term.scrollback(), "Available Tools")).toBe(false);

		h.term.press("escape");
		await h.term.waitFor(screen => !shows(screen, "Available Tools"));
		expect(rowOf(h.term.screen(), last)).toBe(lastRow);
	});

	it.each([5, 40])(
		"opens a long report as a scrollable full-screen page and Esc restores the screen (%i rows)",
		async rows => {
			const last = await mountTranscript(rows);
			const lastRow = rowOf(h.term.screen(), last);
			h.mode.showCommandReport({
				title: "Full Report",
				body: () =>
					jsx("text", { text: Array.from({ length: 80 }, (_, index) => `REPORT ${index + 1}`).join("\n") }),
			});
			await h.term.waitFor(screen => shows(screen, "Full Report"));

			expect(shows(h.term.screen(), "to close")).toBe(true);
			expect(h.term.engine.isMainScreen).toBe(false);
			expect(shows(h.term.scrollback(), "Full Report")).toBe(false);

			h.term.press("escape");
			await h.term.waitFor(screen => !shows(screen, "Full Report"));
			expect(rowOf(h.term.screen(), last)).toBe(lastRow);
		},
	);

	it.each([
		[3, "leaves it in place"],
		[40, "clips its top rows"],
	])("draws a docked report under the transcript rows that still fit (%i transcript rows: %s)", async rows => {
		const last = await mountTranscript(rows);
		const before = h.term.screen();
		const scrolled = h.term.scrollback().length;
		await runCommand("/ssh help", "SSH Host Management");
		const screen = h.term.screen();
		const reportTop = screen.findIndex(row => row.includes("SSH Host Management"));
		// The transcript's tail stays on screen, the report right under it.
		expect(rowOf(screen, last)).toBe(reportTop - 1);
		if (rows === 3) expect(rowOf(screen, last)).toBe(rowOf(before, last));
		else expect(rowOf(screen, "TRANSCRIPT 38")).toBe(reportTop - 3);
		// The rows it covers are not moved into history: closing it brings the screen back as it was.
		expect(h.term.scrollback()).toHaveLength(scrolled);

		h.term.press("escape");
		await h.term.waitFor(screen => !shows(screen, "SSH Host Management"));
		expect(h.term.screen()).toEqual(before);
	});

	it.each([
		["/mcp help", "MCP Server Management"],
		["/mcp list", "MCP Servers"],
		["/ssh help", "SSH Host Management"],
		["/ssh list", "SSH Hosts"],
	])("`%s` reports outside the transcript and Esc takes it away", async (command, title) => {
		const last = await mountTranscript(40);
		const lastRow = rowOf(h.term.screen(), last);
		const blocks = h.mode.shell.transcript.blocks().length;
		await runCommand(command, title);
		expect(h.mode.shell.transcript.blocks()).toHaveLength(blocks);

		h.term.press("escape");
		await h.term.waitFor(screen => !shows(screen, title));
		expect(rowOf(h.term.screen(), last)).toBe(lastRow);
		const buffer = [...h.term.scrollback(), ...h.term.screen()];
		expect(shows(buffer, title)).toBe(false);
	});

	it("lists forced-enabled MCP servers as active while keeping explicit denies inactive", async () => {
		const projectDir = h.dir;
		const originalProjectDir = getProjectDir();
		const originalAgentDir = getAgentDir();
		const agentDir = path.join(projectDir, "agent");
		setProjectDir(projectDir);
		setAgentDir(agentDir);
		try {
			await fs.mkdir(agentDir, { recursive: true });
			await Bun.write(
				getMCPConfigPath("project", projectDir),
				JSON.stringify({
					mcpServers: {
						github: { type: "http", url: "https://example.test/mcp", enabled: false },
						blocked: { type: "http", url: "https://example.test/blocked", enabled: true },
					},
				}),
			);
			await Bun.write(
				getMCPConfigPath("user", projectDir),
				JSON.stringify({ enabledServers: ["github", "blocked"], disabledServers: ["blocked"] }),
			);
			await mountTranscript(40);
			await runCommand("/mcp list", "MCP Servers");
			const rows = h.term.screen().filter(line => line.includes("github") || line.includes("blocked"));
			const github = rows.find(line => line.includes("github"));
			const blocked = rows.find(line => line.includes("blocked"));
			expect(github).toBeDefined();
			expect(github).not.toContain("inactive");
			expect(blocked).toContain("inactive");
		} finally {
			setProjectDir(originalProjectDir);
			setAgentDir(originalAgentDir);
		}
	});
});
