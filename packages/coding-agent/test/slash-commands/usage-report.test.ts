import { describe, expect, it } from "bun:test";
import type { ResetUsageRange, UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildUsageReportText,
	requestUsageReports,
} from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-report";

const reportText = (reports: UsageReport[], extra: object = {}, range: ResetUsageRange = "30d") =>
	buildUsageReportText(
		{
			session: {
				model: undefined,
				settings: Settings.isolated(),
				fetchUsageReports: async () => reports,
				getSessionStats: () => ({}),
				...extra,
			},
		} as never,
		range,
	);

describe("requestUsageReports", () => {
	it("attaches reset-cycle history from the local store without a second provider fetch", async () => {
		const calls: string[] = [];
		const report: UsageReport = {
			provider: "test-provider",
			fetchedAt: Date.now(),
			limits: [{ id: "5h", label: "5h", scope: { provider: "test-provider" }, amount: { unit: "percent" } }],
		};
		const reports = await requestUsageReports({
			settings: Settings.isolated({ "usage.refreshInterval": "5m" }),
			modelRegistry: {
				authStorage: {
					usage: {
						withResetUsageByRange: (input: readonly UsageReport[]) => {
							calls.push("history");
							return input.map(value => ({
								...value,
								limits: value.limits.map(limit => ({
									...limit,
									resetUsageByRange: {
										"30d": {
											consumed: 12,
											perDay: 0.4,
											utilization: 2.8,
											unusedAtResets: 0.12,
											cycles: 2,
											days: 30,
										},
									},
								})),
							}));
						},
					},
				},
			} as never,
			fetchUsageReports: async () => {
				calls.push("fetch");
				return [report];
			},
		});
		expect(calls).toEqual(["fetch", "history"]);
		expect(reports?.[0]?.limits[0]?.resetUsageByRange?.["30d"]).toMatchObject({
			perDay: 0.4,
			utilization: 2.8,
			unusedAtResets: 0.12,
			cycles: 2,
		});
	});

	it("drops cached reports before a user-requested read only when polling is off", async () => {
		for (const [interval, expected] of [
			["5m", ["fetch"]],
			["off", ["invalidate", "fetch"]],
		] as const) {
			const calls: string[] = [];
			await requestUsageReports({
				settings: Settings.isolated({ "usage.refreshInterval": interval }),
				modelRegistry: {
					authStorage: {
						usage: {
							invalidate: async () => {
								calls.push("invalidate");
							},
						},
					},
				} as never,
				fetchUsageReports: async () => {
					calls.push("fetch");
					return [];
				},
			});
			expect(calls).toEqual([...expected]);
		}
	});
});

