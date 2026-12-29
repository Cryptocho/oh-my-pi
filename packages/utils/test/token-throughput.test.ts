import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { TempDir } from "../src/temp";

const throughputModule = pathToFileURL(path.resolve(import.meta.dir, "../src/token-throughput.ts")).href;
const repoRoot = path.resolve(import.meta.dir, "../../..");

async function runIsolated(agentDir: string, source: string): Promise<string> {
	const child = Bun.spawn(
		[process.execPath, "-e", `process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(agentDir)};\n${source}`],
		{
			cwd: repoRoot,
			env: Bun.env,
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (exitCode !== 0) throw new Error(`throughput subprocess failed (${exitCode}): ${stderr}`);
	return stdout.trim();
}

describe("token throughput shared samples", () => {
	test("aggregates concurrent OMP process samples without overwriting either producer", async () => {
		await using directory = await TempDir.create("omp-token-throughput-");
		const bucketAt = Math.floor(Date.now() / 1000) * 1000;
		await runIsolated(
			directory.path(),
			`const { readTokenThroughput } = await import(${JSON.stringify(throughputModule)});
await readTokenThroughput();`,
		);
		const write = (requestId: string, inputTokens: number, outputTokens: number) =>
			runIsolated(
				directory.path(),
				`const { writeTokenThroughputActivity } = await import(${JSON.stringify(throughputModule)});
await writeTokenThroughputActivity({
	requestId: ${JSON.stringify(requestId)},
	updatedAt: Date.now(),
	active: false,
	buckets: [{ at: ${bucketAt}, inputTokens: ${inputTokens}, outputTokens: ${outputTokens} }],
});`,
			);
		await Promise.all([write("producer-a", 120, 25), write("producer-b", 80, 35)]);

		const result = JSON.parse(
			await runIsolated(
				directory.path(),
				`const { readTokenThroughput } = await import(${JSON.stringify(throughputModule)});
console.log(JSON.stringify(await readTokenThroughput()));`,
			),
		) as {
			inputTokensPerSecond: number;
			outputTokensPerSecond: number;
			windowSeconds: number;
		};
		expect(result.windowSeconds).toBe(10);
		expect(result.inputTokensPerSecond).toBe(20);
		expect(result.outputTokensPerSecond).toBe(6);
	});

	test("ignores an abandoned active stream after its heartbeat becomes stale", async () => {
		await using directory = await TempDir.create("omp-token-throughput-stale-");
		await runIsolated(
			directory.path(),
			`const { readTokenThroughput } = await import(${JSON.stringify(throughputModule)});
await readTokenThroughput();`,
		);
		await runIsolated(
			directory.path(),
			`const { writeTokenThroughputActivity } = await import(${JSON.stringify(throughputModule)});
const now = Date.now();
await writeTokenThroughputActivity({
	requestId: "abandoned",
	updatedAt: now,
	active: true,
	buckets: [{ at: Math.floor(now / 1000) * 1000, inputTokens: 100, outputTokens: 50 }],
});`,
		);
		await Bun.sleep(1_800);
		await runIsolated(
			directory.path(),
			`const { readTokenThroughput } = await import(${JSON.stringify(throughputModule)});
await readTokenThroughput();`,
		);
		await Bun.sleep(1_600);
		const result = JSON.parse(
			await runIsolated(
				directory.path(),
				`const { readTokenThroughput } = await import(${JSON.stringify(throughputModule)});
console.log(JSON.stringify(await readTokenThroughput()));`,
			),
		) as { inputTokensPerSecond: number; outputTokensPerSecond: number };
		expect(result.inputTokensPerSecond).toBe(0);
		expect(result.outputTokensPerSecond).toBe(0);
	});

	test("does not replay a prior observation after its lease expires", async () => {
		await using directory = await TempDir.create("omp-token-throughput-reopen-");
		await runIsolated(
			directory.path(),
			`const { readTokenThroughput } = await import(${JSON.stringify(throughputModule)});
await readTokenThroughput();`,
		);
		await runIsolated(
			directory.path(),
			`const { writeTokenThroughputActivity } = await import(${JSON.stringify(throughputModule)});
const now = Date.now();
await writeTokenThroughputActivity({
	requestId: "previous-observation",
	updatedAt: now,
	active: false,
	buckets: [{ at: Math.floor(now / 1000) * 1000, inputTokens: 100, outputTokens: 50 }],
});`,
		);
		const now = Date.now();
		await Bun.write(
			path.join(directory.path(), "token-throughput-observer.json"),
			JSON.stringify({ startedAt: now - 10_000, lastSeenAt: now - 4_000 }),
		);
		const result = JSON.parse(
			await runIsolated(
				directory.path(),
				`const { readTokenThroughput } = await import(${JSON.stringify(throughputModule)});
console.log(JSON.stringify(await readTokenThroughput()));`,
			),
		) as { inputTokensPerSecond: number; outputTokensPerSecond: number };
		expect(result.inputTokensPerSecond).toBe(0);
		expect(result.outputTokensPerSecond).toBe(0);
	});
});
