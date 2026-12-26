import { describe, expect, it } from "bun:test";
import { globalFastCommandArgs, parseGlobalFastArgument } from "./global-fast-command";

describe("parseGlobalFastArgument", () => {
	it("uses toggle for an empty argument or toggle", () => {
		expect(parseGlobalFastArgument()).toBeUndefined();
		expect(parseGlobalFastArgument(" ")).toBeUndefined();
		expect(parseGlobalFastArgument("Toggle")).toBeUndefined();
	});

	it("parses explicit enabled and disabled states", () => {
		expect(parseGlobalFastArgument("on")).toBe(true);
		expect(parseGlobalFastArgument(" OFF ")).toBe(false);
	});

	it("rejects unsupported arguments", () => {
		expect(() => parseGlobalFastArgument("fast")).toThrow("用法：/globalfast [on|off|toggle]");
		expect(() => parseGlobalFastArgument("on now")).toThrow("用法：/globalfast [on|off|toggle]");
	});
});

describe("globalFastCommandArgs", () => {
	it("matches only the exact slash command and preserves its argument", () => {
		expect(globalFastCommandArgs("/globalfast")).toBe("");
		expect(globalFastCommandArgs(" /GLOBALFAST off ")).toBe("off");
		expect(globalFastCommandArgs("/fast on")).toBeNull();
		expect(globalFastCommandArgs("/globalfast-more")).toBeNull();
	});
});
