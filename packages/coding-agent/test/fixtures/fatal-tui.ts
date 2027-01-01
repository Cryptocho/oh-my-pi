import { createSurface, startHost } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { fatal, installProcessHandlers } from "@oh-my-pi/pi-utils/postmortem";

const unhandled = process.argv.includes("--unhandled");
const fullscreen = process.argv.includes("--fullscreen");
if (unhandled) installProcessHandlers();

const theme = loadThemeSync("dark");
const surface = createSurface(() => ({
	main: jsx("text", { text: "safe transcript" }),
	dock: jsx("text", { text: "╰─ " }),
}));

const host = await startHost({
	screen: () => (fullscreen ? "fullscreen" : "inline"),
	surface,
	theme: () => theme,
	// The PTY sends Enter only after a painted composer row.
	onKey: key => {
		if (key.id !== "enter") return false;
		const error = new Error("fatal PTY fixture");
		if (unhandled) void Promise.reject(error);
		else void fatal(error);
		return true;
	},
});

if (fullscreen) host.setMouse("drag");
