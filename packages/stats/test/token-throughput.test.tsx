import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import type { TokenThroughput } from "@oh-my-pi/pi-utils/token-throughput";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ModelsRoute } from "../src/client/routes/ModelsRoute";
import type { ModelDashboardStats } from "../src/client/types";

type FetchInput = string | URL | Request;

const globals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

function installGlobal(name: string, value: unknown): void {
	globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
}

function throughput(input: number, output: number): TokenThroughput {
	return {
		sampledAt: Date.now(),
		windowSeconds: 10,
		inputTokensPerSecond: input,
		outputTokensPerSecond: output,
	};
}

function installDom() {
	const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
	let visibility: DocumentVisibilityState = "visible";
	Object.defineProperty(domWindow.document, "visibilityState", {
		configurable: true,
		get: () => visibility,
	});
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
	const container = domWindow.document.getElementById("root");
	if (!container) throw new Error("Expected test root");
	root = createRoot(container as unknown as Element);
	return {
		document: domWindow.document,
		setVisibility(next: DocumentVisibilityState) {
			visibility = next;
			domWindow.document.dispatchEvent(new domWindow.Event("visibilitychange"));
		},
	};
}

async function flushPromises() {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const [name, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	globals.clear();
});

describe("ModelsRoute token throughput", () => {
	it("pauses while hidden, refreshes immediately on return, and never overlaps requests", async () => {
		vi.useFakeTimers();
		const { document, setVisibility } = installDom();
		const emptyStats: ModelDashboardStats = { byModel: [], modelSeries: [], modelPerformanceSeries: [] };
		let throughputCalls = 0;
		let activeRequests = 0;
		let maxActiveRequests = 0;
		let cachePolicy: RequestCache | undefined;
		const pending: Array<(response: Response) => void> = [];
		const fetchStub = Object.assign(
			(input: FetchInput, init?: RequestInit) => {
				const url = new URL(input instanceof Request ? input.url : input.toString(), "http://stats.test");
				if (url.pathname === "/api/stats/throughput") {
					throughputCalls++;
					cachePolicy = init?.cache;
					activeRequests++;
					maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
					return new Promise<Response>(resolve => pending.push(resolve)).finally(() => {
						activeRequests--;
					});
				}
				return Promise.resolve(Response.json(emptyStats));
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);

		await act(async () => root?.render(<ModelsRoute active range="24h" />));
		expect(throughputCalls).toBe(1);
		expect(cachePolicy).toBe("no-store");
		setVisibility("hidden");
		setVisibility("visible");
		expect(throughputCalls).toBe(1);
		expect(maxActiveRequests).toBe(1);

		await act(async () => {
			pending[0](Response.json(throughput(12.4, 3.2)));
			await flushPromises();
		});
		expect(throughputCalls).toBe(2);
		expect(maxActiveRequests).toBe(1);
		expect(document.querySelector('[data-testid="token-throughput"]')?.textContent).toContain("STARTING");

		await act(async () => {
			pending[1](Response.json(throughput(12.4, 3.2)));
			await flushPromises();
		});
		expect(document.querySelector('[data-testid="token-throughput"]')?.textContent).toContain("10s ROLLING");
		expect(document.querySelector('[data-testid="throughput-input"]')?.textContent).toContain("12.4");
		expect(document.querySelector('[data-testid="throughput-output"]')?.textContent).toContain("3.2");

		await act(async () => {
			vi.advanceTimersByTime(1_000);
			await flushPromises();
		});
		expect(throughputCalls).toBe(3);
		await act(async () => {
			pending[2](Response.json(throughput(15.1, 4.7)));
			await flushPromises();
		});
		const summary = document.querySelector('[data-testid="token-throughput"]');
		expect(summary?.textContent).toContain("10s ROLLING");
		expect(summary?.querySelector('[data-testid="throughput-input"]')?.textContent).toContain("15.1");
		expect(summary?.querySelector('[data-testid="throughput-output"]')?.textContent).toContain("4.7");
		expect(summary?.querySelectorAll(".models-gauge-dial")).toHaveLength(2);
		expect(summary?.querySelectorAll(".models-gauge-fill")).toHaveLength(2);
		expect(summary?.querySelectorAll(".models-gauge-needle")).toHaveLength(2);
		expect(summary?.querySelector('[data-testid="throughput-input"]')?.getAttribute("data-animate")).toBe("true");
		expect(summary?.querySelector('[data-testid="throughput-input"] .models-gauge-peak')?.textContent).toContain(
			"PEAK",
		);
		expect(summary?.querySelector(".models-gauge-number")?.textContent).toBe("15.1");

		await act(async () => root?.render(<ModelsRoute active={false} range="24h" />));
		await act(async () => {
			vi.advanceTimersByTime(2_000);
			await flushPromises();
		});
		expect(throughputCalls).toBe(3);
	});

	it("shows reconnecting after a failed sample and resumes on its next poll", async () => {
		vi.useFakeTimers();
		const { document } = installDom();
		const emptyStats: ModelDashboardStats = { byModel: [], modelSeries: [], modelPerformanceSeries: [] };
		let throughputCalls = 0;
		const fetchStub = Object.assign(
			(input: FetchInput) => {
				const url = new URL(input instanceof Request ? input.url : input.toString(), "http://stats.test");
				if (url.pathname === "/api/stats/throughput") {
					throughputCalls++;
					return throughputCalls === 1
						? Promise.reject(new Error("offline"))
						: Promise.resolve(Response.json(throughput(1_250_000, 42)));
				}
				return Promise.resolve(Response.json(emptyStats));
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);

		await act(async () => root?.render(<ModelsRoute active range="24h" />));
		expect(document.querySelector('[data-testid="token-throughput"]')?.getAttribute("data-status")).toBe(
			"reconnecting",
		);
		await act(async () => {
			vi.advanceTimersByTime(1_000);
			await flushPromises();
		});
		expect(throughputCalls).toBe(2);
		expect(document.querySelector('[data-testid="token-throughput"]')?.getAttribute("data-status")).toBe("live");
		expect(document.querySelector('[data-testid="throughput-input"]')?.getAttribute("data-animate")).toBe("false");
		expect(document.querySelector('[data-testid="throughput-input"]')?.textContent).toContain("1.3M");
		expect(document.querySelectorAll('[data-testid="throughput-input"] .models-gauge-scale')[1]?.textContent).toBe(
			"2M",
		);
		const fill = document.querySelector('[data-testid="throughput-input"] .models-gauge-fill');
		const dashArray = fill?.getAttribute("stroke-dasharray")?.split(" ").map(Number);
		expect(dashArray).toHaveLength(2);
		expect(dashArray?.[0]! / dashArray?.[1]!).toBeCloseTo(1_250_000 / 2_000_000, 3);
		expect(
			(document.querySelector('[data-testid="throughput-input"] .models-gauge-needle') as unknown as SVGElement)
				?.style.transform,
		).toBe("rotate(393.75deg)");
	});

	it("aborts and disposes its in-flight poll when the route unmounts", async () => {
		vi.useFakeTimers();
		installDom();
		const emptyStats: ModelDashboardStats = { byModel: [], modelSeries: [], modelPerformanceSeries: [] };
		let throughputCalls = 0;
		let requestSignal: AbortSignal | undefined;
		let resolveRequest: ((response: Response) => void) | undefined;
		const fetchStub = Object.assign(
			(input: FetchInput, init?: RequestInit) => {
				const url = new URL(input instanceof Request ? input.url : input.toString(), "http://stats.test");
				if (url.pathname === "/api/stats/throughput") {
					throughputCalls++;
					requestSignal = init?.signal as AbortSignal | undefined;
					return new Promise<Response>(resolve => {
						resolveRequest = resolve;
					});
				}
				return Promise.resolve(Response.json(emptyStats));
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);

		await act(async () => root?.render(<ModelsRoute active range="24h" />));
		expect(throughputCalls).toBe(1);
		await act(async () => root?.unmount());
		root = null;
		expect(requestSignal?.aborted).toBe(true);
		await act(async () => {
			resolveRequest?.(Response.json(throughput(7, 2)));
			await flushPromises();
			vi.advanceTimersByTime(2_000);
			await flushPromises();
		});
		expect(throughputCalls).toBe(1);
	});
});
