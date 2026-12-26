import { describe, expect, it } from "bun:test";
import { ToolAbortError, throwIfAborted } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { clampTimeout, TOOL_TIMEOUTS } from "@oh-my-pi/pi-coding-agent/tools/tool-timeouts";
import { postmortem } from "@oh-my-pi/pi-utils";

const { bash } = TOOL_TIMEOUTS;

describe("clampTimeout (bash)", () => {
	it.each([
		["the per-tool default without a raw value", undefined, undefined, bash.default],
		["the per-tool min", 0.1, undefined, bash.min],
		["the per-tool max", 999_999, undefined, bash.max],
		// #6294: omitting the raw timeout used the 300s bash default and bypassed tools.maxTimeout.
		["maxTimeout on the default path (#6294)", undefined, 30, 30],
		["maxTimeout over an explicit value", 600, 30, 30],
		["an explicit value below maxTimeout", 10, 30, 10],
		["no global cap for maxTimeout <= 0", undefined, 0, bash.default],
		["the per-tool min over a lower maxTimeout", undefined, 0.1, bash.min],
	] as const)("applies %s", (_label, raw, maxTimeout, expected) => {
		expect(clampTimeout("bash", raw, maxTimeout)).toBe(expected);
	});
});

it("throwIfAborted wraps foreign abort reasons as ToolAbortError while preserving marked cause chains", async () => {
	const reason = postmortem.markExpectedCleanupError(new Error("browser run ended"));
	const caught: unknown = await Promise.try(() => throwIfAborted(AbortSignal.abort(reason))).catch(error => error);
	expect(caught).toBeInstanceOf(ToolAbortError);
	expect((caught as Error).cause).toBe(reason);
	expect(postmortem.isExpectedCleanupError(caught)).toBe(true);
});
