/** The command line a shell process is started with. */
import { describe, expect, it } from "bun:test";
import { SHELL_PROCESS_SELECTOR } from "@oh-my-pi/pi-utils";
import {
	SHELL_PROCESS_TERM_FORWARD_FLAG,
	parseShellProcessArgs,
	shellProcessArgs,
	shellProcessForwardsTerm,
} from "../src/exec/shell-process-protocol";

describe("shell process arguments", () => {
	it("round-trip a spec whose command looks like the worker's own flags", () => {
		const spec = {
			command: "--source x; echo '--' --cwd y",
			source: "/tmp/seed with space.sh",
			cwd: "local://work dir",
		};

		expect(parseShellProcessArgs(shellProcessArgs(spec))).toEqual(spec);
		expect(parseShellProcessArgs(shellProcessArgs({ command: "" }))).toEqual({ command: "" });
		expect(shellProcessArgs(spec).at(-1)).toBe(spec.command);
	});

	it("distinguishes old persisted workers from workers that forward TERM", () => {
		const old = [SHELL_PROCESS_SELECTOR, "--", "--term-forward"];
		const current = [SHELL_PROCESS_SELECTOR, SHELL_PROCESS_TERM_FORWARD_FLAG, "--", "echo ready"];

		expect(shellProcessForwardsTerm(old)).toBe(false);
		expect(shellProcessForwardsTerm(current)).toBe(true);
		expect(parseShellProcessArgs(old.slice(1))).toEqual({ command: "--term-forward" });
		expect(parseShellProcessArgs(current.slice(1))).toEqual({ command: "echo ready", termForward: true });
	});

	it("reject a command line that is not a spec", () => {
		expect(parseShellProcessArgs([])).toBeUndefined();
		expect(parseShellProcessArgs(["echo", "hi"])).toBeUndefined();
		expect(parseShellProcessArgs(["--", "echo", "hi"])).toBeUndefined();
		expect(parseShellProcessArgs(["--source", "--", "echo hi"])).toBeUndefined();
		expect(parseShellProcessArgs(["--paths", "{}", "--", "echo hi"])).toBeUndefined();
	});
});
