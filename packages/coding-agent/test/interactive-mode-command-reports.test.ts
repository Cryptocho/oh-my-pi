import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgSnapcompactSystemPrompt } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { jsx } from "@oh-my-pi/pi-tui";
import { withTimeout } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode command reports", () => {
	// Reports and sheets run on the shell: keys reach them through the terminal.
	const h = useModeHarness({ terminal: { columns: 100, rows: 40 }, startTerminal: true });
	let streaming = true;

	beforeEach(() => {
		streaming = true;
		Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => streaming });
		h.mode.isInitialized = true;
	});
	afterEach(() => HistoryStorage.close());

	const report = () => h.mode.shell.dock.slot("report");

	it("docks a short report above the editor without touching the streaming transcript; Esc removes it", async () => {
		const { mode, term } = h;
		const streamedReply = mode.present(() => jsx("text", { text: "agent is streaming" }), { live: true });
		mode.shell.focus(mode.composer.field);
		new InputController(mode).setupKeyHandlers();
		const abort = vi.spyOn(h.session, "abort");

		mode.handleToolsCommand();

		expect(mode.shell.transcript.blocks()).toEqual([streamedReply]);
		await term.waitFor(screen => screen.some(row => row.includes("Available Tools")));
		// The editor keeps focus: typing still goes to the prompt.
		expect(mode.shell.focused()).toBe(mode.composer.field);

		// The editor's Esc closes the report before it would interrupt the streaming turn.
		term.press("escape");
		await term.waitFor(() => !report().occupied());
		expect(abort).not.toHaveBeenCalled();
		expect(mode.shell.transcript.blocks()).toEqual([streamedReply]);
	});

	it("closes an open report when the transcript is reset for another session", async () => {
		streaming = false;
		await h.mode.handleContextCommand();
		expect(report().occupied() || h.mode.shell.overlays.open()).toBe(true);

		h.mode.resetTranscript();

		expect(report().occupied() || h.mode.shell.overlays.open()).toBe(false);
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
	});

	it("shows the bottom of the /session report after paging past full-width identity fields", async () => {
		const { mode, session, term } = h;
		const stats = session.getSessionStats();
		const sessionFile = `/sessions/${"project-".repeat(8)}session.jsonl`;
		vi.spyOn(session, "getSessionStats").mockReturnValue({
			...stats,
			sessionFile,
			tokens: { ...stats.tokens, total: 4321 },
		});
		await mode.handleSessionCommand();
		await term.waitFor(rows => rows.some(row => row.includes(sessionFile)));
		for (let i = 0; i < 5; i++) term.press("pageDown");
		await term.waitFor(rows => rows.some(row => row.includes("4,321")));
		term.press("escape");
		await term.waitFor(() => !mode.shell.overlays.open());
	});

	it.each(["history", "transcript reset"])(
		"opens a context report after font resolution only if no reset intervened: %s",
		async change => {
			streaming = false;
			const { mode, session } = h;
			cfgSnapcompactSystemPrompt.override(session.settings, "all");
			const entered = Promise.withResolvers<void>();
			const frames = Promise.withResolvers<number>();
			vi.spyOn(snapcompact, "frames").mockImplementation(() => {
				entered.resolve();
				return frames.promise;
			});

			const pending = mode.handleContextCommand();
			try {
				await withTimeout(entered.promise, 2000, "context report did not begin resolving a font");
				if (change === "history") session.agent.appendMessage({ role: "user", content: "New turn", timestamp: 0 });
				else mode.resetTranscript();
			} finally {
				frames.resolve(1);
				await pending;
			}

			expect(report().occupied() || mode.shell.overlays.open()).toBe(change === "history");
		},
	);
});
