/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import {
	buildProviderCards,
	type DailyActivityPoint,
	UsageDashboardModel,
	type UsageDashboardOptions,
} from "../../../../src/ui/overlays/panels/usage-dashboard-model";
import { UsageDashboard } from "../../../../src/ui/overlays/panels/usage-dashboard";
import { UsageRow, type UsageRowProps } from "../../../../src/ui/overlays/panels/usage-row";
import { formatResetUsageEstimate } from "../../../../src/session/usage-display";
import { USAGE_ITEMS } from "../../../../src/modes/view-model/overlays/usage-row";
import { type Driver, type Mounted, panelSuite } from "./harness";

process.env.TZ = "UTC";

const NOW = CORPUS_NOW;
const DAY = 86_400_000;

const limit = (
	provider: string,
	windowId: string,
	label: string,
	usedFraction: number | undefined,
	status: UsageLimit["status"],
	resetIn?: number,
	resetUsageByRange?: UsageLimit["resetUsageByRange"],
): UsageLimit =>
	({
		id: `${provider}:${windowId}:${label}`,
		label,
		scope: { provider, windowId },
		window: { id: windowId, label: windowId, ...(resetIn ? { resetsAt: NOW + resetIn } : {}) },
		amount: usedFraction === undefined ? { used: 12.34, unit: "usd" } : { usedFraction, unit: "percent" },
		status,
		...(resetUsageByRange ? { resetUsageByRange } : {}),
	}) as UsageLimit;

const resetEstimate = (perDay: number, unusedAtResets: number, cycles: number, days: number) => ({
	consumed: perDay * days,
	perDay,
	utilization: perDay * 7,
	unusedAtResets,
	cycles,
	days,
});

const report = (provider: string, email: string, limits: UsageLimit[], extra: Partial<UsageReport> = {}) =>
	({ provider, fetchedAt: NOW - 90_000, limits, metadata: { email }, ...extra }) as UsageReport;

const reports = (): UsageReport[] => [
	report("anthropic", "a@test", [
		limit("anthropic", "5h", "Claude 5h", 0.9, "warning", 3_600_000),
		limit("anthropic", "7d", "Claude Weekly with a very long label that wraps", 1.4, "exhausted", DAY * 3),
		limit("anthropic", "7d", "Claude 7 Day (Fable)", 0.16, "ok"),
		limit("anthropic", "30d", "Monthly", 0.05, "ok"),
		limit("anthropic", "90d", "Quarter", 0.01, "ok"),
	]),
	report("anthropic", "b@test", [limit("anthropic", "5h", "Claude 5h", 0.3, "ok", 1_800_000)]),
	report("openai", "o@test", [
		limit("openai", "5h", "Codex 5h", 0.4, "ok"),
		limit("openai", "spend", "Spend", undefined, "ok"),
	]),
	report("google", "g@test", [limit("google", "5h", "Gemini 5h", 0, "ok")]),
	report("kimi", "k@test", [], { notes: ["no quota API"] }),
];

