import { describe, expect, test } from "bun:test";
import { privilegePreconditionError } from "../src/remote/privilege-authorization";

const normalInteractiveContext = () => ({
	platform: "linux",
	uid: 1000,
	stdinIsTTY: true,
	stdoutIsTTY: true,
	stderrIsTTY: true,
	environment: {},
});

describe("omp privilege preflight", () => {
	test("requires Linux, a normal user and an interactive local terminal", () => {
		expect(privilegePreconditionError({ ...normalInteractiveContext(), platform: "darwin" })).toContain("Linux");
		expect(privilegePreconditionError({ ...normalInteractiveContext(), uid: 0 })).toContain("not root");
		expect(privilegePreconditionError({ ...normalInteractiveContext(), stdinIsTTY: false })).toContain("interactive");
		expect(privilegePreconditionError({ ...normalInteractiveContext(), stdoutIsTTY: false })).toContain(
			"interactive",
		);
		expect(privilegePreconditionError({ ...normalInteractiveContext(), stderrIsTTY: false })).toContain(
			"interactive",
		);
	});

	test("rejects direct or inherited OMP agent session context", () => {
		expect(
			privilegePreconditionError({
				...normalInteractiveContext(),
				environment: { PI_SESSION_ID: "session-fixture" },
			}),
		).toContain("agent session");
		expect(
			privilegePreconditionError({
				...normalInteractiveContext(),
				environment: {},
				hasOmpAncestor: true,
			}),
		).toContain("agent session");
	});

	test("accepts only a local interactive non-root context outside an OMP agent", () => {
		expect(privilegePreconditionError(normalInteractiveContext())).toBeUndefined();
	});
});
