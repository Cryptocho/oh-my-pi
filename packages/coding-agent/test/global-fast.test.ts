import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	parseCodexRateLimitHeaders,
	type Api,
	type ModelSpec,
	type UsageResetCreditDetail,
	type UsageReport,
} from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { AgentSession } from "../src/session/agent-session";
import { evaluateCodexFastPolicy, GlobalFastCoordinator } from "../src/session/global-fast";
import { applyFastModeOverride } from "../src/session/model-controls";
import { BUILTIN_MODE_SLASH_COMMANDS } from "../src/slash-commands/builtin-modes";
import type { SlashCommandRuntime } from "../src/slash-commands/types";

const tempDirs: string[] = [];
const CODEX_RESET_TARGET = { provider: "openai-codex", accountId: "codex-account" } as const;

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

function usageReport(
	weeklyUsedPercent: number,
	hoursToReset: number,
	fetchedAt: number,
	credits: UsageResetCreditDetail[] = [],
	includeWeekly = true,
	options: {
		primaryUsedPercent?: number;
		primaryResetsAtMs?: number;
		weeklyResetsAtMs?: number;
		accountId?: string | null;
		email?: string;
		orgId?: string;
	} = {},
): UsageReport {
	const resetAt = (at: number) => String(Math.trunc(at / 1000));
	const report = parseCodexRateLimitHeaders(
		{
			"x-codex-primary-used-percent": String(options.primaryUsedPercent ?? 20),
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-at": resetAt(options.primaryResetsAtMs ?? fetchedAt + 5 * 3_600_000),
			...(includeWeekly
				? {
						"x-codex-secondary-used-percent": String(weeklyUsedPercent),
						"x-codex-secondary-window-minutes": "10080",
						"x-codex-secondary-reset-at": resetAt(
							options.weeklyResetsAtMs ?? fetchedAt + hoursToReset * 3_600_000,
						),
					}
				: {}),
		},
		fetchedAt,
	);
	if (!report) throw new Error("Expected normalized Codex rate-limit headers");
	return {
		...report,
		metadata: {
			...report.metadata,
			accountId: options.accountId === null ? undefined : (options.accountId ?? "codex-account"),
			...(options.email ? { email: options.email } : {}),
			...(options.orgId ? { orgId: options.orgId } : {}),
		},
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

	test("Global Fast toggles do not erase or downgrade an explicit Ultrafast tier", () => {
		const model = buildModel({
			name: "gpt-6.1-sol",
			id: "gpt-6.1-sol",
			api: "openai-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: true,
			contextWindow: 128_000,
			maxTokens: 64_000,
			serviceTiers: ["priority", "ultrafast"],
		} satisfies ModelSpec<Api>);
		expect(applyFastModeOverride(model, "ultrafast", false)).toBe("ultrafast");
		expect(applyFastModeOverride(model, "ultrafast", true)).toBe("ultrafast");
		expect(applyFastModeOverride(model, "priority", false)).toBeUndefined();
		expect(applyFastModeOverride(model, "priority", true)).toBe("priority");
	});

	test("the first ineligible report establishes a baseline without overriding manual Global Fast", async () => {
		const agentDir = await tempAgentDir();
		const coordinator = new GlobalFastCoordinator(agentDir);
		await coordinator.setGlobalFastMode(true);
		const manual = coordinator.snapshot;
		const firstReportAt = Date.now() + 10_000;

		await coordinator.observeUsageReports([usageReport(81, 24, firstReportAt)], firstReportAt);
		expect(coordinator.snapshot).toEqual(manual);

		const thresholdCrossingAt = firstReportAt + 60_000;
		await coordinator.observeUsageReports([usageReport(20, 24, thresholdCrossingAt)], thresholdCrossingAt);
		expect(coordinator.snapshot).toMatchObject({
			enabled: true,
			revision: manual.revision + 1,
			source: "automatic",
		});
	});

	test("a five-hour-only refresh does not force Global Fast off", async () => {
		const agentDir = await tempAgentDir();
		const coordinator = new GlobalFastCoordinator(agentDir);
		const now = 1_800_000_000_000;
		const weeklyResetAt = now + 24 * 3_600_000;

		await coordinator.observeUsageReports(
			[
				usageReport(80, 24, now, [], true, {
					primaryUsedPercent: 90,
					primaryResetsAtMs: now + 3_600_000,
					weeklyResetsAtMs: weeklyResetAt,
				}),
			],
			now,
		);
		await coordinator.setGlobalFastMode(true);
		const manualRevision = coordinator.snapshot.revision;
		await coordinator.noteCodexResetMarker(CODEX_RESET_TARGET, now + 30_000, 0.8);

		await coordinator.observeUsageReports(
			[
				usageReport(80, 24, now + 60_000, [], true, {
					primaryUsedPercent: 0,
					primaryResetsAtMs: now + 5 * 3_600_000,
					weeklyResetsAtMs: weeklyResetAt,
				}),
			],
			now + 60_000,
		);

		expect(coordinator.snapshot).toMatchObject({ enabled: true, revision: manualRevision, source: "manual" });
	});

	test("a weekly reset forces off manual Global Fast once and does not re-enable from that report", async () => {
		const agentDir = await tempAgentDir();
		const coordinator = new GlobalFastCoordinator(agentDir);
		const now = 1_800_000_000_000;
		const beforeResetAt = now + 168 * 3_600_000;
		await coordinator.observeUsageReports(
			[usageReport(10, 168, now, [], true, { weeklyResetsAtMs: beforeResetAt })],
			now,
		);
		await coordinator.setGlobalFastMode(true);
		const manualRevision = coordinator.snapshot.revision;

		const markerAt = now + 30_000;
		await coordinator.noteCodexResetMarker(CODEX_RESET_TARGET, markerAt, 0.1);
		const credit = {
			id: "expires-soon",
			status: "available" as const,
			usable: true,
			remainingCount: 1,
			expiresAt: new Date(markerAt + 12 * 3_600_000).toISOString(),
		};
		const resetFetchedAt = markerAt + 60_000;
		const resetReport = usageReport(0, 168, resetFetchedAt, [credit], true, {
			weeklyResetsAtMs: beforeResetAt,
		});
		await coordinator.observeUsageReports([resetReport], resetFetchedAt);
		const resetRevision = coordinator.snapshot.revision;
		expect(coordinator.snapshot).toMatchObject({ enabled: false, revision: manualRevision + 1, source: "reset" });

		await coordinator.observeUsageReports([resetReport], resetFetchedAt);
		expect(coordinator.snapshot.revision).toBe(resetRevision);
		const persisted = await Bun.file(path.join(agentDir, "global-fast.json")).text();
		expect(persisted).not.toContain("codex-account");

		await coordinator.setGlobalFastMode(true);
		expect(coordinator.snapshot.enabled).toBe(true);
		await coordinator.observeUsageReports([resetReport], resetFetchedAt);
		expect(coordinator.snapshot.enabled).toBe(true);

		await coordinator.setGlobalFastMode(false);
		const sameThresholdFetchedAt = resetFetchedAt + 60_000;
		await coordinator.observeUsageReports(
			[usageReport(0, 168, sameThresholdFetchedAt, [credit], true, { weeklyResetsAtMs: beforeResetAt })],
			sameThresholdFetchedAt,
		);
		expect(coordinator.snapshot.enabled).toBe(false);

		const belowFetchedAt = sameThresholdFetchedAt + 60_000;
		await coordinator.observeUsageReports(
			[usageReport(25, 168, belowFetchedAt, [], true, { weeklyResetsAtMs: beforeResetAt })],
			belowFetchedAt,
		);
		expect(coordinator.snapshot.enabled).toBe(false);
		const aboveFetchedAt = belowFetchedAt + 60_000;
		const laterCredit = {
			id: "later-expiring",
			status: "available" as const,
			usable: true,
			remainingCount: 1,
			expiresAt: new Date(markerAt + 60 * 3_600_000).toISOString(),
		};
		await coordinator.observeUsageReports(
			[usageReport(25, 168, aboveFetchedAt, [laterCredit], true, { weeklyResetsAtMs: beforeResetAt })],
			aboveFetchedAt,
		);
		expect(coordinator.snapshot.enabled).toBe(true);
	});

	test("concurrent coordinators deduplicate one weekly rollover while stale reports do not trigger another", async () => {
		const agentDir = await tempAgentDir();
		const first = new GlobalFastCoordinator(agentDir);
		const second = new GlobalFastCoordinator(agentDir);
		const now = 1_800_000_000_000;
		const beforeResetAt = now + 24 * 3_600_000;
		await first.observeUsageReports([usageReport(80, 24, now, [], true, { weeklyResetsAtMs: beforeResetAt })], now);
		await first.setGlobalFastMode(true);
		const manualRevision = first.snapshot.revision;

		const resetFetchedAt = now + 2 * 60_000;
		const resetReport = usageReport(0, 24, resetFetchedAt, [], true, {
			weeklyResetsAtMs: resetFetchedAt + 24 * 3_600_000,
		});
		await Promise.all([
			first.observeUsageReports([resetReport], resetFetchedAt),
			second.observeUsageReports([resetReport], resetFetchedAt),
		]);
		expect((await second.refreshFromDisk()).revision).toBe(manualRevision + 1);
		expect(second.snapshot.enabled).toBe(false);

		await second.observeUsageReports([usageReport(20, 24, now - 7 * 60_000)], now);
		expect((await first.refreshFromDisk()).revision).toBe(manualRevision + 1);
		expect(first.snapshot.enabled).toBe(false);
	});

	test("a successful reset marker confirms a 10%-to-zero weekly reset without a timestamp change", async () => {
		const agentDir = await tempAgentDir();
		const first = new GlobalFastCoordinator(agentDir);
		const second = new GlobalFastCoordinator(agentDir);
		const markerAt = 1_800_000_000_000;
		const beforeResetFetchedAt = markerAt - 60_000;
		await first.observeUsageReports(
			[
				usageReport(10, 168, beforeResetFetchedAt, [], true, {
					weeklyResetsAtMs: beforeResetFetchedAt + 168 * 3_600_000,
				}),
			],
			beforeResetFetchedAt,
		);
		await first.setGlobalFastMode(true);
		const manualRevision = first.snapshot.revision;
		const [firstState, secondState] = await Promise.all([
			first.noteCodexResetMarker(CODEX_RESET_TARGET, markerAt, 0.1),
			second.noteCodexResetMarker(CODEX_RESET_TARGET, markerAt, 0.1),
		]);
		expect(firstState).toMatchObject({ enabled: true, revision: manualRevision, source: "manual" });
		expect(secondState).toMatchObject({ enabled: true, revision: manualRevision, source: "manual" });

		const reportFetchedAt = markerAt + 60_000;
		const credit = {
			id: "expires-after-reset",
			status: "available" as const,
			usable: true,
			remainingCount: 1,
			expiresAt: new Date(markerAt + 12 * 3_600_000).toISOString(),
		};
		const sameTimeReport = usageReport(0, 168, markerAt, [credit], true, {
			weeklyResetsAtMs: beforeResetFetchedAt + 168 * 3_600_000,
		});
		await second.observeUsageReports([sameTimeReport], markerAt);
		expect(second.snapshot).toMatchObject({ enabled: true, revision: manualRevision, source: "manual" });

		const report = usageReport(0, 168, reportFetchedAt, [credit], true, {
			weeklyResetsAtMs: beforeResetFetchedAt + 168 * 3_600_000,
		});
		await second.observeUsageReports([report], reportFetchedAt);
		const resetRevision = second.snapshot.revision;
		expect(second.snapshot).toMatchObject({ enabled: false, revision: manualRevision + 1, source: "reset" });
		await second.observeUsageReports([report], reportFetchedAt);
		expect(second.snapshot.revision).toBe(resetRevision);

		const laterFetchedAt = reportFetchedAt + 60_000;
		await second.observeUsageReports(
			[
				usageReport(0, 168, laterFetchedAt, [credit], true, {
					weeklyResetsAtMs: beforeResetFetchedAt + 168 * 3_600_000,
				}),
			],
			laterFetchedAt,
		);
		expect(second.snapshot.enabled).toBe(false);
		expect(second.snapshot.revision).toBe(resetRevision);

		await second.setGlobalFastMode(true);
		expect(second.snapshot.enabled).toBe(true);
		await second.observeUsageReports(
			[usageReport(0, 168, laterFetchedAt, [credit], true, { weeklyResetsAtMs: reportFetchedAt + 168 * 3_600_000 })],
			laterFetchedAt,
		);
		expect(second.snapshot.enabled).toBe(true);
	});

	test("matches a successful reset by accountId when org metadata differs", async () => {
		const agentDir = await tempAgentDir();
		const coordinator = new GlobalFastCoordinator(agentDir);
		const markerAt = 1_800_000_000_000;
		const resetAt = markerAt + 168 * 3_600_000;
		await coordinator.observeUsageReports(
			[
				usageReport(10, 168, markerAt - 60_000, [], true, {
					accountId: "acct-stable",
					email: "shared@example.test",
					orgId: "report-org",
					weeklyResetsAtMs: resetAt,
				}),
			],
			markerAt - 60_000,
		);
		await coordinator.setGlobalFastMode(true);
		const manualRevision = coordinator.snapshot.revision;

		await coordinator.noteCodexResetMarker(
			{
				provider: "openai-codex",
				accountId: "acct-stable",
				email: "shared@example.test",
				orgId: "target-org",
			},
			markerAt,
		);
		await coordinator.observeUsageReports(
			[
				usageReport(0, 168, markerAt + 60_000, [], true, {
					accountId: "acct-stable",
					email: "shared@example.test",
					orgId: "new-report-org",
					weeklyResetsAtMs: resetAt,
				}),
			],
			markerAt + 60_000,
		);

		expect(coordinator.snapshot).toMatchObject({
			enabled: false,
			revision: manualRevision + 1,
			source: "reset",
		});
	});

	test("does not confirm a reset for a different accountId with the same email", async () => {
		const agentDir = await tempAgentDir();
		const coordinator = new GlobalFastCoordinator(agentDir);
		const markerAt = 1_800_000_000_000;
		const resetAt = markerAt + 168 * 3_600_000;
		await coordinator.observeUsageReports(
			[
				usageReport(10, 168, markerAt - 60_000, [], true, {
					accountId: "acct-first",
					email: "shared@example.test",
					orgId: "same-org",
					weeklyResetsAtMs: resetAt,
				}),
			],
			markerAt - 60_000,
		);
		await coordinator.setGlobalFastMode(true);
		const manualRevision = coordinator.snapshot.revision;

		await coordinator.noteCodexResetMarker(
			{
				provider: "openai-codex",
				accountId: "acct-second",
				email: "shared@example.test",
				orgId: "same-org",
			},
			markerAt,
		);
		await coordinator.observeUsageReports(
			[
				usageReport(0, 168, markerAt + 60_000, [], true, {
					accountId: "acct-first",
					email: "shared@example.test",
					orgId: "same-org",
					weeklyResetsAtMs: resetAt,
				}),
			],
			markerAt + 60_000,
		);

		expect(coordinator.snapshot).toMatchObject({
			enabled: true,
			revision: manualRevision,
			source: "manual",
		});
	});

	test("does not infer a weekly rollover when the latest report switches accountId", async () => {
		const agentDir = await tempAgentDir();
		const coordinator = new GlobalFastCoordinator(agentDir);
		const now = 1_800_000_000_000;
		const resetAt = now + 168 * 3_600_000;
		await coordinator.observeUsageReports(
			[
				usageReport(10, 168, now, [], true, {
					accountId: "acct-first",
					email: "shared@example.test",
					orgId: "first-org",
					weeklyResetsAtMs: resetAt,
				}),
			],
			now,
		);
		await coordinator.setGlobalFastMode(true);
		const manualRevision = coordinator.snapshot.revision;

		await coordinator.observeUsageReports(
			[
				usageReport(0, 168, now + 60_000, [], true, {
					accountId: "acct-second",
					email: "shared@example.test",
					orgId: "second-org",
					weeklyResetsAtMs: resetAt + 168 * 3_600_000,
				}),
			],
			now + 60_000,
		);

		expect(coordinator.snapshot).toMatchObject({
			enabled: true,
			revision: manualRevision,
			source: "manual",
		});
	});

	test("does not pair email-only reset evidence with a report from an unknown workspace", async () => {
		const agentDir = await tempAgentDir();
		const coordinator = new GlobalFastCoordinator(agentDir);
		const markerAt = 1_800_000_000_000;
		const resetAt = markerAt + 168 * 3_600_000;
		await coordinator.observeUsageReports(
			[
				usageReport(10, 168, markerAt - 60_000, [], true, {
					accountId: null,
					email: "shared@example.test",
					orgId: "report-org",
					weeklyResetsAtMs: resetAt,
				}),
			],
			markerAt - 60_000,
		);
		await coordinator.setGlobalFastMode(true);
		const manualRevision = coordinator.snapshot.revision;

		await coordinator.noteCodexResetMarker({ provider: "openai-codex", email: "shared@example.test" }, markerAt);
		await coordinator.observeUsageReports(
			[
				usageReport(0, 168, markerAt + 60_000, [], true, {
					accountId: null,
					email: "shared@example.test",
					orgId: "report-org",
					weeklyResetsAtMs: resetAt,
				}),
			],
			markerAt + 60_000,
		);

		expect(coordinator.snapshot).toMatchObject({
			enabled: true,
			revision: manualRevision,
			source: "manual",
		});
	});

	test("a delayed usage report cannot override a later manual global choice", async () => {
		const agentDir = await tempAgentDir();
		const coordinator = new GlobalFastCoordinator(agentDir);
		const initialFetchedAt = Date.now() - 60_000;
		await coordinator.observeUsageReports(
			[
				usageReport(10, 168, initialFetchedAt, [], true, {
					weeklyResetsAtMs: initialFetchedAt + 168 * 3_600_000,
				}),
			],
			initialFetchedAt,
		);

		const delayedFetchedAt = Date.now();
		const delayedCredit = {
			id: "delayed-report-credit",
			status: "available" as const,
			usable: true,
			remainingCount: 1,
			expiresAt: new Date(delayedFetchedAt + 12 * 3_600_000).toISOString(),
		};
		const delayedReport = usageReport(0, 168, delayedFetchedAt, [delayedCredit], true, {
			weeklyResetsAtMs: initialFetchedAt + 168 * 3_600_000,
		});
		await coordinator.setGlobalFastMode(false);
		const manualRevision = coordinator.snapshot.revision;
		await coordinator.observeUsageReports([delayedReport], Date.now());
		expect(coordinator.snapshot).toMatchObject({
			enabled: false,
			revision: manualRevision,
			source: "manual",
		});

		const laterFetchedAt = Date.now() + 1_000;
		await coordinator.observeUsageReports(
			[
				usageReport(0, 168, laterFetchedAt, [delayedCredit], true, {
					weeklyResetsAtMs: initialFetchedAt + 168 * 3_600_000,
				}),
			],
			laterFetchedAt,
		);
		expect(coordinator.snapshot).toMatchObject({
			enabled: false,
			revision: manualRevision,
			source: "manual",
		});
	});

	test("a manual choice made after a successful reset marker survives its delayed confirmation report", async () => {
		const agentDir = await tempAgentDir();
		const coordinator = new GlobalFastCoordinator(agentDir);
		const markerAt = Date.now() - 60_000;
		const resetAt = markerAt + 168 * 3_600_000;
		await coordinator.observeUsageReports(
			[
				usageReport(10, 168, markerAt - 60_000, [], true, {
					weeklyResetsAtMs: resetAt,
				}),
			],
			markerAt - 60_000,
		);

		await coordinator.noteCodexResetMarker(CODEX_RESET_TARGET, markerAt, 0.1);
		await coordinator.setGlobalFastMode(true);
		const manualRevision = coordinator.snapshot.revision;
		const fetchedAt = Date.now() + 1_000;
		await coordinator.observeUsageReports(
			[
				usageReport(0, 168, fetchedAt, [], true, {
					weeklyResetsAtMs: resetAt,
				}),
			],
			fetchedAt,
		);

		expect(coordinator.snapshot).toMatchObject({
			enabled: true,
			revision: manualRevision,
			source: "manual",
		});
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
