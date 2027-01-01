import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { isSubcommand, resolveCliArgv } from "../../src/cli-commands";
import {
	createManagedInstance,
	getManagedLaunchOptions,
	listManagedInstances,
	managedSocketPath,
	updateManagedInstanceState,
} from "../../src/remote/attach-manager";
import { lookupBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";

const originalRuntimeDir = process.env.XDG_RUNTIME_DIR;
const originalArgvEntry = process.argv[1];
const originalTmux = process.env.TMUX;
const originalTmuxPane = process.env.TMUX_PANE;
const tempRoots: string[] = [];
const managedSocketRoots = new Set<string>();

afterEach(async () => {
	if (originalRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
	else process.env.XDG_RUNTIME_DIR = originalRuntimeDir;
	process.argv[1] = originalArgvEntry;
	if (originalTmux === undefined) delete process.env.TMUX;
	else process.env.TMUX = originalTmux;
	if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
	else process.env.TMUX_PANE = originalTmuxPane;
	for (const root of managedSocketRoots) await fs.rm(root, { recursive: true, force: true });
	managedSocketRoots.clear();
	for (const root of tempRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempRoots.push(root);
	return root;
}

async function managedRuntimeBase(prefix: string): Promise<string> {
	const runtimeBase = await tempDir(prefix);
	process.env.XDG_RUNTIME_DIR = runtimeBase;
	managedSocketRoots.add(path.dirname(managedSocketPath("11111111-1111-4111-8111-111111111111")));
	return runtimeBase;
}

async function waitForInstanceFile(
	rootDir: string,
	fileName: string,
): Promise<{ instanceId: string; filePath: string }> {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		for (const instanceId of await fs.readdir(rootDir).catch(() => [])) {
			if (!/^[0-9a-f-]{36}$/i.test(instanceId)) continue;
			const filePath = path.join(rootDir, instanceId, fileName);
			try {
				await fs.access(filePath);
				return { instanceId, filePath };
			} catch {
				// The child has not reached this launch phase yet.
			}
		}
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for ${fileName} in the managed instance directory.`);
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.lstat(filePath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function stopFixtureInstance(instanceId: string, instanceDir: string): Promise<void> {
	const socketPath = managedSocketPath(instanceId);
	await fs.writeFile(path.join(instanceDir, "fixture-stop"), "stop\n", { mode: 0o600 });
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const listed = await listManagedInstances();
		const metadataExists = await fileExists(path.join(instanceDir, "instance.json"));
		const socketExists = await fileExists(socketPath);
		if (!listed.some(instance => instance.instanceId === instanceId) && !metadataExists && !socketExists) return;
		await Bun.sleep(20);
	}
	throw new Error("Timed out waiting for the managed child fixture to close its socket.");
}

test("managed launch options preserve routed model selectors and model-specific efforts", () => {
	const model = {
		provider: "openai",
		id: "fixture-model",
		reasoning: true,
		thinking: { efforts: [Effort.Low, Effort.High] },
	} as unknown as Model;
	const options = getManagedLaunchOptions([model]);
	expect(options.models).toEqual(["openai/fixture-model"]);
	expect(options.effortsByModel["openai/fixture-model"]).toEqual(["off", "auto", "low", "high"]);
});

test("managed instance registration uses a private terminal socket and returns the live child session", async () => {
	const runtimeBase = await managedRuntimeBase("m-");
	const projectDir = await tempDir("omp-managed-project-");
	process.argv[1] = path.resolve(import.meta.dir, "../fixtures/managed-attach-child.ts");
	process.env.TMUX = "/tmp/inherited-tmux.sock,1,0";
	process.env.TMUX_PANE = "%99";

	const projectStat = await fs.stat(projectDir);
	const requestId = "request-id-not-in-child-argv";
	const model = "openai/private-model-selector";
	const handle = await createManagedInstance({
		projectDir,
		projectIdentity: { dev: projectStat.dev, ino: projectStat.ino },
		model,
		effort: "high",
		ownerRequestId: requestId,
	});
	const rootDir = path.join(runtimeBase, `omp-attach-${process.getuid?.() ?? "user"}`);
	const instanceDir = path.join(rootDir, handle.instanceId);
	try {
		expect(handle.instanceId).toMatch(/^[0-9a-f-]{36}$/i);
		expect(handle.sessionId).toMatch(/^[0-9a-f-]{36}$/i);
		expect(handle.remoteInstanceId).toBe("33333333-3333-4333-8333-333333333333");
		expect(handle.sessionId).not.toBe(handle.instanceId);
		await handle.waitUntilRegistered();

		expect((await fs.stat(rootDir)).mode & 0o777).toBe(0o700);
		expect((await fs.stat(instanceDir)).mode & 0o777).toBe(0o700);
		expect((await fs.stat(path.join(instanceDir, "instance.json"))).mode & 0o077).toBe(0);
		const socketPath = managedSocketPath(handle.instanceId);
		expect(path.basename(socketPath)).toBe(`${handle.instanceId}.sock`);
		expect(socketPath).not.toStartWith(runtimeBase);
		expect(Buffer.byteLength(socketPath)).toBeLessThanOrEqual(100);
		expect((await fs.stat(path.dirname(socketPath))).mode & 0o777).toBe(0o700);
		const socketStat = await fs.stat(socketPath);
		expect(socketStat.isSocket()).toBe(true);
		expect(socketStat.mode & 0o077).toBe(0);

		const sessions = await listManagedInstances();
		expect(sessions).toContainEqual({
			instanceId: handle.instanceId,
			sessionId: handle.sessionId,
			projectDir: await fs.realpath(projectDir),
			createdAt: expect.any(String),
			title: "Fixture active session",
			status: "active",
			model: "fixture/model",
			effort: "high",
		});
		updateManagedInstanceState(handle.instanceId, {
			title: "Renamed fixture session",
			status: "idle",
			model: "fixture/next-model",
		});
		const updated = await listManagedInstances();
		expect(updated[0]).toMatchObject({
			title: "Renamed fixture session",
			status: "idle",
			model: "fixture/next-model",
		});
		const storedMetadata = await fs.readFile(path.join(instanceDir, "instance.json"), "utf8");
		expect(storedMetadata).not.toContain(requestId);
		expect(storedMetadata).not.toContain(socketPath);
	} finally {
		await stopFixtureInstance(handle.instanceId, instanceDir);
		expect(await listManagedInstances()).toEqual([]);
	}
});

test("abort after child startup but before registration prevents a managed session from becoming live", async () => {
	const runtimeBase = await managedRuntimeBase("m-");
	const projectDir = await tempDir("omp-managed-project-");
	process.argv[1] = path.resolve(import.meta.dir, "../fixtures/managed-attach-child.ts");
	const projectStat = await fs.stat(projectDir);
	const controller = new AbortController();
	const creation = createManagedInstance({
		projectDir,
		projectIdentity: { dev: projectStat.dev, ino: projectStat.ino },
		ownerRequestId: "abort-before-registration",
		signal: controller.signal,
	});
	const rootDir = path.join(runtimeBase, `omp-attach-${process.getuid?.() ?? "user"}`);
	await Promise.race([waitForInstanceFile(rootDir, "fixture-started"), creation]);
	controller.abort(new Error("fixture cancellation"));
	await expect(creation).rejects.toThrow(/cancel|fixture cancellation/i);
	expect(await listManagedInstances()).toEqual([]);
});

test("abort racing with completed child registration leaves the registered session alive", async () => {
	const runtimeBase = await managedRuntimeBase("m-");
	const projectDir = await tempDir("omp-managed-project-");
	process.argv[1] = path.resolve(import.meta.dir, "../fixtures/managed-attach-child.ts");
	const projectStat = await fs.stat(projectDir);
	const controller = new AbortController();
	const creation = createManagedInstance({
		projectDir,
		projectIdentity: { dev: projectStat.dev, ino: projectStat.ino },
		ownerRequestId: "abort-after-registration",
		signal: controller.signal,
	});
	const rootDir = path.join(runtimeBase, `omp-attach-${process.getuid?.() ?? "user"}`);
	const { filePath: claimPath } = await waitForInstanceFile(rootDir, "registration.claim");
	const observedRegistration = (await fs.readFile(claimPath, "utf8")).trim() === "registered";
	controller.abort(new Error("fixture cancellation after registration"));
	const handle = await creation;
	expect(observedRegistration).toBe(true);
	await handle.waitUntilRegistered();
	expect((await listManagedInstances()).some(instance => instance.instanceId === handle.instanceId)).toBe(true);
	await stopFixtureInstance(handle.instanceId, path.join(rootDir, handle.instanceId));
	expect(await listManagedInstances()).toEqual([]);
});

test("managed launch rejects a project path whose device/inode changed", async () => {
	const runtimeBase = await tempDir("omp-managed-identity-");
	const projectDir = await tempDir("omp-managed-project-");
	process.env.XDG_RUNTIME_DIR = runtimeBase;
	const projectStat = await fs.stat(projectDir);
	await expect(
		createManagedInstance({
			projectDir,
			projectIdentity: { dev: projectStat.dev, ino: projectStat.ino + 1 },
			ownerRequestId: "changed-project-identity",
		}),
	).rejects.toThrow(/authorized project directory changed/);
});

test("unknown socket probes preserve new and legacy registration records", async () => {
	const runtimeBase = await managedRuntimeBase("omp-managed-probe-runtime-");
	const rootDir = path.join(runtimeBase, `omp-attach-${process.getuid?.() ?? "user"}`);
	await fs.mkdir(rootDir, { mode: 0o700 });
	const projectDir = await tempDir("omp-managed-project-");
	const projectStat = await fs.stat(projectDir);
	const newInstanceId = "11111111-1111-4111-8111-111111111111";
	const oldInstanceId = "22222222-2222-4222-8222-222222222222";
	for (const [instanceId, terminalTransport] of [
		[newInstanceId, "socket-v1"],
		[oldInstanceId, undefined],
	] as const) {
		const instanceDir = path.join(rootDir, instanceId);
		await fs.mkdir(instanceDir, { mode: 0o700 });
		await fs.writeFile(
			path.join(instanceDir, "instance.json"),
			JSON.stringify({
				version: 1,
				instanceId,
				sessionId: "33333333-3333-7333-8333-333333333333",
				...(terminalTransport ? { terminalTransport } : {}),
				projectDir,
				projectIdentity: { dev: projectStat.dev, ino: projectStat.ino },
				createdAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		await fs.writeFile(
			path.join(instanceDir, "registration.json"),
			JSON.stringify({
				sessionId: "33333333-3333-7333-8333-333333333333",
				remoteInstanceId: "44444444-4444-4444-8444-444444444444",
			}),
			{ mode: 0o600 },
		);
		await fs.writeFile(path.join(instanceDir, "registration.claim"), "registered\n", { mode: 0o600 });
	}

	const socketPath = managedSocketPath(newInstanceId);
	await fs.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
	await fs.chmod(path.dirname(socketPath), 0o700);
	const server = net.createServer(socket => socket.on("data", () => {}));
	const listening = Promise.withResolvers<void>();
	server.once("listening", listening.resolve);
	server.once("error", listening.reject);
	server.listen(socketPath);
	await listening.promise;
	try {
		expect(await listManagedInstances()).toEqual([]);
		expect((await fs.stat(path.join(rootDir, newInstanceId, "instance.json"))).isFile()).toBe(true);
		expect((await fs.stat(path.join(rootDir, oldInstanceId, "instance.json"))).isFile()).toBe(true);
	} finally {
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
	}
});

test("detach is discoverable as a builtin slash command", () => {
	expect(lookupBuiltinSlashCommand("detach")?.description).toContain("leave the managed OMP instance running");
});

test("attach and privilege are registered top-level commands, not prompt arguments", () => {
	expect(isSubcommand("attach")).toBe(true);
	expect(isSubcommand("privilege")).toBe(true);
	expect(resolveCliArgv(["attach", "instance-prefix"])).toEqual({ argv: ["attach", "instance-prefix"] });
	expect(resolveCliArgv(["privilege", "/tmp/project"])).toEqual({ argv: ["privilege", "/tmp/project"] });
});
