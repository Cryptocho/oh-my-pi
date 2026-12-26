import { describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as path from "node:path";

import { runBun } from "./helpers/Ucodingagen30";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

async function launch(args: string[]): Promise<{ exitCode: number; stderr: string }> {
	using dir = TempDir.createSync("omp-preset-flag-");
	return runBun([cliEntry, "--no-session", ...args], dir.path());
}

describe("--preset launch option", () => {
	it("takes one value without treating the following prompt as a flag value", () => {
		const args = parseArgs(["--preset", "deep", "hello"]);
		expect(args).toMatchObject({ preset: "deep", messages: ["hello"], unrecognizedFlags: [] });
	});

	it("rejects a flag-looking preset value", () => {
		const args = parseArgs(["--preset", "--profile", "work"]);
		expect(args.invalidFlagValues).toContain("--preset requires a preset name.");
	});

	it("rejects a bare --preset launch with a usage exit", async () => {
		const result = await launch(["-p", "hello", "--preset"]);
		expect(result.exitCode, result.stderr).toBe(2);
		expect(result.stderr).toContain("--preset requires a preset name.");
	}, 30_000);
});
