import * as fs from "node:fs";
import * as path from "node:path";
import { quotePosixArgument } from "../utils/shell-quote";
import type { RemoteLaunchAuthorization } from "./launch-protocol";

export const OMP_PRIVILEGE_POLKIT_ACTION = "com.ohmypi.privilege";
const POLKIT_POLICY_RELATIVE_SOURCE = "packages/coding-agent/src/remote/polkit/com.ohmypi.privilege.policy";
const POLKIT_POLICY_DESTINATION = "/usr/share/polkit-1/actions/com.ohmypi.privilege.policy";
const PKACTION = "/usr/bin/pkaction";
const PKCHECK = "/usr/bin/pkcheck";
const POLKIT_ENV = { PATH: "/usr/bin:/bin", LC_ALL: "C" };

export interface PrivilegeExecutionContext {
	platform: string;
	uid: number | undefined;
	stdinIsTTY: boolean;
	stdoutIsTTY: boolean;
	stderrIsTTY: boolean;
	environment: NodeJS.ProcessEnv;
	hasOmpAncestor?: boolean;
}

/** Pure preflight used before any polkit executable can open a prompt. */
export function privilegePreconditionError(context: PrivilegeExecutionContext): string | undefined {
	if (context.platform !== "linux") return "`omp privilege` requires Linux and local polkit.";
	if (context.uid === undefined) return "`omp privilege` cannot verify the local process user.";
	if (context.uid === 0) return "`omp privilege` must run as your normal user, not root or sudo.";
	if (!context.stdinIsTTY || !context.stdoutIsTTY || !context.stderrIsTTY) {
		return "`omp privilege` must be run directly in an interactive local terminal.";
	}
	if (
		Object.hasOwn(context.environment, "PI_SESSION_ID") ||
		Object.hasOwn(context.environment, "PI_SESSION_FILE") ||
		context.hasOmpAncestor === true
	) {
		return "`omp privilege` cannot be started from an OMP agent session. Run it from a separate local terminal.";
	}
	return undefined;
}

/** Require an installed, specific polkit action and a fresh interactive local authorization. */
export function authorizeLocalPrivilege(): RemoteLaunchAuthorization {
	const precondition = privilegePreconditionError({
		platform: process.platform,
		uid: process.getuid?.(),
		stdinIsTTY: process.stdin.isTTY === true,
		stdoutIsTTY: process.stdout.isTTY === true,
		stderrIsTTY: process.stderr.isTTY === true,
		environment: process.env,
		hasOmpAncestor: processHasOmpAncestor(),
	});
	if (precondition) throw new Error(precondition);

	assertExecutable(PKACTION);
	assertExecutable(PKCHECK);
	const policy = Bun.spawnSync([PKACTION, "--action-id", OMP_PRIVILEGE_POLKIT_ACTION], {
		cwd: "/",
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 5_000,
		env: POLKIT_ENV,
	});
	if (policy.exitCode !== 0) {
		const detail = Buffer.from(policy.stderr).toString("utf8").trim();
		if (detail && !/no action|unknown action|action.*not found/i.test(detail)) {
			throw new Error(`Could not query the installed polkit action: ${detail}`);
		}
		throw missingPolicyError();
	}

	const subject = localProcessSubject();
	const check = Bun.spawnSync(
		[
			PKCHECK,
			"--action-id",
			OMP_PRIVILEGE_POLKIT_ACTION,
			"--process",
			subject,
			"--allow-user-interaction",
			"--enable-internal-agent",
		],
		{
			cwd: "/",
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
			timeout: 120_000,
			env: POLKIT_ENV,
		},
	);
	if (check.exitCode !== 0) {
		throw new Error("Local polkit authorization was not granted; no OMP launcher was started.");
	}
	return { isActive: () => true };
}

function missingPolicyError(): Error & { terminalMessage: string } {
	const sourcePath = path.join(import.meta.dir, "polkit", "com.ohmypi.privilege.policy");
	const sourceIsAvailable = fs.existsSync(sourcePath);
	const policySource = sourceIsAvailable ? sourcePath : POLKIT_POLICY_RELATIVE_SOURCE;
	const command =
		`sudo install -D -o root -g root -m 0644 ${quotePosixArgument(policySource)} ` +
		quotePosixArgument(POLKIT_POLICY_DESTINATION);
	const message =
		"The OMP privilege polkit action is not installed.\n" +
		(sourceIsAvailable
			? `Policy file in this OMP source checkout: ${sourcePath}\nInstall it once with:\n`
			: "From the OMP source checkout root, install it once with:\n") +
		`  ${command}\n` +
		"Then run `omp privilege` again. This installs only the policy; OMP does not install it or run as root.";
	return Object.assign(new Error(message), { terminalMessage: message });
}

function assertExecutable(file: string): void {
	try {
		fs.accessSync(file, fs.constants.X_OK);
	} catch {
		throw new Error(`The polkit client is unavailable at ${file}. Install your distribution's polkit package first.`);
	}
}

/** Include start time and uid so polkit checks this exact live process subject. */
function localProcessSubject(): string {
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("Could not identify the local polkit process user.");
	let stat: string;
	try {
		stat = fs.readFileSync("/proc/self/stat", "utf8");
	} catch {
		throw new Error("Could not identify the local polkit process start time.");
	}
	const close = stat.lastIndexOf(")");
	const startTime = stat
		.slice(close + 1)
		.trim()
		.split(/\s+/)[19];
	if (close < 0 || !startTime || !/^\d+$/.test(startTime)) {
		throw new Error("Could not identify the local polkit process start time.");
	}
	return `${process.pid},${startTime},${uid}`;
}

/** Detect an OMP ancestor without reading its environment or session contents. */
function processHasOmpAncestor(): boolean {
	let pid = process.ppid;
	for (let depth = 0; pid > 1 && depth < 16; depth += 1) {
		try {
			const command = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
			if (command === "omp") return true;
			const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
			const parent = /^PPid:\s+(\d+)$/m.exec(status)?.[1];
			if (!parent) return false;
			pid = Number(parent);
		} catch {
			return false;
		}
	}
	return false;
}
