import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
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

describe("ModelsRoute rolling token query", () => {
	it("always uses the trailing 7d dataset as the daily-average source", async () => {
		const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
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

		const requestedRanges: string[] = [];
		const emptyStats: ModelDashboardStats = { byModel: [], modelSeries: [], modelPerformanceSeries: [] };
		const fetchStub = Object.assign(
			async (input: FetchInput) => {
				const url = input instanceof Request ? input.url : input.toString();
				requestedRanges.push(new URL(url, "http://localhost").searchParams.get("range") ?? "");
				return Response.json(emptyStats);
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);

		const container = domWindow.document.getElementById("root");
		if (!container) throw new Error("Expected test root");
		root = createRoot(container as unknown as Element);
		await act(async () => root?.render(<ModelsRoute active range="1h" />));
		expect(requestedRanges.toSorted()).toEqual(["1h", "7d"]);

		await act(async () => root?.render(<ModelsRoute active range="7d" />));
		expect(requestedRanges.toSorted()).toEqual(["1h", "7d"]);

		await act(async () => root?.render(<ModelsRoute active range="all" />));
		expect(requestedRanges.toSorted()).toEqual(["1h", "7d", "all"]);
	});
});
