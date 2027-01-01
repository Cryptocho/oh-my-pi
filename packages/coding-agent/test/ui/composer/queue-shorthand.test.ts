/**
 * The yield-queue shorthand in the composer: the terminal's `Queueing` header
 * line and the list markers' accent.
 */
import { describe, expect, test } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Composer } from "../../../src/ui/composer";
import { attachQueueShorthand } from "../../../src/ui/composer/queue-shorthand";
import { inTerminal, useTruecolorTheme } from "../../helpers/tcodingagen30-composer";

useTruecolorTheme();

function shorthand(text?: string): Composer {
	const composer = new Composer({ text });
	attachQueueShorthand(composer, () => "➤");
	return composer;
}

describe("queue shorthand in the terminal", () => {
	test.each(["->", "=>"])(
		"a completed %s opens the body beneath a Queueing header a backspace cannot remove",
		prefix =>
			inTerminal(mount => {
				const composer = shorthand();
				const term = mount(composer);
				term.type(prefix);
				expect(composer.text()).toBe(`${prefix}\n`);
				expect(composer.cursor()).toBe(3);
				term.press("backspace");
				expect(composer.text()).toBe(`${prefix}\n`);
				term.type("ship it");
				expect(term.screen().join("\n")).toContain("Queueing ➤");
				expect(term.screen().join("\n")).not.toContain(prefix);
			}),
	);

	test("the prefix shows as typed while the caret is on it", () =>
		inTerminal(mount => {
			const composer = shorthand("=>\nship it");
			const term = mount(composer);
			composer.setCursor(1);
			term.render();
			expect(term.screen().join("\n")).toContain("=>");
			expect(term.screen().join("\n")).not.toContain("Queueing");
		}));

	test("accents top-level sequential markers, not nested lines", () =>
		inTerminal(mount => {
			const composer = shorthand("=>\n1. first\n   1. nested\n2. second");
			const screen = mount(composer).screen().join("\n");
			expect(screen).toContain(currentTheme().fg("accent", "1."));
			expect(screen).toContain(currentTheme().fg("accent", "2."));
			expect(screen).not.toContain(currentTheme().fg("accent", "nested"));
		}));
});
