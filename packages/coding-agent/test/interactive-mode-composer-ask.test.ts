/**
 * Contract: while an ask waits above the composer and sending the draft would skip it, the
 * composer says so natively: Send reads Skip & send (`omp.composer.skip`). Tern styles it as a
 * warning; without it the user skips the questions with a plain-looking Send.
 */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { useModeHarness } from "./helpers/tcodingagen19";

const FORM = `<form><label><input type="radio" name="db" value="sqlite" checked> SQLite</label></form>`;

describe("composer under a waiting ask", () => {
	const h = useModeHarness({
		startTerminal: true,
		session: () => ({ settings: Settings.isolated({ "startup.quiet": true }) }),
	});

	beforeEach(async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
	});

	// The `ask` tool shows the HTML form; extensions' `ui.askDialog` shows the rich ask dialog.
	it.each([
		["ask tool form", (signal: AbortSignal) => h.mode.getToolUIContext()?.formDialog?.(FORM, { signal })],
		[
			"ask dialog",
			(signal: AbortSignal) =>
				h.mode
					.getToolUIContext()
					?.askDialog?.([{ id: "go", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }], {
						signal,
					}),
		],
	] as const)("lets Alt+L reset the display while the %s holds the keys (#20771)", async (surface, open) => {
		const reset = vi.spyOn(h.mode, "resetDisplayAfterAppearanceRefresh").mockImplementation(() => {});
		const abort = new AbortController();
		const ask = open(abort.signal);
		if (!ask) throw new Error(`the interactive mode offers no ${surface}`);
		await h.term.settle();
		expect(h.mode.shell.focused()?.props().role).toBe("omp.ask.card");

		h.term.press("alt+l");
		await h.term.settle();
		expect(reset).toHaveBeenCalledTimes(1);
		abort.abort();
		await ask;
	});

	// An extension command or `agent_end` handler opens it with no turn to interrupt and no signal.
	it("cancels an ask opened with no turn running on the composer's Esc (#21272)", async () => {
		const form = h.mode.getToolUIContext()?.formDialog?.(FORM);
		if (!form) throw new Error("the interactive mode offers no form dialog");
		let settled = false;
		const result = form.then(value => {
			settled = true;
			return value;
		});
		await h.term.settle();
		expect(h.mode.shell.focused()?.props().role).toBe("omp.ask.card");

		// The first Esc hands the keys to the composer; the form waits on.
		h.term.press("escape");
		await h.term.settle();
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		expect(settled).toBe(false);

		// The composer's Esc, with no turn to interrupt, cancels the ask.
		h.term.press("escape");
		await h.term.settle();
		expect(settled).toBe(true);
		expect(await result).toBeUndefined();
	});
});

describe("settings over a waiting prompt in inline mode", () => {
	const h = useModeHarness({
		session: () => ({ settings: Settings.isolated({ "startup.quiet": true, "tui.screen": "inline" }) }),
	});

	beforeEach(async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		h.term.paste("/settings");
		h.term.press("enter");
		await h.term.waitFor(screen => !h.term.engine.isMainScreen && screen.some(row => row.includes("Settings")));
	});

	it("closes settings on the first Esc and returns to the answerable form", async () => {
		const abort = new AbortController();
		const form = h.mode.getToolUIContext()?.formDialog?.(FORM, { signal: abort.signal });
		if (!form) throw new Error("the interactive mode offers no form dialog");
		try {
			await h.mode.shell.nextFrame();
			h.term.press("escape");
			await h.term.settle();
			expect({
				mainScreen: h.term.engine.isMainScreen,
				settingsVisible: h.term.screen().some(row => row.includes("Settings")),
				formVisible: h.term.screen().some(row => row.includes("SQLite")),
				focus: h.mode.shell.focused()?.props().role,
			}).toEqual({ mainScreen: true, settingsVisible: false, formVisible: true, focus: "omp.ask.card" });

			h.term.press("tab");
			h.term.press("enter");
			await h.term.waitFor(screen => !screen.some(row => row.includes("SQLite")));
			expect(await form).toEqual({ data: { db: "sqlite" } });
		} finally {
			abort.abort();
			await form;
		}
	});

	it("returns the keys to a selector that replaced the composer behind settings", async () => {
		const abort = new AbortController();
		const choice = h.mode.getToolUIContext()?.select("Choose a database", ["SQLite", "Postgres"], {
			signal: abort.signal,
		});
		if (!choice) throw new Error("the interactive mode offers no selector");
		try {
			await h.mode.shell.nextFrame();
			h.term.press("escape");
			await h.term.waitFor(screen => h.term.engine.isMainScreen && screen.some(row => row.includes("Postgres")));
			h.term.press("down");
			h.term.press("enter");
			await h.term.waitFor(screen => !screen.some(row => row.includes("Postgres")));
			expect(await choice).toBe("Postgres");
		} finally {
			abort.abort();
			await choice;
		}
	});
});
