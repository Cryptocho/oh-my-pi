import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ProvidersRoute } from "../src/client/routes/ProvidersRoute";
import type {
	CodexFullRateStats,
	ProviderDashboardStats,
	ProviderWeeklyValueStats,
	ProviderWindowStats,
	UsageWindowSeries,
} from "../src/client/types";

type FetchInput = string | URL | Request;
const globals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

function installGlobal(name: string, value: unknown): void {
	globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
}

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	vi.restoreAllMocks();
	for (const [name, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	globals.clear();
});

describe("ProvidersRoute", () => {
	it("persists multi-provider selection and shows real local usage for each selected provider", async () => {
		const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
		const stored = new Map<string, string>();
		Object.defineProperty(domWindow, "localStorage", {
			value: {
				getItem: (key: string) => stored.get(key) ?? null,
				setItem: (key: string, value: string) => stored.set(key, value),
			},
		});
		stored.set("omp.stats.providers.selected.v1", JSON.stringify(["openai-codex", "openai", "google"]));
		installGlobal("window", domWindow);
		installGlobal("document", domWindow.document);
		installGlobal("navigator", domWindow.navigator);
		installGlobal("Node", domWindow.Node);
		installGlobal("Element", domWindow.Element);
		installGlobal("HTMLElement", domWindow.HTMLElement);
		installGlobal("HTMLIFrameElement", domWindow.HTMLIFrameElement);
		installGlobal("SVGElement", domWindow.SVGElement);
		installGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

		const weekly: ProviderWeeklyValueStats = {
			provider: "openai-codex",
			status: "missing",
			usedFraction: null,
			windowStart: null,
			resetsAt: null,
			snapshotAt: null,
			apiEquivalentSpent: null,
			apiEquivalentSpentAtSnapshot: null,
			spendAsOf: null,
			estimatedRemaining: null,
			unpricedRequests: 0,
			unpricedRequestsAtSnapshot: null,
		};
		const fullRate: CodexFullRateStats = {
			status: "available",
			windowStart: Date.now() - 24 * 60 * 60_000,
			windowEnd: Date.now(),
			points: [
				{
					hourStart: Math.floor((Date.now() - 60 * 60_000) / 1000),
					hourEnd: Math.floor(Date.now() / 1000),
					fullRate: 83,
					localRequests: 2,
				},
			],
			totalRequests: 2,
			matchedRequests: 2,
			averageFullRate: 83,
		};
		const providerStats: ProviderDashboardStats = {
			providers: [
				{
					provider: "openai",
					totalRequests: 3,
					failedRequests: 0,
					models: 1,
					totalInputTokens: 700,
					totalOutputTokens: 300,
					totalCacheReadTokens: 0,
					totalCacheWriteTokens: 0,
					totalTokens: 1000,
					totalCost: 0.025,
					unpricedRequests: 0,
					totalPremiumRequests: 0,
					totalAiuNano: null,
					avgTokensPerSecond: 12,
				},
			],
			hourly: [],
			series: [
				{
					timestamp: Date.now() - 30 * 60_000,
					provider: "openai",
					totalTokens: 1000,
					cost: 0.025,
					unpricedRequests: 0,
					requests: 3,
				},
			],
		};
		const windowSeriesByProvider: Record<string, UsageWindowSeries[]> = {
			"openai-codex": [
				{
					provider: "openai-codex",
					accountKey: "codex-account",
					accountLabel: "codex@example.com",
					windowKey: "codex-week",
					windowLabel: "Weekly limit",
					points: [
						{
							timestamp: Date.now() - 3 * 60 * 60_000,
							usedFraction: 0.2,
							exhausted: false,
							resetsAt: Date.now() + 4 * 24 * 60 * 60_000,
						},
						{
							timestamp: Date.now() - 2 * 60 * 60_000,
							usedFraction: 0.24,
							exhausted: false,
							resetsAt: Date.now() + 4 * 24 * 60 * 60_000,
						},
						{
							timestamp: Date.now() - 60 * 60_000,
							usedFraction: 0.27,
							exhausted: false,
							resetsAt: Date.now() + 4 * 24 * 60 * 60_000,
						},
					],
					weeklyQuota: true,
					resetUsage: {
						consumed: 3.78,
						perDay: 0.18,
						utilization: 1.26,
						unusedAtResets: 0.12,
						cycles: 3,
						days: 30,
					},
				},
				{
					provider: "openai-codex",
					accountKey: "codex-short-account",
					accountLabel: "short@example.com",
					windowKey: "codex-5h",
					windowLabel: "5-hour limit",
					points: [],
					resetUsage: { consumed: 5, perDay: 0.7, utilization: 1.4, unusedAtResets: 0, cycles: 6, days: 7 },
				},
				{
					provider: "openai-codex",
					accountKey: "codex-team-account",
					accountLabel: "team@example.com",
					windowKey: "codex-week-team",
					windowLabel: "Weekly limit",
					points: [],
					weeklyQuota: true,
					resetUsage: { consumed: 0, perDay: 0, utilization: 0, unusedAtResets: 0, cycles: 1, days: 7 },
				},
			],
			openai: [
				{
					provider: "openai",
					accountKey: "openai-account",
					accountLabel: "openai@example.com",
					windowKey: "openai-week",
					windowLabel: "Weekly limit",
					points: [],
					weeklyQuota: true,
				},
			],
			google: [
				{
					provider: "google",
					accountKey: "google-account",
					accountLabel: "google@example.com",
					windowKey: "google-week",
					windowLabel: "Weekly limit",
					points: [],
					weeklyQuota: true,
				},
			],
		};
		const fetches: string[] = [];
		const fetchStub = Object.assign(
			async (input: FetchInput) => {
				const url = input instanceof Request ? input.url : input.toString();
				fetches.push(url);
				if (url.includes("/api/stats/provider-roster")) {
					return Response.json({
						providers: [
							{ provider: "openai-codex", label: "OpenAI Codex" },
							{ provider: "openai", label: "OpenAI API" },
							{ provider: "google", label: "Google AI" },
						],
					});
				}
				if (url.includes("/api/stats/provider-weekly-value")) return Response.json(weekly);
				if (url.includes("/api/stats/codex-full-rate")) return Response.json(fullRate);
				if (url.includes("/api/stats/providers")) return Response.json(providerStats);
				if (url.includes("/api/stats/provider-windows")) {
					const params = new URL(url, "http://localhost").searchParams;
					const provider = params.get("provider") ?? "";
					if (params.get("range") === "7d") throw new Error("7-day quota history unavailable");
					const usageSeries = params.get("range") === "365d" ? [] : (windowSeriesByProvider[provider] ?? []);
					const windows: ProviderWindowStats = {
						windowInsights: [],
						usageSeries,
					};
					return Response.json(windows);
				}
				throw new Error(`Unexpected URL: ${url}`);
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);

		const container = domWindow.document.getElementById("root");
		if (!container) throw new Error("Expected test root");
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(<ProvidersRoute active />);
			await Bun.sleep(10);
		});

		expect(container.textContent).toContain("Codex full-rate · rolling 24h");
		expect(container.textContent).toContain("83.0%");
		expect(
			container.querySelector<HTMLAnchorElement>('a[href="https://modeldial.com/status"]')?.getAttribute("target"),
		).toBe("_blank");
		const chooser = container.querySelector<HTMLButtonElement>('button[aria-label="Choose providers"]');
		expect(chooser).not.toBeNull();
		await act(async () => chooser?.click());

		const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
		expect(boxes.map(box => box.checked)).toEqual([true, true, true]);

		expect(container.textContent).toContain("OpenAI API");
		expect(container.textContent).toContain("Requests");
		expect(container.textContent).toContain("Tokens");
		expect(container.textContent).toContain("$0.03");
		expect(container.textContent).toContain("No provider usage in the last 24 hours");
		expect(fetches.some(url => url.includes("/api/stats/providers?range=24h"))).toBe(true);
		expect(fetches).toContain("/api/stats/provider-windows?range=30d&provider=openai-codex");
		expect(fetches).toContain("/api/stats/provider-windows?range=30d&provider=openai");
		expect(fetches).toContain("/api/stats/provider-windows?range=30d&provider=google");
		expect(container.textContent).toContain("Weekly quota reset-cycle estimates · last 30 days");
		expect(container.textContent).not.toContain("5-hour limit");
		expect(container.textContent).toContain("codex@example.com");
		expect(container.textContent).toContain("Average daily quota consumption");
		expect(container.textContent).toContain("18.0%");
		expect(container.textContent).toContain("Unused at resets");
		expect(container.textContent).toContain("12.0%");
		expect(container.textContent).toContain("Completed cycles");
		expect(container.textContent).toContain("3");
		expect(container.textContent).toContain("Hourly quota consumption · last 30 days");
		expect(container.textContent).toContain(
			"Each bar is the increase in weekly quota used since the previous nearby snapshot.",
		);
		expect(container.textContent).toContain("Weekly limit");
		expect(container.textContent).toContain("team@example.com");
		expect(container.textContent).toContain("No consecutive hourly quota snapshots");
		expect(container.textContent).toContain("observed quota resets");
		expect(container.textContent).toContain(
			"Not enough weekly quota history to estimate usage for the last 30 days.",
		);
		const rangeButtons = [
			...container.querySelectorAll<HTMLButtonElement>(
				'[role="radiogroup"][aria-label="Reset-cycle history range"] button',
			),
		];
		expect(rangeButtons.map(button => button.textContent)).toEqual(["7d", "30d", "90d", "365d", "All"]);
		expect(rangeButtons.find(button => button.textContent === "30d")?.getAttribute("aria-checked")).toBe("true");
		await act(async () => {
			rangeButtons.find(button => button.textContent === "7d")?.click();
			await Bun.sleep(10);
		});
		expect(fetches).toContain("/api/stats/provider-windows?range=7d&provider=openai-codex");
		expect(container.textContent).toContain("Weekly quota reset-cycle estimates · last 7 days");
		expect(container.textContent).toContain("7-day quota history unavailable");
		expect(container.textContent).not.toContain("126.0%");
		expect(container.textContent).not.toContain("18.0%");
		await act(async () => {
			rangeButtons.find(button => button.textContent === "365d")?.click();
			await Bun.sleep(10);
		});
		expect(fetches).toContain("/api/stats/provider-windows?range=365d&provider=openai-codex");
		expect(container.textContent).toContain("Weekly quota reset-cycle estimates · last year");
		expect(container.textContent).toContain("No weekly quota history found for the last year.");
		expect(container.textContent).toContain("Codex full-rate · rolling 24h");
		expect(container.textContent).toContain("No provider usage in the last 24 hours");
		await act(async () => {
			rangeButtons.find(button => button.textContent === "All")?.click();
			await Bun.sleep(10);
		});
		expect(fetches).toContain("/api/stats/provider-windows?range=all&provider=openai-codex");
		expect(container.textContent).toContain("Weekly quota reset-cycle estimates · all recorded history");
		expect(stored.get("omp.stats.providers.selected.v1")).toBe(JSON.stringify(["openai-codex", "openai", "google"]));

		await act(async () => root?.unmount());
		root = createRoot(container as unknown as Element);
		stored.delete("omp.stats.providers.selected.v1");
		await act(async () => root?.render(<ProvidersRoute active />));
		expect(container.textContent).toContain("Codex full-rate · rolling 24h");
		expect(container.textContent).not.toContain("OpenAI API");
		await act(async () =>
			container.querySelector<HTMLButtonElement>('button[aria-label="Choose providers"]')?.click(),
		);
		const defaultBoxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
		expect(defaultBoxes.map(box => box.checked)).toEqual([true, false, false]);
	});
});