describe("buildUsageReportText", () => {
	it("shows unavailable Ultra usage instead of substituting local token and cost totals", async () => {
		const text = await reportText([], { model: { provider: "google-ai-ultra", id: "gemini-4-neon" } });
		expect(text).toContain("Usage temporarily unavailable");
		expect(text).not.toContain("tokens");
	});

	it("shows selected weekly reset metrics, distinguishes zero from no history, and omits 5h analytics", async () => {
		const text = await reportText(
			[
				{
					provider: "test-provider",
					fetchedAt: Date.now(),
					limits: [
						{
							id: "weekly-zero",
							label: "Weekly zero",
							scope: { provider: "test-provider", windowId: "7d" },
							window: { id: "7d", label: "Weekly" },
							amount: { unit: "percent", usedFraction: 0 },
							resetUsageByRange: {
								"90d": {
									consumed: 0,
									perDay: 0,
									utilization: 0,
									unusedAtResets: 0,
									cycles: 2,
									days: 90,
								},
							},
						},
						{
							id: "no-history",
							label: "No history",
							scope: { provider: "test-provider", windowId: "7d" },
							window: { id: "7d", label: "Weekly" },
							amount: { unit: "percent", usedFraction: 0.2 },
							resetUsageByRange: {
								"30d": {
									consumed: 3,
									perDay: 0.1,
									utilization: 0.7,
									unusedAtResets: 0.12,
									cycles: 1,
									days: 30,
								},
							},
						},
						{
							id: "5h",
							label: "5h limit",
							scope: { provider: "test-provider", windowId: "5h" },
							window: { id: "5h", label: "5 Hour", durationMs: 5 * 60 * 60 * 1000 },
							amount: { unit: "percent", usedFraction: 0.2 },
							resetUsageByRange: {
								"90d": {
									consumed: 1,
									perDay: 0.1,
									utilization: 0.7,
									unusedAtResets: 0.2,
									cycles: 1,
									days: 90,
								},
							},
						},
					],
				},
			],
			{},
			"90d",
		);
		expect(text).toContain(
			"90d est: avg daily 0% weekly quota/day · 0% utilization · 0% unused at resets (total lost) · 2 cycles",
		);
		expect(text).toContain("90d est: no history");
		expect(text).not.toContain("30d est:");
		expect(text.match(/90d est:/g)).toHaveLength(2);
	});

	it("keeps a model's share off the quota bar and prevents injected report rows", async () => {
		const provider = "google-ai-ultra";
		const text = await reportText([
			{
				provider,
				fetchedAt: Date.now(),
				limits: [
					{
						id: "monthly",
						label: "Monthly allowance",
						scope: { provider },
						amount: { unit: "percent", usedFraction: 0.999 },
						modelUsages: [
							{ modelId: "gemini-4-neon", usedPercentage: 50 },
							{ modelId: "gemini-4-hydrogen\nforged", usedPercentage: 50 },
						],
					},
				],
			},
		]);
		expect(text).toContain("99.9% used (0.1% remaining)");
		expect(text).not.toContain("100%");
		expect(text).toMatch(/gemini-4-neon: 50%\s+gemini-4-hydrogen forged: 50%/);
		expect(text.match(/█+/g)).toHaveLength(1);
	});

	it("falls back to scoped account when metadata identities are empty strings", async () => {
		const text = await reportText(
			[
				{
					provider: "test-provider",
					fetchedAt: Date.now(),
					limits: [
						{
							id: "daily",
							label: "Daily",
							scope: { provider: "test-provider", accountId: "scoped-account", projectId: "scoped-project" },
							amount: { used: 1, usedFraction: 0.1, unit: "requests" },
						},
					],
					metadata: { email: "", accountId: "", projectId: "" },
				},
			],
			{ getUsageReportingModelSelectors: () => ["test-provider/coding-plan-model"] },
		);
		expect(text).toContain("scoped-account: 1.00 requests used");
		expect(text).not.toContain("account 1: 1.00 requests used");
		expect(text).toContain("Models with usage data");
		expect(text).toContain("test-provider/coding-plan-model");
	});

	it("keeps Codex account and reset labels consistent with the live sanitized plan", async () => {
		const text = await reportText([
			{
				provider: "openai-codex",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "weekly",
						label: "Weekly",
						scope: { provider: "openai-codex", accountId: "workspace-id" },
						amount: { usedFraction: 0.2, unit: "percent" },
					},
				],
				metadata: {
					email: "user@example.test",
					orgName: "free",
					orgId: "workspace-id",
					planType: "prolite\nforged",
				},
				resetCredits: { availableCount: 1 },
			},
		]);
		expect(text).toContain("user@example.test · plan: prolite forged: 1 saved rate-limit reset");
		expect(text).toContain("user@example.test · plan: prolite forged: 20.00% used");
		expect(text).not.toContain("prolite\nforged");
		expect(text).not.toContain("(free)");
		expect(text).not.toContain("workspace-id");
	});

	it("formats remaining USD, fractional DIEM, and large credit balances in ACP usage", async () => {
		const balance = (id: string, remaining: number, unit: "usd" | "credits") => ({
			id,
			label: id,
			scope: { provider: "venice" },
			amount: { remaining, unit },
		});
		const report = (...limits: UsageReport["limits"]): UsageReport => ({
			provider: "venice",
			fetchedAt: Date.now(),
			limits,
		});
		const text = await reportText([
			report(balance("usd", 0, "usd"), balance("diem", 0.03181079, "credits"), balance("large", 1234, "credits")),
			report(balance("usd", 5, "usd")),
		]);
		expect(text).toContain("account 1: $0.00 left");
		expect(text).toContain("account 1: 0.032 credits left");
		expect(text).toContain("account 1: 1.2K credits left");
		expect(text).toContain("account 2: $5.00 left");
		expect(text).not.toContain("unknown used");
	});
});