const isoDay = (back: number) => {
	const d = new Date(NOW - back * DAY);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const activity: DailyActivityPoint[] = [0, 1, 2, 5, 9, 40, 120, 300].map((back, i) => ({
	day: isoDay(back),
	cost: i % 3 === 0 ? 0 : i * 3.7,
	requests: i * 11,
}));

type Options = Omit<UsageDashboardOptions, "terminalRows" | "now" | "onClose">;
const missing = [
	{ provider: "openai", label: "x@test" },
	{ provider: "zai", label: "z@test" },
];
const DASHBOARDS: Record<string, Partial<Options>> = {
	full: {
		refresh: async () => ({ reports: reports().slice(0, 2), unavailableAccounts: missing }),
		unavailableAccounts: missing,
	},
	loading: { loadActivity: () => new Promise(() => {}) },
	empty: { reports: [], loadActivity: async push => push([]) },
	failed: { loadActivity: () => Promise.reject(new Error(`database locked at ${process.env.HOME}/x.db.`)) },
	stale: {
		loadActivity: async push => {
			push(activity);
			throw new Error("busy");
		},
	},
	"refresh-null": { refresh: async () => null },
	"refresh-error": { refresh: () => Promise.reject(new Error("net\ndown")) },
};

const ALL_USAGE = new Set(USAGE_ITEMS);
const ROWS: Record<string, UsageRowProps> = {};
{
	const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({
		input,
		output,
		cacheRead,
		cacheWrite,
	});
	const stamp = new Date(2026, 0, 1, 18, 5, 9).getTime();
	ROWS["row-bare"] = { usage: usage(0, 0), items: ALL_USAGE };
	ROWS["row-fast"] = { usage: usage(100, 500), durationMs: 50, items: ALL_USAGE };
	ROWS["row-full"] = {
		usage: usage(123_456, 7_890, 12_000, 4_000),
		durationMs: 2000,
		ttftMs: 900,
		timestamp: stamp,
		turnElapsedMs: 6_200,
		items: ALL_USAGE,
	};
	ROWS["row-no-throughput"] = {
		usage: usage(1, 0, 5),
		durationMs: 2000,
		ttftMs: 0,
		timestamp: stamp,
		items: ALL_USAGE,
	};
	ROWS["row-elapsed-only"] = { usage: usage(10, 10), turnElapsedMs: 347.2838, items: ALL_USAGE };
}

const settle = () => Bun.sleep(1);

test("weekly reset estimates pool by account-days and exclude short windows", () => {
	const cards = buildProviderCards(
		[
			report("anthropic", "a@test", [
				limit("anthropic", "5h", "Claude", 0.1, "ok", undefined, {
					"30d": resetEstimate(0.5, 0.12, 2, 30),
				}),
				limit("anthropic", "7d", "Claude", 0.2, "ok", undefined, {
					"30d": resetEstimate(0.18, 0.12, 4, 30),
				}),
			]),
			report("anthropic", "b@test", [
				limit("anthropic", "5h", "Claude", 0.1, "ok", undefined, {
					"30d": resetEstimate(0.5, 0.12, 2, 30),
				}),
				limit("anthropic", "7d", "Claude", 0.2, "ok", undefined, {
					"30d": resetEstimate(0.09, 0.06, 2, 30),
				}),
			]),
			report("anthropic", "c@test", [
				limit("anthropic", "7d", "Claude", 0.2, "ok", undefined, {
					"7d": resetEstimate(0.05, 0, 0, 7),
				}),
			]),
		],
		NOW,
	);
	const windows = cards[0]!.windows;
	const fiveHour = windows.find(window => window.windowTag === "5h");
	const weekly = windows.find(window => window.windowTag === "7d");

	expect(fiveHour?.weekly).toBe(false);
	expect(fiveHour?.resetUsageByRange).toBeUndefined();
	expect(weekly?.weekly).toBe(true);
	expect(weekly?.resetUsageByRange?.["30d"]?.consumed).toBeCloseTo(8.1);
	expect(weekly?.resetUsageByRange?.["30d"]?.perDay).toBeCloseTo(0.135);
	expect(weekly?.resetUsageByRange?.["30d"]?.utilization).toBeCloseTo(0.945);
	expect(weekly?.resetUsageByRange?.["30d"]).toMatchObject({ unusedAtResets: 0.18, cycles: 6, days: 60 });
	expect(weekly?.resetUsageByRange?.["7d"]).toMatchObject({ cycles: 0, days: 7 });
	expect(formatResetUsageEstimate("7d", weekly?.resetUsageByRange?.["7d"], "account-day")).toContain(
		"5% weekly quota/day",
	);
	expect(formatResetUsageEstimate("30d", weekly?.resetUsageByRange?.["30d"], "account-day")).toBe(
		"30d est: account-day avg 14% weekly quota/day · 95% utilization · 18% total lost at resets · 6 cycles total",
	);
	expect(formatResetUsageEstimate("90d", weekly?.resetUsageByRange?.["90d"])).toBe("90d est: no history");
});

test("terminal overview keeps reset estimates readable at normal and compact widths", async () => {
	const model = new UsageDashboardModel({
		reports: [
			report("anthropic", "a@test", [
				limit("anthropic", "5h", "Claude short window", 0.2, "ok", 3_600_000, {
					"30d": resetEstimate(0.8, 0, 8, 30),
					"7d": resetEstimate(0.8, 0, 2, 7),
					"90d": resetEstimate(0.8, 0, 24, 90),
					"365d": resetEstimate(0.8, 0, 104, 365),
					all: resetEstimate(0.8, 0, 104, 365),
				}),
				limit("anthropic", "7d", "Claude weekly window", 0.1, "ok", undefined, {
					"7d": resetEstimate(0.18, 0.12, 1, 7),
					"30d": resetEstimate(0.18, 0.12, 4, 30),
					"90d": resetEstimate(0.15, 0.2, 12, 90),
					"365d": resetEstimate(0.2, 0.4, 52, 365),
					all: resetEstimate(0.1, 0.2, 60, 365),
				}),
			]),
			report("openai", "o@test", [limit("openai", "7d", "Weekly", 0.2, "ok")]),
		],
		renderDetail: () => "existing usage detail",
		loadActivity: async push => push([]),
		onClose: () => {},
		terminalRows: () => 24,
		now: () => NOW,
	});

	await model.loaded;
	const anthropic = model.cards.find(card => card.provider === "anthropic")!;
	expect(anthropic.windows.find(window => window.label === "Claude short window")?.weekly).toBe(false);
	expect(anthropic.windows.find(window => window.label === "Claude short window")?.resetUsageByRange).toBeUndefined();
	const detail = model.detailLines(44).join("\n");
	expect(detail).toContain("Reset history by account/window");
	expect(detail).toContain("a@test");
	expect(detail.replace(/\s+/g, " ")).toContain("30d est: no history");
	for (const line of detail.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(44);
	for (const columns of [80, 44]) {
		const terminal = createTestTerminal(() => ({ layer: <UsageDashboard model={model} /> }), {
			columns,
			rows: 24,
		});
		terminal.focus(terminal.surface.layer()[0]!);
		const rows = terminal.screen();
		const output = rows.join("\n");
		expect(output).toContain("Range (1-5): 7d [30d] 90d 365d all");
		expect(output).toContain("30d est: account-day avg 18%");
		expect(output).toContain("quota/day");
		expect(output).toContain("126%");
		expect(output).toContain("utilization");
		expect(output).toContain("12%");
		expect(output).toContain("total lost at");
		expect(output).toContain("resets");
		expect(output).toContain("4 cycles");
		expect(output).toContain("4 cycles total");
		expect(output).toContain("no history");
		for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(columns);
		if (columns === 44) {
			for (const [key, range, utilization, loss, cycles] of [
				["1", "7d", 126, 12, 1],
				["2", "30d", 126, 12, 4],
				["3", "90d", 105, 20, 12],
				["4", "365d", 140, 40, 52],
				["5", "all", 70, 20, 60],
			] as const) {
				terminal.focus(terminal.surface.layer()[0]!);
				terminal.press(key);
				expect(model.resetUsageRange).toBe(range);
				const selected = terminal.screen().join("\n");
				expect(selected).toContain(`${range} est:`);
				expect(selected).toContain(`${utilization}%`);
				expect(selected).toContain("utilization");
				expect(selected).toContain(`${loss}%`);
				expect(selected).toContain("total lost");
				expect(selected).toContain(`${cycles} cycle${cycles === 1 ? "" : "s"}`);
				expect(selected).toContain(`${cycles} cycle${cycles === 1 ? "" : "s"} total`);
			}
		}
		terminal.dispose();
	}
});

function mountRow(props: UsageRowProps): Mounted {
	return {
		view: () => <UsageRow {...props} />,
		// The recording described with its own clock both times (the steps' contexts never reached it).
		steps: { "hour12 true": () => {}, "hour12 false": () => {} },
	};
}

function mountDashboard(options: Partial<Options>): Mounted {
	const model = new UsageDashboardModel({
		reports: reports(),
		renderDetail: (width, data) => `Detail ${width} ${data.reports.length}\n${"row\n".repeat(40)}end`,
		loadActivity: async push => push(activity),
		onClose: () => {},
		terminalRows: () => 30,
		now: () => NOW,
		...options,
	});
	const emit = (event: Parameters<Driver["emit"]>[0]) => (driver: Driver) => void driver.emit(event);
	return {
		view: () => <UsageDashboard model={model} />,
		ready: settle(),
		steps: {
			settle,
			"tab native detail": emit({ type: "select", key: "head/tabs", item: "detail" }),
			"tab native overview": emit({ type: "activate", key: "tabs", item: "overview" }),
			refresh: async driver => {
				driver.emit({ type: "action", key: "head/refresh", act: "refresh", mods: [] });
				await settle();
			},
			"r key": async driver => {
				driver.press("r");
				await settle();
			},
			r: async driver => {
				driver.press("r");
				await settle();
			},
			"refresh fail": driver => driver.press("r"),
		},
	};
}

panelSuite({
	dir: "overlays/usage-dashboard",
	mount(caseName) {
		const row = ROWS[caseName];
		if (row) return mountRow(row);
		const options = DASHBOARDS[caseName];
		if (!options) throw new Error(`unknown case ${caseName}`);
		return mountDashboard(options);
	},
});
