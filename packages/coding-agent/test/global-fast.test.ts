import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseCodexRateLimitHeaders, type UsageResetCreditDetail, type UsageReport } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "../src/session/agent-session";
import { evaluateCodexFastPolicy, GlobalFastCoordinator } from "../src/session/global-fast";
import { BUILTIN_MODE_SLASH_COMMANDS } from "../src/slash-commands/builtin-modes";
import type { SlashCommandRuntime } from "../src/slash-commands/types";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

function usageReport(
	weeklyUsedPercent: number,
	hoursToReset: number,
	fetchedAt: number,
	credits: UsageResetCreditDetail[] = [],
	includeWeekly = true,
): UsageReport {
	const resetAt = (at: number) => String(Math.trunc(at / 1000));
	const report = parseCodexRateLimitHeaders(
		{
			"x-codex-primary-used-percent": "20",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-at": resetAt(fetchedAt + 5 * 3_600_000),
			...(includeWeekly
				? {
						"x-codex-secondary-used-percent": String(weeklyUsedPercent),
						"x-codex-secondary-window-minutes": "10080",
						"x-codex-secondary-reset-at": resetAt(fetchedAt + hoursToReset * 3_600_000),
					}
				: {}),
		},
		fetchedAt,
	);
	if (!report) throw new Error("Expected normalized Codex rate-limit headers");
	return {
		...report,
		resetCredits: { availableCount: credits.length, credits },
	};
}

async function tempAgentDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(process.cwd(), ".omp-global-fast-test-"));
	tempDirs.push(dir);
	return dir;
}

describe("Codex global Fast policy", () => {
	test("applies inclusive weekly reserve boundaries and rejects a five-hour-only meter", () => {
		const now = 1_800_000_000_000;
		expect(evaluateCodexFastPolicy([usageReport(40, 72, now)], now)).toBe(true);
		expect(evaluateCodexFastPolicy([usageReport(40.1, 72, now)], now)).toBe(false);
		expect(evaluateCodexFastPolicy([usageReport(60, 48, now)], now)).toBe(true);
		expect(evaluateCodexFastPolicy([usageReport(60.1, 48, now)], now)).toBe(false);
		expect(evaluateCodexFastPolicy([usageReport(80, 24, now)], now)).toBe(true);
		expect(evaluateCodexFastPolicy([usageReport(80.1, 24, now)], now)).toBe(false);
		const exactReserve = usageReport(80, 24, now);
		const weekly = exactReserve.limits.find(limit => limit.id === "openai-codex:secondary");
		expect(weekly?.amount.usedFraction).toBe(0.8);
		expect(evaluateCodexFastPolicy([exactReserve], now)).toBe(true);
		const reserveCrossing = usageReport(70, 24.003, now);
		expect(evaluateCodexFastPolicy([reserveCrossing], now)).toBe(false);
		expect(evaluateCodexFastPolicy([reserveCrossing], now + 15_000)).toBe(true);
		expect(evaluateCodexFastPolicy([usageReport(0, 24, now, [], false)], now)).toBe(undefined);
	});

	test("fails closed on stale weekly usage rather than holding an automatic Fast decision indefinitely", () => {
		const now = 1_800_000_000_000;
		expect(evaluateCodexFastPolicy([usageReport(0, 24, now - 6 * 60_000 - 1)], now)).toBe(false);
		expect(evaluateCodexFastPolicy([usageReport(0, 0, now)], now)).toBe(false);
	});

	test("fails closed on a stale persisted automatic decision before a new request", async () => {
		const agentDir = await tempAgentDir();
		const now = Date.now();
		await fs.writeFile(
			path.join(agentDir, "global-fast.json"),
			`${JSON.stringify({
				enabled: true,
				revision: 4,
				source: "automatic",
				autoEnabled: true,
				usageFetchedAt: now - 6 * 60_000 - 1,
				updatedAt: now - 6 * 60_000 - 1,
			})}\n`,
		);

		const state = await new GlobalFastCoordinator(agentDir).refreshFromDisk();
		expect(state).toMatchObject({ enabled: false, revision: 5, source: "automatic" });
	});

	test("uses the earlier live saved-credit expiry and ignores expired or unavailable credits", () => {
		const now = 1_800_000_000_000;
		const expiresAt = new Date(now + 12 * 3_600_000).toISOString();
		const expiringAvailable: UsageResetCreditDetail = {
			id: "credit-available",
			status: "available",
			usable: true,
			remainingCount: 1,
			expiresAt,
		};
		expect(evaluateCodexFastPolicy([usageReport(80, 100, now, [expiringAvailable])], now)).toBe(true);

		const unavailable: UsageResetCreditDetail = {
			...expiringAvailable,
			status: "redeemed",
		};
		const expired: UsageResetCreditDetail = {
			...expiringAvailable,
			expiresAt: new Date(now - 1).toISOString(),
		};
		expect(evaluateCodexFastPolicy([usageReport(80, 100, now, [unavailable])], now)).toBe(false);
		expect(evaluateCodexFastPolicy([usageReport(80, 100, now, [expired])], now)).toBe(false);
	});

	test("separate coordinators serialize global toggles across instances", async () => {
		const agentDir = await tempAgentDir();
		const first = new GlobalFastCoordinator(agentDir);
		const second = new GlobalFastCoordinator(agentDir);
		const observer = new GlobalFastCoordinator(agentDir);
		const observedRevisions: number[] = [];
		const unsubscribe = observer.subscribe(
			state => observedRevisions.push(state.revision),
			async () => null,
		);

		await Promise.all([first.toggleGlobalFastMode(), second.toggleGlobalFastMode()]);
		await observer.refreshFromDisk();

		expect((await first.refreshFromDisk()).revision).toBe(2);
		expect(observer.snapshot.enabled).toBe(false);
		expect(observedRevisions[0]).toBe(0);
		expect(observedRevisions.at(-1)).toBe(2);
		expect(
			observedRevisions.every((revision, index) => index === 0 || revision > observedRevisions[index - 1]!),
		).toBe(true);
		unsubscribe();
	});

	test("separate coordinators propagate both automatic policy edges", async () => {
		const agentDir = await tempAgentDir();
		const writer = new GlobalFastCoordinator(agentDir);
		const observer = new GlobalFastCoordinator(agentDir);
		const observed: boolean[] = [];
		const unsubscribe = observer.subscribe(state => observed.push(state.enabled));
		const now = Date.now();

		await writer.observeUsageReports([usageReport(20, 24, now)], now);
		await observer.refreshFromDisk();
		expect(observer.snapshot.enabled).toBe(true);

		await writer.observeUsageReports([usageReport(81, 24, now + 60_000)], now + 60_000);
		await observer.refreshFromDisk();
		expect(observer.snapshot.enabled).toBe(false);
		expect(observed.slice(-2)).toEqual([true, false]);
		unsubscribe();
	});

	test("only automatic decision edges supersede a manual global setting", async () => {
		const agentDir = await tempAgentDir();
		const coordinator = new GlobalFastCoordinator(agentDir);
		const now = 1_800_000_000_000;
		const positive = usageReport(20, 24, now);

		await coordinator.observeUsageReports([positive], now);
		expect(coordinator.snapshot.enabled).toBe(true);
		const automaticRevision = coordinator.snapshot.revision;
		await coordinator.setGlobalFastMode(false);
		const manualRevision = coordinator.snapshot.revision;
		await coordinator.observeUsageReports([usageReport(25, 24, now + 60_000)], now + 60_000);
		expect(coordinator.snapshot.enabled).toBe(false);
		expect(coordinator.snapshot.revision).toBe(manualRevision);

		await coordinator.observeUsageReports([usageReport(90, 24, now + 120_000)], now + 120_000);
		expect(coordinator.snapshot.enabled).toBe(false);
		expect(coordinator.snapshot.revision).toBe(manualRevision + 1);
		expect(coordinator.snapshot.revision).toBeGreaterThan(automaticRevision);
	});
});

