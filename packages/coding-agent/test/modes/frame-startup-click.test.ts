import { expect, it } from "bun:test";
import { jsx, type KeyEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { AppFrame } from "../../src/modes/interactive/frame";
import { initTheme } from "../../src/ui/theme/service";

it("keeps an open editor-area prompt focused after the terminal reconnects", async () => {
	initTheme();
	const frame = new AppFrame({ version: "test", shape: "box", quiet: true });
	const terminal = memoryTerminal({ columns: 80, rows: 24 });
	const keys: string[] = [];
	const dialog = jsx("col", {
		onKey: (key: KeyEvent) => {
			keys.push(key.id);
			return true;
		},
		children: jsx("input", { placeholder: "approval" }),
	}) as UiNode;

	try {
		await frame.start({ resizeScrollback: "rebuild", driver: terminal.options });
		frame.editorArea.set(dialog);
		frame.shell.setHome(dialog);
		frame.shell.focus(dialog);

		await frame.shell.stop();
		await frame.start({ resizeScrollback: "rebuild", driver: terminal.options });
		keys.length = 0;
		terminal.feed("x");
		expect(keys).toEqual(["x"]);
	} finally {
		await frame.shell.stop();
		frame.shell.surface.dispose();
	}
});
