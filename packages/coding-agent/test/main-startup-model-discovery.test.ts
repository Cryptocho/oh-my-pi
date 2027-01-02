import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "fixtures/startup-model-discovery.ts");

test.skipIf(process.platform === "win32" || typeof Bun.Terminal !== "function").each([
	{ name: "authenticated", args: ["--model", "openai/gpt-4.1"], apiKey: "fixture-runtime-key" },
	{ name: "offline without a startup model", args: ["--offline"], apiKey: undefined },
])(
	"interactive startup refreshes its catalog once ($name)",
	async ({ args, apiKey }) => {
		using temp = TempDir.createSync("omp-startup-discovery-");
		const home = temp.path();
		const report = Promise.withResolvers<string>();
		const decoder = new TextDecoder();
		let output = "";
		await using terminal = new Bun.Terminal({
			cols: 100,
			rows: 30,
			data(_terminal, data) {
				output += decoder.decode(data, { stream: true });
				const match = /STARTUP_DISCOVERY_RESULT:([^\r\n]+)[\r\n]/.exec(output);
				if (match) report.resolve(match[1]);
			},
		});
		const proc = Bun.spawn([process.execPath, fixture, ...args], {
			cwd: home,
			env: {
				PATH: process.env.PATH,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: home,
				XDG_CONFIG_HOME: home,
				XDG_CACHE_HOME: home,
				XDG_STATE_HOME: home,
				XDG_RUNTIME_DIR: home,
				TERM: "xterm-256color",
				PI_CODING_AGENT_DIR: path.join(home, "agent"),
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
				PI_TEST_RUNTIME: "1",
				OMP_SKIP_SETUP: "1",
				OPENAI_API_KEY: apiKey,
			},
			terminal,
			signal: AbortSignal.timeout(12_000),
		});
		try {
			const result = await Promise.race([
				report.promise,
				proc.exited.then(code => {
					throw new Error(`CLI exited before catalog refresh settled (${code}): ${output.slice(-1024)}`);
				}),
			]);
			expect(JSON.parse(result)).toEqual({ discoveryPasses: 1, models: ["late", "late"], landed: true });
			terminal.write("\x04");
			expect(await proc.exited).toBe(0);
		} finally {
			if (proc.exitCode === null) proc.kill();
			await proc.exited;
		}
	},
	15_000,
);
