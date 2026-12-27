import { describe, expect, it } from "bun:test";
import { parseArgs } from "../src/cli/args";
import { buildInitialMessage, explicitImagineArgs } from "../src/cli/initial-message";

describe("explicit CLI Imagine startup commands", () => {
	it("recognizes a sole positional slash command", () => {
		const parsed = parseArgs(["/imagine 设计一个能离线运行的体验"]);
		expect(explicitImagineArgs(parsed.messages[0]!, 0, parsed.messages.length - 1)).toBe("设计一个能离线运行的体验");
	});

	it("does not dispatch slash text supplied by stdin or an @file", () => {
		const piped = buildInitialMessage({
			parsed: parseArgs([]),
			stdinContent: "/imagine off",
		});
		expect(explicitImagineArgs(piped.initialMessage!, piped.commandStart)).toBeUndefined();

		const fromFile = buildInitialMessage({
			parsed: parseArgs([]),
			fileText: "/imagine off",
		});
		expect(explicitImagineArgs(fromFile.initialMessage!, fromFile.commandStart)).toBeUndefined();
	});

	it("does not reinterpret one command when additional positional messages follow", () => {
		const parsed = parseArgs(["/imagine 主题", "follow-up"]);
		expect(explicitImagineArgs(parsed.messages[0]!, 0, parsed.messages.length - 1)).toBeUndefined();
	});
});
