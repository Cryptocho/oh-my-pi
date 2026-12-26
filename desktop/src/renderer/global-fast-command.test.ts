import { describe, expect, it } from "bun:test";
import { buildCommandCatalog } from "./commands/catalog";
import { slashInput } from "./commands/command-search";
import { parseGlobalFastArgument } from "./global-fast-command";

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

describe("global fast in the shared composer", () => {
	for (const sessionKind of ["local", "remote"] as const) {
		it(`routes /globalfast to the ${sessionKind} command even without an RPC catalog`, () => {
			const catalog = buildCommandCatalog([], { sessionKind, connected: true });
			for (const [text, enabled] of [
				["/globalfast on", true],
				[" /GLOBALFAST off ", false],
				["/globalfast", undefined],
			] as const) {
				const input = slashInput(catalog, text);
				expect(input?.command?.name).toBe("globalfast");
				expect(input?.command?.disabled).toBeUndefined();
				expect(parseGlobalFastArgument(input?.args)).toBe(enabled);
			}
			expect(slashInput(catalog, "/globalfast-more on")).toMatchObject({ command: undefined });
			expect(slashInput(catalog, "/tmp/globalfast.ts")).toBeUndefined();
		});
	}

	it("never treats an unauthorized remote toggle as a regular message", () => {
		const catalog = buildCommandCatalog([], { sessionKind: "remote", connected: true, readOnly: true });
		expect(slashInput(catalog, "/globalfast off")?.command?.disabled).toBeTruthy();
	});
});
