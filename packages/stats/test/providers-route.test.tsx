import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ProvidersRoute } from "../src/client/routes/ProvidersRoute";
import type { CodexFullRateStats, ProviderDashboardStats, ProviderWeeklyValueStats } from "../src/client/types";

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
