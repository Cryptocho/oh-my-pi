/**
 * Video selectors: bare integers are frame indices, timestamp shapes are seek positions, and
 * `start-end` selects a clip. A bare `:90` stays a frame, never 90 seconds.
 */
import { describe, expect, it } from "bun:test";
import { parseVideoSelector, parseVideoTimestamp, splitVideoReadTarget } from "@oh-my-pi/pi-coding-agent/utils/video";

describe("video selectors", () => {
	it.each([
		["0", { kind: "frame", frame: 0 }],
		["412", { kind: "frame", frame: 412 }],
		["f7", { kind: "frame", frame: 7 }],
		["frame102", { kind: "frame", frame: 102 }],
		["90s", { kind: "time", seconds: 90, raw: "90s" }],
		["1h5m42s", { kind: "time", seconds: 3942, raw: "1h5m42s" }],
		["5m30s", { kind: "time", seconds: 330, raw: "5m30s" }],
		["01:23", { kind: "time", seconds: 83, raw: "01:23" }],
		["01:30", { kind: "time", seconds: 90, raw: "01:30" }],
		["1:02:03", { kind: "time", seconds: 3723, raw: "1:02:03" }],
		// Fractional seconds are a seek position, not a frame.
		["42.5", { kind: "time", seconds: 42.5, raw: "42.5" }],
		["90-95", { kind: "range", startSec: 90, endSec: 95, raw: "90-95" }],
		["0-5", { kind: "range", startSec: 0, endSec: 5, raw: "0-5" }],
		["1:30-1:35", { kind: "range", startSec: 90, endSec: 95, raw: "1:30-1:35" }],
		["1m30s-1m35s", { kind: "range", startSec: 90, endSec: 95, raw: "1m30s-1m35s" }],
		["1:35-1:30", null],
		["1:30-", null],
		["50-200-300", null],
		["raw", null],
		["img", null],
		[undefined, null],
	] as const)("parses selector %p", (selector, parsed) => {
		expect(parseVideoSelector(selector)).toEqual(parsed);
	});

	it.each([
		["5m", 300],
		["412", null],
		["abc", null],
	])("parses timestamp %p as %p seconds", (timestamp, seconds) => {
		expect(parseVideoTimestamp(timestamp)).toBe(seconds);
	});

	it.each([
		["clip.mp4:1h5m42s", { path: "clip.mp4", sel: "1h5m42s" }],
		["clip.mp4:412", { path: "clip.mp4", sel: "412" }],
		["demo.mp4:90-95", { path: "demo.mp4", sel: "90-95" }],
		["demo.mp4:1:30-1:35", { path: "demo.mp4", sel: "1:30-1:35" }],
		["notes.txt:12", null],
		["clip.mp4", null],
	])("splits read target %p", (target, split) => {
		expect(splitVideoReadTarget(target)).toEqual(split);
	});
});
