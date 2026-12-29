import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

const repoRoot = path.resolve(import.meta.dir, "../../..");
const agentLoopModule = pathToFileURL(path.resolve(import.meta.dir, "../src/agent-loop.ts")).href;
const throughputModule = pathToFileURL(path.resolve(import.meta.dir, "../../utils/src/token-throughput.ts")).href;
const mockModule = pathToFileURL(path.resolve(import.meta.dir, "../../ai/src/providers/mock.ts")).href;
const eventStreamModule = pathToFileURL(path.resolve(import.meta.dir, "../../ai/src/utils/event-stream.ts")).href;

// The child must set PI_CODING_AGENT_DIR before the workspace modules initialize their path resolver.
function agentRunSource(agentDir: string, delayBetweenDeltasMs: number): string {
	const markerPath = path.join(agentDir, "stream-ready");
	return `process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(agentDir)};
const { agentLoop } = await import(${JSON.stringify(agentLoopModule)});
const { createMockModel } = await import(${JSON.stringify(mockModule)});
const { AssistantMessageEventStream } = await import(${JSON.stringify(eventStreamModule)});
const mock = createMockModel({
	responses: [{
		content: ["unobserved ".repeat(80), "observed"],
		usage: { input: 100, cacheRead: 20, cacheWrite: 5, output: 35 },
	}],
});
const streamFn = async (model, context, options) => {
	await Bun.write(${JSON.stringify(markerPath)}, "ready");
	const source = mock.stream(model, context, options);
	const delayed = new AssistantMessageEventStream();
	void (async () => {
		try {
			// The provider can queue deltas before streamFn resolves; keep this run on the real clock to exercise the post-dispatch hook.
			await Bun.sleep(100);
			for await (const event of source) {
				delayed.push(event);
				if (event.type === "text_delta") await Bun.sleep(${delayBetweenDeltasMs});
			}
		} catch (error) {
			delayed.fail(error);
		}
	})();
	return delayed;
};
const context = { systemPrompt: [""], messages: [], tools: [] };
const config = {
	model: mock.model,
	convertToLlm: messages => messages.filter(message =>
		message.role === "user" || message.role === "assistant" || message.role === "toolResult"
	),
};
const prompt = { role: "user", content: "prompt", timestamp: Date.now() };
const stream = agentLoop([prompt], context, config, undefined, streamFn);
for await (const _event of stream) {}
await stream.result();
console.log("finished");`;
}

function spawnAgentRun(agentDir: string, delayBetweenDeltasMs: number): Bun.Subprocess {
	return Bun.spawn([process.execPath, "-e", agentRunSource(agentDir, delayBetweenDeltasMs)], {
		cwd: repoRoot,
		env: Bun.env,
		stdout: "pipe",
		stderr: "pipe",
	});
}

async function waitForFile(filePath: string): Promise<void> {
	for (let attempt = 0; attempt < 50; attempt++) {
		try {
			await fs.access(filePath);
			return;
		} catch {
			await Bun.sleep(100);
		}
	}
	throw new Error(`Timed out waiting for ${filePath}`);
}

async function readThroughput(agentDir: string): Promise<{
	inputTokensPerSecond: number;
	outputTokensPerSecond: number;
	windowSeconds: number;
}> {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(agentDir)};
const { readTokenThroughput } = await import(${JSON.stringify(throughputModule)});
console.log(JSON.stringify(await readTokenThroughput()));`,
		],
		{ cwd: repoRoot, env: Bun.env, stdout: "pipe", stderr: "pipe" },
	);
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (exitCode !== 0) throw new Error(`throughput reader failed (${exitCode}): ${stderr}`);
	return JSON.parse(stdout.trim());
}

// These subprocess integrations intentionally use wall-clock time to exercise real cross-process lease TTLs and stream heartbeats.
async function finishChild(child: Bun.Subprocess): Promise<void> {
	const [exitCode, _stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout as ReadableStream<Uint8Array<ArrayBuffer>>).text(),
		new Response(child.stderr as ReadableStream<Uint8Array<ArrayBuffer>>).text(),
	]);
	expect(exitCode, stderr).toBe(0);
}

describe("live token throughput", () => {
	test("does no sample writes while no dashboard observes the active stream", async () => {
		await using agentDir = await TempDir.create("omp-agent-throughput-idle-");
		const child = spawnAgentRun(agentDir.path(), 1_500);
		await waitForFile(path.join(agentDir.path(), "stream-ready"));
		await Bun.sleep(1_200);
		await expect(fs.access(path.join(agentDir.path(), "token-throughput.json"))).rejects.toThrow();
		await finishChild(child);
		await expect(fs.access(path.join(agentDir.path(), "token-throughput.json"))).rejects.toThrow();
	});

	test("starts counting output when observation begins mid-stream without replaying earlier tokens", async () => {
		await using agentDir = await TempDir.create("omp-agent-throughput-midstream-");
		const child = spawnAgentRun(agentDir.path(), 1_600);
		await waitForFile(path.join(agentDir.path(), "stream-ready"));
		await Bun.sleep(300);
		const first = await readThroughput(agentDir.path());
		await Bun.sleep(2_000);
		const live = await readThroughput(agentDir.path());
		expect(first.inputTokensPerSecond).toBe(0);
		expect(live.inputTokensPerSecond).toBe(0);
		expect(live.outputTokensPerSecond).toBeGreaterThan(0);
		expect(live.outputTokensPerSecond).toBeLessThan(1);
		await finishChild(child);
	});

	test("settles the observed stream estimate once with normalized provider usage", async () => {
		await using agentDir = await TempDir.create("omp-agent-throughput-settle-");
		await readThroughput(agentDir.path());
		const child = spawnAgentRun(agentDir.path(), 1_000);
		await waitForFile(path.join(agentDir.path(), "stream-ready"));
		await Bun.sleep(1_500);
		const live = await readThroughput(agentDir.path());
		await finishChild(child);
		await Bun.sleep(100);
		let settled = await readThroughput(agentDir.path());
		for (let attempt = 0; attempt < 4 && settled.outputTokensPerSecond !== 3.5; attempt++) {
			await Bun.sleep(100);
			settled = await readThroughput(agentDir.path());
		}
		expect(live.outputTokensPerSecond, JSON.stringify(settled)).toBeGreaterThan(0);
		expect(settled.windowSeconds).toBe(10);
		expect(settled.inputTokensPerSecond).toBe(12.5);
		expect(settled.outputTokensPerSecond).toBe(3.5);
	});
});
