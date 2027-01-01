import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelCycleTrack } from "../src/ui/dock";
import { renderRows } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode model-cycle track", () => {
	const h = useModeHarness();
	afterEach(() => vi.useRealTimers());

	/** The model-cycle track above the prompt. */
	const renderCycle = () => renderRows(() => ModelCycleTrack({ model: h.mode.hud.modelCycle })).join("\n");

	it("rebuilds in its anchored container, never the scrollback, and clears after lingering", () => {
		vi.useFakeTimers();
		const before = h.mode.shell.transcript.blocks().length;
		h.mode.showModelCycleTrack([{ label: "track-one" }], 0);
		h.mode.showModelCycleTrack([{ label: "track-two" }], 0);

		const rendered = renderCycle();
		expect(rendered).not.toContain("track-one");
		expect(rendered.split("track-two")).toHaveLength(2);
		// Back-to-back appends to the scrollback used to stack duplicates.
		expect(h.mode.shell.transcript.blocks().length).toBe(before);

		vi.advanceTimersByTime(1000);
		expect(renderCycle()).toContain("track-two");
		vi.advanceTimersByTime(5000);
		expect(renderCycle()).not.toContain("track-two");
	});
});
