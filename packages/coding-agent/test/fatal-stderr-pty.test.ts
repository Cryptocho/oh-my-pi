import { describe, expect, it } from "bun:test";
import { Terminal as VirtualTerminal } from "@oh-my-pi/pi-utils/vterm";
import { TempDir } from "@oh-my-pi/pi-utils";

const COLUMNS = 120;
const ROWS = 30;

function terminalLines(terminal: VirtualTerminal): (string | undefined)[] {
	const buffer = terminal.buffer.active;
	return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true).trimEnd());
}

describe.skipIf(process.platform === "win32")("fatal stderr terminal handoff", () => {
	it.each([
		["inline", "Unhandled Rejection", "--unhandled"],
		["fullscreen", "Fatal Error", "--fullscreen"],
	] as const)(
		"restores %s mode before showing the fatal report in a real PTY",
		async (mode, label, flag) => {
			using home = TempDir.createSync("omp-fatal-pty-");
			const screen = new VirtualTerminal({ cols: COLUMNS, rows: ROWS, scrollback: 100 });
			const closed = Promise.withResolvers<void>();
			const composerSeen = Promise.withResolvers<void>();
			let screenWritten = Promise.resolve();
			let wire = "";
			const decoder = new TextDecoder();
			await using terminal = new Bun.Terminal({
				cols: COLUMNS,
				rows: ROWS,
				data(_terminal, data) {
					wire += decoder.decode(data, { stream: true });
					const written = Promise.withResolvers<void>();
					screenWritten = written.promise;
					screen.write(data, () => {
						if (terminalLines(screen).includes("╰─")) composerSeen.resolve();
						written.resolve();
					});
				},
				exit: () => closed.resolve(),
			});
			try {
				const proc = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/fatal-tui.ts`, flag], {
					cwd: process.cwd(),
					env: { PATH: process.env.PATH, HOME: home.path(), TERM: "xterm-256color" },
					terminal,
				});

				try {
					// Wait for a painted composer row, not bytes inside an escape payload.
					await Promise.race([
						composerSeen.promise,
						proc.exited.then(code => {
							throw new Error(`Fatal PTY fixture exited before painting the composer (exit ${code})`);
						}),
					]);
					terminal.write("\r");

					const exitCode = await proc.exited;
					terminal.close();
					await closed.promise;
					await screenWritten;
					expect(exitCode).toBe(1);

					const lines = terminalLines(screen);
					const composerRow = lines.indexOf("╰─");
					const errorText = `[${label}] Error: fatal PTY fixture`;
					const errorRow = lines.findIndex(line => line?.includes(errorText));
					const report = wire.indexOf(errorText);
					const restorePaste = wire.indexOf("\x1b[?2004l");
					expect(restorePaste).toBeGreaterThanOrEqual(0);
					expect(restorePaste).toBeLessThan(report);

					if (mode === "fullscreen") {
						expect(composerRow).toBe(-1);
						expect(lines).not.toContain("safe transcript");
						for (const restore of ["\x1b[?1049l", "\x1b[?1002l", "\x1b[?1004l"]) {
							const at = wire.indexOf(restore);
							expect(at).toBeGreaterThanOrEqual(0);
							expect(at).toBeLessThan(report);
						}
					} else {
						expect(composerRow).toBeGreaterThanOrEqual(0);
						expect(wire.slice(report)).not.toContain("fatal-tui.ts:");
						const log = /Details: ([^\r\n]+)/.exec(wire.slice(report))?.[1];
						expect(log).toStartWith(`${home.path()}/`);
						const persisted = await Bun.file(log!).text();
						expect(persisted).toContain('"message":"Unhandled rejection"');
						expect(persisted).toContain('"stack":"Error: fatal PTY fixture\\n');
						expect(persisted).toContain("fatal-tui.ts:");
					}
					expect(errorRow).toBeGreaterThan(composerRow);
				} finally {
					if (proc.exitCode === null) proc.kill();
					await proc.exited;
				}
			} finally {
				terminal.close();
				await closed.promise;
				await screenWritten;
				screen.dispose();
			}
		},
		30_000,
	);
});
