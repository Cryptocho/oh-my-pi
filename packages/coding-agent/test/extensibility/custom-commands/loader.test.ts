import { describe, expect, it } from "bun:test";
import { loadBuiltinCustomCommands } from "../../../src/extensibility/custom-commands/loader";

describe("bundled executable commands", () => {
	it("registers only the supported builtin commands", () => {
		const commands = loadBuiltinCustomCommands({ cwd: "." });
		expect(commands.map(({ command }) => command.name)).toEqual(["green", "review", "annotate"]);
		expect(commands.every(({ source }) => source === "bundled")).toBe(true);
		expect(
			commands.every(({ command }) => command.description.length > 0 && typeof command.execute === "function"),
		).toBe(true);
	});
});
