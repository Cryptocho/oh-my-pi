import { describe, expect, it } from "bun:test";
import { parseArgs, reportUnrecognizedFlags } from "@oh-my-pi/pi-coding-agent/cli/args";

describe("parseArgs — unrecognized flag tracking (#2459)", () => {
	it.each([
		["bare unknown flag", ["--list-models"], ["--list-models"], []],
		["inline value must not leak", ["--list-models=verbose", "hello"], ["--list-models"], ["hello"]],
		["unknown short flag", ["-x", "msg"], ["-x"], ["msg"]],
		["stdin marker", ["-"], [], ["-"]],
	] as const)("%s", (_name, argv, unrecognizedFlags, messages) => {
		expect(parseArgs([...argv])).toMatchObject({ unrecognizedFlags, messages });
	});

	it("does not bind a flag typo's value to a model", () => {
		const parsed = parseArgs(["--modle", "opus", "hi"]);
		expect(parsed).toMatchObject({ unrecognizedFlags: ["--modle"], messages: ["opus", "hi"] });
		expect(parsed.model).toBeUndefined();
	});

	it("treats the removed extension flag as unknown instead of consuming its path", () => {
		expect(parseArgs(["--extension", "./ext.ts", "--print", "hello"])).toMatchObject({
			unrecognizedFlags: ["--extension"],
			print: true,
			messages: ["./ext.ts", "hello"],
		});
	});

	it("recognizes built-ins but treats tokens after -- as literal positionals (#2461)", () => {
		expect(parseArgs(["-p", "--model", "opus", "--", "--explain-this", "-x", "@notes.md", "plain"])).toMatchObject({
			print: true,
			model: "opus",
			unrecognizedFlags: [],
			fileArgs: [],
			messages: ["--explain-this", "-x", "@notes.md", "plain"],
		});
	});
});

describe("reportUnrecognizedFlags — stderr error surface", () => {
	it.each([
		[[], undefined],
		[["--list-models"], "Error: unknown flag: --list-models"],
		[["--foo", "--bar"], "Error: unknown flags: --foo, --bar"],
	] as const)("reports %j", (flags, diagnostic) => {
		let text = "";
		const reported = reportUnrecognizedFlags({ unrecognizedFlags: [...flags] }, chunk => {
			text += chunk;
		});
		expect(reported).toBe(diagnostic !== undefined);
		if (diagnostic === undefined) expect(text).toBe("");
		else {
			expect(text).toContain(diagnostic);
			expect(text).toContain("--help");
		}
	});
});
