import { expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { useModeHarness } from "../helpers/tcodingagen19";

const h = useModeHarness({ model: createMockModel(), terminal: { columns: 120, rows: 32 } });

it("/hub opens Activity in the ANSI Agent Hub and Escape returns to the composer", async () => {
	await h.mode.init({ suppressWelcomeIntro: true });
	void h.mode.getUserInput();
	h.term.type("/hub");
	await h.term.waitFor(rows => rows.some(row => row.includes("/hub")));
	h.term.press("enter");
	await h.term.waitFor(rows => rows.some(row => row.includes("No agent activity recorded yet")));
	expect(h.term.screen().some(row => row.includes("Agent Hub"))).toBe(true);

	h.term.press("escape");
	await h.term.waitFor(rows => !rows.some(row => row.includes("Agent Hub")));
	h.term.type("ready");
	await h.term.waitFor(rows => rows.some(row => row.includes("ready")));
});
