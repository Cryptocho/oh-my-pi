import { afterEach, expect, test, vi } from "bun:test";
import * as standalone from "@oh-my-pi/pi-coding-agent/judgment/standalone";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgNoJudge, cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runSpotCommand } from "@oh-my-pi/pi-coding-agent/cli/spot-cli";
import type { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { SpotlightJudgeRanker } from "@oh-my-pi/pi-coding-agent/spotlight/judge";
import { shapeProbeFor } from "@oh-my-pi/pi-coding-agent/spotlight/shape/shape";
import { TempDir } from "@oh-my-pi/pi-utils";

const output = (writes: readonly unknown[]): string => writes.map(chunk => String(chunk)).join("");

afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = undefined;
});

test("omp spot uses the configured-judge ranker and reports aligned heat without network access", async () => {
	using dir = TempDir.createSync("omp-spot-");
	const lines = Array.from({ length: 250 }, (_, index) => (index % 7 === 0 ? " \t" : `row ${index}`));
	lines[1] = `${"a".repeat(4_500)} needle`;
	const file = dir.join("sample.txt");
	await Bun.write(file, lines.join("\n"));
	const settings = Settings.isolated({});
	vi.spyOn(Settings, "init").mockResolvedValue(settings);
	const rankRequests: Array<{ state: unknown; source: string; items: readonly string[]; questions: unknown }> = [];
	const openJudge = vi.spyOn(standalone, "openStandaloneJudge").mockResolvedValue({
		settings,
		registry: {} as ModelRegistry,
		judge: {} as ChainJudge,
		leadJudge: () => ({}) as ChainJudge,
		close() {},
	});
	vi.spyOn(SpotlightJudgeRanker.prototype, "rank").mockImplementation(async function (
		this: SpotlightJudgeRanker,
		request,
	) {
		this.usage.calls++;
		this.usage.attempts++;
		this.usage.ms += 3;
		this.usage.tokens += 17_111;
		this.usage.costUsd += 0.000034;
		rankRequests.push(request);
		return {
			scores: { line: request.items.map(item => (item.endsWith("needle") ? 1 : 0)) },
			ms: 3,
			requests: 1,
			failedRequests: 0,
			inputTokens: 17_111,
			outputTokens: 64,
			costUsd: 0.000034,
		};
	});
	const writes: unknown[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
		writes.push(chunk);
		return true;
	}) as typeof process.stdout.write);

	await runSpotCommand({
		path: file,
		query: "Keep the needle line for this task",
		json: true,
		noJudge: true,
		offline: true,
	});

	expect(cfgNoJudge.get(settings)).toBe(true);
	expect(cfgOffline.get(settings)).toBe(true);
	expect(openJudge).toHaveBeenCalledWith(process.cwd(), "spotlight", settings);
	expect(rankRequests).toHaveLength(1);
	expect(rankRequests[0]!.items).toEqual(lines.filter(line => line.trim()));
	expect(rankRequests[0]!.questions).toEqual({ line: shapeProbeFor("Keep the needle line for this task") });
	const result = JSON.parse(output(writes));
	expect(result).toMatchObject({
		ranker: "configured judge",
		lines: lines.length,
		totalLines: lines.length,
		truncated: false,
		usage: { calls: 1, inputTokens: 17_111, costUsd: 0.000034 },
	});
	expect(result.scores).toEqual(lines.map((line, index) => (line.trim() ? (index === 1 ? 1 : 0) : null)));
	expect(result.heat).toHaveLength(lines.length);
});

test("omp spot checks the disabled setting before starting the standalone judge", async () => {
	using dir = TempDir.createSync("omp-spot-disabled-");
	const file = dir.join("sample.txt");
	await Bun.write(file, "a line\n");
	const previousExitCode = process.exitCode;
	const settings = Settings.isolated({ "spotlight.experiment.enabled": false });
	vi.spyOn(Settings, "init").mockResolvedValue(settings);
	const openJudge = vi.spyOn(standalone, "openStandaloneJudge").mockResolvedValue({
		settings,
		registry: {} as ModelRegistry,
		judge: {} as ChainJudge,
		leadJudge: () => ({}) as ChainJudge,
		close() {},
	});
	vi.spyOn(console, "error").mockImplementation(() => {});

	await runSpotCommand({ path: file, json: true });

	expect(openJudge).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
	process.exitCode = previousExitCode ?? 0;
});
