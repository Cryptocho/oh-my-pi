import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import { RunOutput } from "@oh-my-pi/pi-coding-agent/tools/browser/run-output";
import { WebKitTab } from "@oh-my-pi/pi-coding-agent/tools/browser/webkit/tab";
import { WebKitProtocolClient } from "@oh-my-pi/pi-coding-agent/tools/browser/webkit/wire";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { fakeWebKitClient, type FakeHost, startFakeHost } from "./browser-protocol-fake-host";

let daemon: FakeHost | undefined;
let client: WebKitProtocolClient | undefined;

afterEach(async () => {
	client?.close();
	await daemon?.close();
});

/** A tab on a fake WebKit host that answers every op, so only argument handling can fail a call; returns its wheel steps. */
async function openTab(): Promise<{ tab: WebKitTab; wheels: () => Array<Record<string, unknown>> }> {
	const fake = await startFakeHost(op => {
		// The viewport centre a page scroll wheels over comes from the kit's `geometry` read.
		if (op.op === "eval" && Array.isArray(op.args) && op.args[0] === "geometry") {
			return { ok: { value: { value: { innerWidth: 800, innerHeight: 600 } } } };
		}
		return { ok: {} };
	});
	daemon = fake;
	client = fakeWebKitClient(fake.socketPath);
	const tab = new WebKitTab({
		client,
		block: 7,
		name: "main",
		viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
	});
	tab.setRunContext({
		timeoutMs: 5_000,
		deadline: Date.now() + 5_000,
		signal: new AbortController().signal,
		session: { cwd: os.tmpdir() },
		output: new RunOutput(),
		screenshots: [],
	});
	const wheels = () =>
		fake.requests.flatMap(({ op }) =>
			Array.isArray(op.events)
				? op.events.filter((event): event is Record<string, unknown> => isRecord(event) && event.type === "wheel")
				: [],
		);
	return { tab, wheels };
}

describe("tab.scroll() argument guard", () => {
	// Issue #19161: `{direction, amount}` carries no delta key, so it read as (0, 0) and silently scrolled nothing.
	it.each([
		["down", "tab.scroll(0, 600)"],
		["up", "tab.scroll(0, -600)"],
		["left", "tab.scroll(-600, 0)"],
		["right", "tab.scroll(600, 0)"],
	])("rejects {direction: %p, amount} and names %p", async (direction, suggestion) => {
		const { tab, wheels } = await openTab();
		const failure = String(await tab.scroll({ direction, amount: 600 }).catch((error: unknown) => error));
		expect(failure).toContain("tab.scroll() takes pixel deltas as numbers: (dx, dy) or ({x, y})");
		expect(failure).toContain(suggestion);
		expect(wheels()).toEqual([]);
	});

	it("keeps scrolling for the documented delta shapes", async () => {
		const { tab, wheels } = await openTab();
		await tab.scroll(0, 600);
		await tab.scroll({ y: 300 });
		expect(wheels().map(wheel => [wheel.dx, wheel.dy])).toEqual([
			[0, 600],
			[0, 300],
		]);
	});
});
