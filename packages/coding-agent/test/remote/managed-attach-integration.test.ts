import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { probeManagedTerminal } from "../../src/remote/attach-terminal";

interface Child {
	process: Bun.Subprocess;
	stdout: string;
	stderr: string;
	stdoutDone: Promise<void>;
	stderrDone: Promise<void>;
}

interface IsolatedRuntime {
	root: string;
	projectDir: string;
	readyFile: string;
	remoteStateFile: string;
	closeRequestFile: string;
	env: Record<string, string>;
}

async function drain(stream: ReadableStream<Uint8Array>, append: (text: string) => void): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			append(decoder.decode(value, { stream: true }));
		}
		append(decoder.decode());
	} finally {
		reader.releaseLock();
	}
}

function spawnChild(script: string, args: string[], cwd: string, env: Record<string, string>): Child {
	const child = Bun.spawn([process.execPath, script, ...args], {
		cwd,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const result: Child = {
		process: child,
		stdout: "",
		stderr: "",
		stdoutDone: Promise.resolve(),
		stderrDone: Promise.resolve(),
	};
	result.stdoutDone = drain(child.stdout, text => (result.stdout += text));
	result.stderrDone = drain(child.stderr, text => (result.stderr += text));
	return result;
}

function spawnInteractiveChild(script: string, cwd: string, env: Record<string, string>): Child {
	const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
	const child = Bun.spawn(["script", "-q", "-e", "-c", `${quote(process.execPath)} ${quote(script)}`, "/dev/null"], {
		cwd,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const result: Child = {
		process: child,
		stdout: "",
		stderr: "",
		stdoutDone: Promise.resolve(),
		stderrDone: Promise.resolve(),
	};
	result.stdoutDone = drain(child.stdout, text => (result.stdout += text));
	result.stderrDone = drain(child.stderr, text => (result.stderr += text));
	return result;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}.`);
		await Bun.sleep(20);
	}
}

async function lines(file: string): Promise<string[]> {
	try {
		return (await Bun.file(file).text()).trim().split("\n").filter(Boolean);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

async function connectClient(
	script: string,
	socketPath: string,
	cwd: string,
	env: Record<string, string>,
	all: Child[],
): Promise<Child> {
	const deadline = Date.now() + 10_000;
	let lastFailure = "No local attach attempt produced terminal output.";
	while (Date.now() < deadline) {
		const client = spawnChild(script, [socketPath], cwd, env);
		all.push(client);
		const attemptDeadline = Math.min(deadline, Date.now() + 3_000);
		while (client.stdout.length === 0 && client.process.exitCode === null && Date.now() < attemptDeadline) {
			await Bun.sleep(20);
		}
		if (client.stdout.length > 0) return client;
		if (client.process.exitCode !== null) {
			await client.process.exited;
			await Promise.all([client.stdoutDone, client.stderrDone]);
			lastFailure = client.stderr || `Attach client exited with ${client.process.exitCode}.`;
			await Bun.sleep(25);
			continue;
		}
		await stopChild(client);
		throw new Error(`Local attach was accepted but did not start rendering: ${client.stderr}`);
	}
	throw new Error(`Could not reconnect to the managed terminal socket: ${lastFailure}`);
}

async function typeInto(client: Child, text: string): Promise<void> {
	const stdin = client.process.stdin;
	if (stdin === undefined || typeof stdin === "number") {
		throw new Error("The attach client has no writable input pipe.");
	}
	stdin.write(`${text}\r`);
	await stdin.flush();
}

async function stopChild(child: Child): Promise<void> {
	if (child.process.exitCode === null) child.process.kill("SIGKILL");
	await child.process.exited;
	await Promise.all([child.stdoutDone, child.stderrDone]);
}

async function createIsolatedRuntime(prefix: string, managed: boolean): Promise<IsolatedRuntime> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	await fs.chmod(root, 0o700);
	const home = path.join(root, "home");
	const runtimeDir = path.join(root, "runtime");
	const projectDir = path.join(root, "project");
	const tempDir = path.join(root, "tmp");
	await Promise.all(
		[home, runtimeDir, projectDir, tempDir].map(dir => fs.mkdir(dir, { recursive: true, mode: 0o700 })),
	);
	const readyFile = path.join(root, "ready.json");
	const remoteStateFile = path.join(root, "remote-state.txt");
	const closeRequestFile = path.join(root, "close-request.txt");
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		TMPDIR: tempDir,
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_CACHE_HOME: path.join(home, ".cache"),
		XDG_DATA_HOME: path.join(home, ".local", "share"),
		XDG_RUNTIME_DIR: runtimeDir,
		TERM: "xterm-256color",
		LANG: "C.UTF-8",
		OMP_TEST_PROJECT_DIR: projectDir,
		OMP_TEST_READY_FILE: readyFile,
		OMP_TEST_REMOTE_STATE_FILE: remoteStateFile,
		OMP_TEST_CLOSE_REQUEST_FILE: closeRequestFile,
		...(managed ? { OMP_TEST_MANAGED_INSTANCE: "1" } : {}),
	};
	return { root, projectDir, readyFile, remoteStateFile, closeRequestFile, env };
}

test("managed attach survives terminal loss and /detach while one Remote-backed task runs once; /quit exits the runtime", async () => {
	const isolated = await createIsolatedRuntime("ma-", true);
	const { root, projectDir, readyFile, remoteStateFile, env } = isolated;
	const runtimeScript = path.join(import.meta.dir, "../fixtures/managed-attach-runtime.ts");
	const clientScript = path.join(import.meta.dir, "../fixtures/managed-attach-client.ts");
	const abortOnAcceptScript = path.join(import.meta.dir, "../fixtures/managed-attach-abort-on-accept.ts");
	const runtime = spawnChild(runtimeScript, [], projectDir, env);
	const clients: Child[] = [];

	try {
		await waitFor(async () => await Bun.file(readyFile).exists(), "managed runtime readiness");
		const ready = (await Bun.file(readyFile).json()) as { socketPath: string; sessionId: string };
		expect(await probeManagedTerminal(ready.socketPath)).toBe(true);
		await waitFor(async () => (await lines(remoteStateFile)).includes("registered"), "Remote registration");

		const startupAbort = spawnChild(abortOnAcceptScript, [ready.socketPath], projectDir, env);
		clients.push(startupAbort);
		await waitFor(
			() => startupAbort.stdout.includes("ACCEPTED") || startupAbort.process.exitCode !== null,
			"the one-shot client to receive ACCEPT",
		);
		const startupAbortExit = await startupAbort.process.exited;
		await Promise.all([startupAbort.stdoutDone, startupAbort.stderrDone]);
		expect(startupAbortExit, startupAbort.stderr).toBe(0);
		expect(startupAbort.stdout).toContain("ACCEPTED");
		expect((await lines(remoteStateFile)).filter(line => line === "closed")).toHaveLength(0);

		const first = await connectClient(clientScript, ready.socketPath, projectDir, env, clients);
		await typeInto(first, "start the fixture task");
		await waitFor(async () => (await lines(remoteStateFile)).includes("tool-started"), "task execution");

		// This is an abrupt loss of the isolated client's socket, not a graceful /detach.
		first.process.kill("SIGKILL");
		await first.process.exited;
		expect(await lines(remoteStateFile)).not.toContain("closed");

		await waitFor(async () => (await lines(remoteStateFile)).includes("tool-finished"), "task completion");
		await waitFor(
			async () => (await lines(remoteStateFile)).includes("remote-observed-task-result"),
			"the disconnected Remote client to observe the completed task",
		);
		const second = await connectClient(clientScript, ready.socketPath, projectDir, env, clients);
		await waitFor(
			() => second.stdout.includes("TASK_COMPLETED_MARKER") || second.stdout.includes("TASK_TOOL_RESULT"),
			"completed task content after reconnect",
			10_000,
		);
		expect((await lines(remoteStateFile)).filter(line => line === "tool-started")).toHaveLength(1);
		expect((await lines(remoteStateFile)).filter(line => line === "tool-finished")).toHaveLength(1);
		expect((await lines(remoteStateFile)).filter(line => line === "registered")).toHaveLength(1);
		expect((await lines(remoteStateFile)).filter(line => line === "remote-observed-task-result")).toHaveLength(1);
		expect((await lines(remoteStateFile)).filter(line => line === "closed")).toHaveLength(0);

		await typeInto(second, "/detach");
		await waitFor(() => second.process.exitCode !== null, "/detach to end only the local client", 5_000);
		await second.process.exited;
		expect(await probeManagedTerminal(ready.socketPath)).toBe(true);
		expect((await lines(remoteStateFile)).filter(line => line === "closed")).toHaveLength(0);
		expect(runtime.process.exitCode).toBeNull();

		const third = await connectClient(clientScript, ready.socketPath, projectDir, env, clients);
		await typeInto(third, "/quit");
		await waitFor(() => third.stdout.includes("Terminate managed instance?"), "explicit exit confirmation", 5_000);
		await typeInto(third, "");
		await waitFor(() => runtime.process.exitCode !== null, "managed runtime exit", 10_000);
		const exitCode = await runtime.process.exited;
		await Promise.all([runtime.stdoutDone, runtime.stderrDone]);

		expect(exitCode, runtime.stderr).toBe(0);
		expect(await probeManagedTerminal(ready.socketPath)).toBe(false);
		expect((await lines(remoteStateFile)).filter(line => line === "closed")).toHaveLength(1);
		expect((await lines(remoteStateFile)).filter(line => line === "tool-started")).toHaveLength(1);
		expect((await lines(remoteStateFile)).filter(line => line === "tool-finished")).toHaveLength(1);
	} catch (error) {
		const remoteState = await lines(remoteStateFile);
		throw new Error(
			`${error instanceof Error ? error.message : String(error)}\nRuntime stderr:\n${runtime.stderr}\nRuntime stdout:\n${runtime.stdout}\nRemote state: ${remoteState.join(", ")}`,
			{ cause: error },
		);
	} finally {
		for (const client of clients) await stopChild(client);
		await stopChild(runtime);
		await fs.rm(root, { recursive: true, force: true });
	}
}, 45_000);

test.skipIf(process.platform !== "linux")(
	"owner close exits ordinary TUI and detached managed processes through graceful shutdown",
	async () => {
		const runtimeScript = path.join(import.meta.dir, "../fixtures/managed-attach-runtime.ts");
		for (const managed of [false, true]) {
			const isolated = await createIsolatedRuntime(managed ? "mc-" : "oc-", managed);
			const { root, projectDir, readyFile, remoteStateFile, closeRequestFile, env } = isolated;
			const runtime = managed
				? spawnChild(runtimeScript, [], projectDir, env)
				: spawnInteractiveChild(runtimeScript, projectDir, env);
			try {
				await waitFor(
					async () => await Bun.file(readyFile).exists(),
					`${managed ? "managed" : "ordinary"} TUI registration`,
				);
				const ready = (await Bun.file(readyFile).json()) as { sessionId: string; socketPath?: string };
				if (ready.socketPath) expect(await probeManagedTerminal(ready.socketPath)).toBe(true);
				await waitFor(async () => (await lines(remoteStateFile)).includes("registered"), "Remote registration");
				await Bun.write(closeRequestFile, ready.sessionId);
				await waitFor(
					async () => (await lines(remoteStateFile)).includes("close-action-accepted"),
					"owner close action acknowledgement",
				);
				await waitFor(() => runtime.process.exitCode !== null, "OMP runtime process exit", 15_000);
				const exitCode = await runtime.process.exited;
				await Promise.all([runtime.stdoutDone, runtime.stderrDone]);

				expect(exitCode, runtime.stderr).toBe(0);
				expect(await lines(remoteStateFile)).toContain("close-capable");
				expect((await lines(remoteStateFile)).filter(line => line === "close-action-accepted")).toHaveLength(1);
				expect((await lines(remoteStateFile)).filter(line => line === "closed")).toHaveLength(1);
				if (ready.socketPath) expect(await probeManagedTerminal(ready.socketPath)).toBe(false);
			} catch (error) {
				const remoteState = await lines(remoteStateFile);
				throw new Error(
					`${error instanceof Error ? error.message : String(error)}\nRuntime stderr:\n${runtime.stderr}\nRuntime stdout:\n${runtime.stdout}\nRemote state: ${remoteState.join(", ")}`,
					{ cause: error },
				);
			} finally {
				await stopChild(runtime);
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	},
	45_000,
);
