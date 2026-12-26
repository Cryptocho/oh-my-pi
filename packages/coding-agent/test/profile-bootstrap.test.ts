import { describe, expect, it } from "bun:test";
import { parseArgs } from "../src/cli/args";
import { PROFILE_BOOTSTRAP_BOUNDARY_ARG } from "../src/cli/flag-tables";
import { extractProfileFlags } from "../src/cli/profile-bootstrap";

describe("extractProfileFlags", () => {
	const profile = ["--profile", "work"];
	const alias = ["--alias", "omp-work"];
	const end = ["--", ...profile, ...alias];

	it.each<[string, string[], string[], string?, string?]>([
		["separate profile value", profile, [], "work"],
		["inline profile value", ["foo", "--profile=work", "bar"], ["foo", "bar"], "work"],
		["literal string flag value", ["--system-prompt", ...profile], ["--system-prompt", ...profile]],
		["after a string flag value", ["--system-prompt", "hello", ...profile], ["--system-prompt", "hello"], "work"],
		["after end-of-options", end, end],
		["after a subcommand", ["grep", ...profile], ["grep", ...profile]],
		["before a subcommand", [...profile, "grep", ...profile], ["grep", ...profile], "work"],
		["explicit launch", ["launch", ...profile, ...alias], ["launch"], "work", "omp-work"],
		["explicit ACP", ["acp", ...profile], ["acp"], "work"],
		["subcommand-like text", ["launch", "grep", ...profile], ["launch", "grep"], "work"],
		["positional launch text", ["hello", "grep", ...profile], ["hello", "grep"], "work"],
		["implicit launch flag", ["--model", "opus", "grep", ...profile], ["--model", "opus", "grep"], "work"],
		["subcommand-like profile name", ["--profile", "config", "later"], ["later"], "config"],
		["unknown flag with a positional successor", ["--future", "config", ...profile], ["--future", "config"], "work"],
		["flag-looking unknown successor", ["--future", ...profile], ["--future"], "work"],
		["alias after an unknown flag", ["--future", ...alias], ["--future"], undefined, "omp-work"],
		["end-of-options after an unknown flag", ["--future", ...end], ["--future", ...end]],
		["inline unknown option", ["--future=x", ...profile], ["--future=x"], "work"],
	])("handles %s", (_case, input, argv, profile = undefined, aliasName = undefined) => {
		expect(extractProfileFlags(input)).toEqual({ argv, profile, aliasName });
	});

	it.each<[string[], string?]>([
		[["--resume", "id"], "id"],
		[["--resume"]],
		[["--resume", ""]],
		[["--session=/s.jsonl"], "/s.jsonl"],
		// A later bare flag opens the picker, as in args.ts; a bare --restore keeps the session.
		[["--session", "/s.jsonl", "--resume"]],
		[["--session", "/s.jsonl", "--restore"], "/s.jsonl"],
		[["--list-models", "@models.txt"]],
	])("preserves optional-value arguments before a profile (%j)", (argv, resume = undefined) =>
		expect(extractProfileFlags([...argv, ...profile])).toEqual({
			argv,
			profile: "work",
			aliasName: undefined,
			resume,
		}),
	);

	it.each(["--print", "-p"])("recognizes value-less launch flag %s", flag => {
		expect(extractProfileFlags([flag, ...profile])).toEqual({ argv: [flag], profile: "work", aliasName: undefined });
	});

	it.each([
		["--profile", "--profile requires a profile name"],
		["--alias", "--alias requires a command name"],
	])("rejects a missing value for %s", (flag, error) => {
		for (const input of [[flag], [flag, "--version"], [`${flag}=`]]) {
			expect(() => extractProfileFlags(input)).toThrow(error);
		}
	});

	it.each(["resume", "plan", "some-future-flag"])("preserves the prompt boundary after --%s", name => {
		const flag = `--${name}`;
		const extracted = extractProfileFlags([flag, ...profile, "follow up"]);
		const expectedArgv =
			name === "some-future-flag" ? [flag, "follow up"] : [flag, PROFILE_BOOTSTRAP_BOUNDARY_ARG, "follow up"];
		expect(extracted).toEqual({
			argv: expectedArgv,
			profile: "work",
			aliasName: undefined,
		});
		const parsed = parseArgs(extracted.argv);
		expect(parsed.messages).toEqual(["follow up"]);
		expect(parsed.unrecognizedFlags).toEqual(name === "some-future-flag" ? [flag] : []);
		if (name === "resume") expect(parsed.resume).toBe(true);
		if (name === "plan") expect(parsed.plan).toBeUndefined();
	});
});
