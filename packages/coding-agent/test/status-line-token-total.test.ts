import { describe, expect, it } from "bun:test";
import { effectiveStatusSettings, segmentView } from "../src/ui/status/segments";
import type { StatusLineSettings } from "../src/modes/view-model/status-line/types";
import { statusFacts, statusText } from "./helpers/session-status-line";

describe("aggregate token status-line segment", () => {
	it("replaces a complete legacy quartet in-place without changing the rest of a custom layout", () => {
		const settings: StatusLineSettings = {
			preset: "custom",
			leftSegments: ["model", "git"],
			rightSegments: [
				"session_name",
				"token_in",
				"token_out",
				"cache_read",
				"cache_write",
				"token_rate",
				"usage",
				"cost",
				"context_pct",
			],
		};

		expect(effectiveStatusSettings(settings).rightSegments).toEqual([
			"session_name",
			"token_total",
			"token_rate",
			"usage",
			"cost",
			"context_pct",
		]);
	});

	it("keeps deliberately partial legacy custom layouts intact", () => {
		const settings: StatusLineSettings = {
			preset: "custom",
			leftSegments: [],
			rightSegments: ["session_name", "cache_read", "cost"],
		};

		expect(effectiveStatusSettings(settings).rightSegments).toEqual(["session_name", "cache_read", "cost"]);
	});

	it("renders exactly the four visible counters once and excludes orchestration usage", () => {
		const facts = statusFacts({
			usage: {
				input: 100,
				output: 200,
				cacheRead: 300,
				cacheWrite: 400,
				orchestrationInput: 50,
				orchestrationOutput: 25,
				premiumRequests: 0,
				cost: 1,
			},
			tokensPerSecond: 24.5,
		});
		const settings: StatusLineSettings = {
			preset: "custom",
			leftSegments: [],
			rightSegments: ["token_in", "token_out", "cache_read", "cache_write", "token_rate", "cost"],
			separator: "none",
		};

		const output = statusText(settings, facts, 120);
		expect(output).toContain("1K");
		expect(output).not.toContain("100");
		expect(output).not.toContain("200");
		expect(output).not.toContain("300");
		expect(output).not.toContain("400");
		expect(output).not.toContain("1.07K");
		expect(output.match(/1K/g)).toHaveLength(1);
		expect(output).toContain("24.5");
	});

	it.each([
		[1_000, "1K"],
		[12_340, "12.34K"],
		[999_995, "1M"],
		[2_568_800_000, "2.57B"],
	])("formats %s tokens as %s", (total, expected) => {
		const facts = statusFacts({
			usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, premiumRequests: 0, cost: 0 },
		});
		const view = segmentView("token_total", facts, effectiveStatusSettings({ preset: "custom" }));

		expect(view?.icon).toBe("tokens");
		expect(view?.look.pieces.map(piece => ("t" in piece ? piece.t : "")).join("")).toBe(expected);
	});

	it("shows a nonzero partial cache-only count and hides an empty session", () => {
		const settings = effectiveStatusSettings({ preset: "custom" });
		const partial = statusFacts({
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 1_500, premiumRequests: 0, cost: 0 },
		});
		const empty = statusFacts();

		expect(
			segmentView("token_total", partial, settings)
				?.look.pieces.map(piece => ("t" in piece ? piece.t : ""))
				.join(""),
		).toBe("1.5K");
		expect(segmentView("token_total", empty, settings)).toBeNull();
	});

	it("uses the total in the full and nerd presets instead of separate counters", () => {
		for (const preset of ["full", "nerd"] as const) {
			const segments = effectiveStatusSettings({ preset }).rightSegments;
			expect(segments).toContain("token_total");
			expect(segments).not.toContain("token_in");
			expect(segments).not.toContain("token_out");
			expect(segments).not.toContain("cache_read");
			expect(segments).not.toContain("cache_write");
		}
	});
});
