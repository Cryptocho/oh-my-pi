import { describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
	authorizeLocalPrivilege,
	OMP_PRIVILEGE_POLKIT_ACTION,
	privilegePreconditionError,
} from "../src/remote/privilege-authorization";

const normalInteractiveContext = () => ({
	platform: "linux",
	uid: 1000,
	stdinIsTTY: true,
	stdoutIsTTY: true,
	stderrIsTTY: true,
	environment: {},
});

function mockMissingPolicyError(sourceFileExists: boolean): { error: unknown; commands: string[][] } {
	const ttyDescriptors = [process.stdin, process.stdout, process.stderr].map(stream =>
		Object.getOwnPropertyDescriptor(stream, "isTTY"),
	);
	const sessionEnvironment = ["PI_SESSION_ID", "PI_SESSION_FILE"].map(name => ({
		name,
		wasSet: Object.hasOwn(process.env, name),
		value: process.env[name],
	}));
	try {
		for (const { name } of sessionEnvironment) delete process.env[name];
		for (const stream of [process.stdin, process.stdout, process.stderr]) {
			Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
		}
		vi.spyOn(fs, "accessSync").mockImplementation(() => {});
		vi.spyOn(fs, "existsSync").mockReturnValue(sourceFileExists);
		vi.spyOn(fs, "readFileSync").mockImplementation(() => {
			throw new Error("process ancestry is unavailable in this isolated test");
		});
		const spawnSync = vi.spyOn(Bun, "spawnSync").mockReturnValue({
			stdout: Buffer.alloc(0),
			stderr: Buffer.from("No action with action id com.ohmypi.privilege"),
			exitCode: 1,
			success: false,
		} as unknown as Bun.SyncSubprocess<"pipe", "pipe">);

		let error: unknown;
		try {
			authorizeLocalPrivilege();
		} catch (caught) {
			error = caught;
		}
		return {
			error,
			commands: spawnSync.mock.calls.map(([command]) => command),
		};
	} finally {
		vi.restoreAllMocks();
		[process.stdin, process.stdout, process.stderr].forEach((stream, index) => {
			const descriptor = ttyDescriptors[index];
			if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
			else Reflect.deleteProperty(stream, "isTTY");
		});
		for (const { name, wasSet, value } of sessionEnvironment) {
			if (wasSet) process.env[name] = value!;
			else delete process.env[name];
		}
	}
}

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

	test("shows a complete source-checkout install command and stops before authorization", () => {
		const { error: thrown, commands } = mockMissingPolicyError(true);
		expect(thrown).toBeInstanceOf(Error);
		const error = thrown as Error & { terminalMessage?: string };
		const source = fileURLToPath(new URL("../src/remote/polkit/com.ohmypi.privilege.policy", import.meta.url));
		const command =
			`sudo install -D -o root -g root -m 0644 '${source}' ` +
			"'/usr/share/polkit-1/actions/com.ohmypi.privilege.policy'";
		expect(error.message).toContain(`Policy file in this OMP source checkout: ${source}`);
		expect(error.message).toContain(`  ${command}\n`);
		expect(error.message).toContain("Then run `omp privilege` again.");
		expect(error.message).not.toContain("No action with action id");
		expect(error.terminalMessage).toBe(error.message);
		expect(commands).toEqual([["/usr/bin/pkaction", "--action-id", OMP_PRIVILEGE_POLKIT_ACTION]]);
	});

	test("uses a checkout-root relative command when the module has no policy source file", () => {
		const { error: thrown } = mockMissingPolicyError(false);
		expect(thrown).toBeInstanceOf(Error);
		const error = thrown as Error;
		const source = "packages/coding-agent/src/remote/polkit/com.ohmypi.privilege.policy";
		const command =
			`sudo install -D -o root -g root -m 0644 '${source}' ` +
			"'/usr/share/polkit-1/actions/com.ohmypi.privilege.policy'";
		expect(error.message).toContain("From the OMP source checkout root, install it once with:");
		expect(error.message).toContain(`  ${command}\n`);
		expect(error.message).not.toContain("/$bunfs/");
	});
});