describe("/globalfast command", () => {
	test("uses the atomic toggle for bare and explicit toggle forms", async () => {
		let enabled = false;
		const toggle = vi.fn(async () => {
			enabled = !enabled;
			return enabled;
		});
		const set = vi.fn(async (value: boolean) => {
			enabled = value;
			return value;
		});
		const session = {
			isGlobalFastModeEnabled: () => enabled,
			toggleGlobalFastMode: toggle,
			setGlobalFastMode: set,
			waitForServiceTierSync: async () => {},
		} as unknown as AgentSession;
		const outputs: string[] = [];
		const runtime = {
			session,
			output: (text: string) => outputs.push(text),
		} as unknown as SlashCommandRuntime;
		const handler = BUILTIN_MODE_SLASH_COMMANDS.find(command => command.name === "globalfast")?.handle;
		if (!handler) throw new Error("Expected /globalfast handler");

		await handler({ name: "globalfast", args: "", text: "/globalfast" }, runtime);
		await handler({ name: "globalfast", args: "toggle", text: "/globalfast toggle" }, runtime);
		expect(toggle).toHaveBeenCalledTimes(2);
		expect(set).not.toHaveBeenCalled();
		expect(outputs).toEqual(["Global Fast mode enabled.", "Global Fast mode disabled."]);

		await handler({ name: "globalfast", args: "on", text: "/globalfast on" }, runtime);
		await handler({ name: "globalfast", args: "off", text: "/globalfast off" }, runtime);
		expect(set.mock.calls.map(([value]) => value)).toEqual([true, false]);
	});

	test("refreshes global state before a local /fast toggle", async () => {
		let enabled = false;
		const calls: string[] = [];
		const session = {
			refreshGlobalFastModeState: async () => {
				calls.push("refresh");
				enabled = true;
			},
			isFastModeEnabled: () => enabled,
			isUltrafastModeEnabled: () => false,
			isFastModeActive: () => enabled,
			setFastMode: (value: boolean) => {
				calls.push(`set:${value}`);
				enabled = value;
				return true;
			},
			waitForServiceTierSync: async () => {},
		} as unknown as AgentSession;
		const outputs: string[] = [];
		const runtime = {
			session,
			output: (text: string) => outputs.push(text),
		} as unknown as SlashCommandRuntime;
		const handler = BUILTIN_MODE_SLASH_COMMANDS.find(command => command.name === "fast")?.handle;
		if (!handler) throw new Error("Expected /fast handler");

		await handler({ name: "fast", args: "", text: "/fast" }, runtime);
		expect(calls).toEqual(["refresh", "set:false"]);
		expect(outputs).toEqual(["Fast mode disabled."]);
	});
});
