import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

// Launch-mode selection without a terminal on stdin (scripts, CI, `</dev/null`).
// Before: a bare or prompt-carrying launch chose interactive mode, booted the TUI
// against a closed stdin, and exited 129 with no output.

const repoRoot = path.resolve(import.meta.dir, "../../..");
const cliEntry = path.join(repoRoot, "packages/coding-agent/src/cli.ts");
const TTY_ERROR = "interactive mode requires a terminal";
const NOT_A_TTY = `Error: ${TTY_ERROR}, but stdin is not a TTY.`;
const BAD_MODE = 'Error: Invalid --mode value: "bogus"';
const BAD_THINKING = 'Error: Invalid --thinking value: "bogus"';
const NO_UI = "--no-ui requires --mode rpc";
const NO_API_KEY = "No API key found for anthropic.";
const MODEL_ARGS = ["--provider", "anthropic", "--model", "claude-sonnet-4-5"];

interface LaunchRun {
	exitCode: number;
	stdout: string;
	stderr: string;
}

async function launchWithoutTerminal(tempDir: TempDir, args: string[]): Promise<LaunchRun> {
	const home = tempDir.join("home");
	fs.mkdirSync(home, { recursive: true });
	// An isolated home, minimal environment, and explicit authenticated model
	// keep prompts off ambient cloud credentials and keyless on-device models.
	const env: Record<string, string | undefined> = {
		PATH: process.env.PATH,
		TMPDIR: process.env.TMPDIR,
		TMP: process.env.TMP,
		TEMP: process.env.TEMP,
		SystemRoot: process.env.SystemRoot,
		WINDIR: process.env.WINDIR,
		HOME: home,
		USERPROFILE: home,
		NO_COLOR: "1",
		// CI can run on EC2 even when no credential variables are inherited.
		AWS_EC2_METADATA_DISABLED: "true",
		// Test runtime: keeps the child off the OS keychain.
		PI_TEST_RUNTIME: "1",
	};
	const proc = Bun.spawn([process.execPath, cliEntry, "--no-session", ...MODEL_ARGS, ...args], {
		cwd: tempDir.path(),
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

interface LaunchCase {
	name: string;
	args: string[];
	code: number;
	includes?: string[];
	excludes?: string[];
	stdout?: "empty" | "ready" | "no export";
}

const cases: LaunchCase[] = [
	{ name: "bare launch", args: [], code: 2, includes: [NOT_A_TTY], stdout: "empty" },
	{ name: "prompt runs headless", args: ["say ok"], code: 1, includes: [NO_API_KEY], excludes: [TTY_ERROR] },
	{ name: "invalid mode", args: ["--mode", "bogus"], code: 2, includes: [BAD_MODE], excludes: [TTY_ERROR] },
	{
		name: "RPC UI accepts --no-ui",
		args: ["--mode", "rpc-ui", "--no-ui"],
		code: 0,
		excludes: [NO_UI],
		stdout: "ready",
	},
	{
		name: "invalid mode precedes --no-ui guard",
		args: ["--mode", "bogus", "--no-ui"],
		code: 2,
		includes: [BAD_MODE],
		excludes: [NO_UI],
	},
	{ name: "JSON mode rejects --no-ui", args: ["--mode", "json", "--no-ui"], code: 1, includes: [NO_UI] },
	{
		name: "ACP rejects invalid thinking",
		args: ["--mode", "acp", "--thinking", "bogus"],
		code: 2,
		includes: [BAD_THINKING],
		stdout: "empty",
	},
	{
		name: "export validates thinking first",
		args: ["--export", "missing.jsonl", "--thinking", "bogus"],
		code: 2,
		includes: [BAD_THINKING],
		stdout: "no export",
	},
];

// Each case cold-starts the CLI graph in a child process.
for (const fixture of cases) {
	it(
		fixture.name,
		async () => {
			using tmp = TempDir.createSync("omp-non-tty-");
			const { exitCode, stdout, stderr } = await launchWithoutTerminal(tmp, fixture.args);
			expect(exitCode, stderr).toBe(fixture.code);
			for (const text of fixture.includes ?? []) expect(stderr).toContain(text);
			for (const text of fixture.excludes ?? []) expect(stderr).not.toContain(text);
			if (fixture.stdout === "empty") expect(stdout).toBe("");
			if (fixture.stdout === "no export") expect(stdout).not.toContain("Exported to:");
			if (fixture.stdout === "ready") {
				const records = stdout
					.trim()
					.split("\n")
					.map(line => JSON.parse(line));
				expect(records).toContainEqual(expect.objectContaining({ type: "ready" }));
			}
		},
		30_000,
	);
}
