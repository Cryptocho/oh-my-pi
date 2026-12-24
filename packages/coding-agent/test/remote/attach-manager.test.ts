import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import type { Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { isSubcommand, resolveCliArgv } from "../../src/cli-commands";
import {
	attachManagedInstance,
	createManagedInstance,
	detachManagedClient,
	getManagedLaunchOptions,
	listManagedInstances,
	stopManagedInstance,
	updateManagedInstanceState,
} from "../../src/remote/attach-manager";
import { lookupBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";

const originalRuntimeDir = process.env.XDG_RUNTIME_DIR;
const originalArgvEntry = process.argv[1];
const originalTmux = process.env.TMUX;
const originalTmuxPane = process.env.TMUX_PANE;
const tempRoots: string[] = [];

afterEach(async () => {
	if (originalRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
	else process.env.XDG_RUNTIME_DIR = originalRuntimeDir;
	process.argv[1] = originalArgvEntry;
	if (originalTmux === undefined) delete process.env.TMUX;
	else process.env.TMUX = originalTmux;
	if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
	else process.env.TMUX_PANE = originalTmuxPane;
	for (const root of tempRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempRoots.push(root);
	return root;
}

function fakeTmuxScript(logPath: string): string {
	return `#!/bin/sh
printf '%s\\n' "$*" >> '${logPath}'
case "$5" in
  has-session) exit 0 ;;
  display-message) printf 'omp-11111111-1111-4111-8111-111111111111\\n' ;;
  list-clients) printf '%s\\n' "$ATTACH_FAKE_CLIENTS" ;;
  attach-session|detach-client) exit 0 ;;
  *) exit 0 ;;
esac
`;
}

async function writeFakeTmux(root: string): Promise<{ path: string; log: string }> {
	const scriptPath = path.join(root, "tmux-fixture");
	const log = path.join(root, "tmux.log");
	await fs.writeFile(scriptPath, fakeTmuxScript(log), { mode: 0o700 });
	return { path: scriptPath, log };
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

test("managed instance registration uses a private tmux server and returns the live child session", async () => {
	const tmuxVersion = spawnSync("tmux", ["-V"], { encoding: "utf8" });
	expect(tmuxVersion.status).toBe(0);
	const runtimeBase = await tempDir("omp-managed-runtime-");
	const projectDir = await tempDir("omp-managed-project-");
	process.env.XDG_RUNTIME_DIR = runtimeBase;
	process.argv[1] = path.resolve(import.meta.dir, "../fixtures/managed-attach-child.ts");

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
	try {
		expect(handle.instanceId).toMatch(/^[0-9a-f-]{36}$/i);
		expect(handle.sessionId).toMatch(/^[0-9a-f-]{36}$/i);
		expect(handle.remoteInstanceId).toBe("33333333-3333-4333-8333-333333333333");
		expect(handle.sessionId).not.toBe(handle.instanceId);
		await handle.waitUntilRegistered();

		const rootDir = path.join(runtimeBase, `omp-attach-${process.getuid?.() ?? "user"}`);
		const instanceDir = path.join(rootDir, handle.instanceId);
		expect((await fs.stat(rootDir)).mode & 0o777).toBe(0o700);
		expect((await fs.stat(instanceDir)).mode & 0o777).toBe(0o700);
		expect((await fs.stat(path.join(instanceDir, "instance.json"))).mode & 0o077).toBe(0);
		expect((await fs.stat(path.join(rootDir, "tmux.sock"))).mode & 0o077).toBe(0);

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

		const socket = path.join(rootDir, "tmux.sock");
		const paneCommand = spawnSync(
			"tmux",
			["-S", socket, "-f", "/dev/null", "list-panes", "-a", "-F", "#{pane_start_command}"],
			{ encoding: "utf8" },
		).stdout;
		expect(paneCommand).not.toContain(projectDir);
		expect(paneCommand).not.toContain(model);
		expect(paneCommand).not.toContain("high");
		expect(paneCommand).not.toContain(requestId);
		expect(paneCommand).not.toContain(handle.sessionId);
	} finally {
		await stopManagedInstance(handle.instanceId);
		await listManagedInstances();
	}
});

test("abort before child registration prevents a managed session from becoming live", async () => {
	const runtimeBase = await tempDir("omp-managed-abort-");
	const projectDir = await tempDir("omp-managed-project-");
	process.env.XDG_RUNTIME_DIR = runtimeBase;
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
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const sessions = spawnSync("tmux", ["-S", path.join(rootDir, "tmux.sock"), "-f", "/dev/null", "list-sessions"], {
			encoding: "utf8",
		});
		if (sessions.status === 0) break;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	controller.abort(new Error("fixture cancellation"));
	await expect(creation).rejects.toThrow(/cancel|fixture cancellation/i);
	expect(await listManagedInstances()).toEqual([]);
});

test("abort racing with completed child registration leaves the registered session alive", async () => {
	const runtimeBase = await tempDir("omp-managed-race-");
	const projectDir = await tempDir("omp-managed-project-");
	process.env.XDG_RUNTIME_DIR = runtimeBase;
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
	const deadline = Date.now() + 5_000;
	let observedRegistration = false;
	while (Date.now() < deadline && !observedRegistration) {
		for (const name of await fs.readdir(rootDir).catch(() => [])) {
			if (!/^[0-9a-f-]{36}$/i.test(name)) continue;
			const claim = await fs.readFile(path.join(rootDir, name, "registration.claim"), "utf8").catch(() => "");
			if (claim.trim() === "registered") {
				observedRegistration = true;
				controller.abort(new Error("fixture cancellation after registration"));
				break;
			}
		}
		if (!observedRegistration) await new Promise(resolve => setTimeout(resolve, 10));
	}
	const handle = await creation;
	expect(observedRegistration).toBe(true);
	await handle.waitUntilRegistered();
	expect((await listManagedInstances()).some(instance => instance.instanceId === handle.instanceId)).toBe(true);
	await stopManagedInstance(handle.instanceId);
	await listManagedInstances();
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

test("attach resolves live IDs and detaches only a uniquely identified client", async () => {
	const root = await tempDir("omp-managed-select-");
	await fs.chmod(root, 0o700);
	const instanceId = "11111111-1111-4111-8111-111111111111";
	const instanceDir = path.join(root, instanceId);
	await fs.mkdir(instanceDir, { mode: 0o700 });
	const projectDir = await tempDir("omp-managed-project-");
	const projectStat = await fs.stat(projectDir);
	await fs.writeFile(
		path.join(instanceDir, "instance.json"),
		JSON.stringify({
			version: 1,
			instanceId,
			sessionId: "22222222-2222-7222-8222-222222222222",
			projectDir,
			projectIdentity: { dev: projectStat.dev, ino: projectStat.ino },
			ownerRequestId: "fixture",
			createdAt: new Date().toISOString(),
		}),
		{ mode: 0o600 },
	);
	await fs.writeFile(
		path.join(instanceDir, "registration.json"),
		JSON.stringify({
			sessionId: "22222222-2222-7222-8222-222222222222",
			remoteInstanceId: "33333333-3333-4333-8333-333333333333",
		}),
		{
			mode: 0o600,
		},
	);
	await fs.writeFile(path.join(instanceDir, "registration.claim"), "registered\n", { mode: 0o600 });
	const fake = await writeFakeTmux(root);

	await attachManagedInstance(instanceId.slice(0, 8), { rootDir: root, tmuxPath: fake.path, stdio: "pipe" });
	const attachLog = await fs.readFile(fake.log, "utf8");
	expect(attachLog).toContain(`attach-session -t omp-${instanceId}`);

	process.env.TMUX = `${path.join(root, "tmux.sock")},1234,0`;
	process.env.TMUX_PANE = "%0";
	process.env.ATTACH_FAKE_CLIENTS = "/dev/pts/7";
	detachManagedClient({ rootDir: root, tmuxPath: fake.path });
	expect(await fs.readFile(fake.log, "utf8")).toContain("detach-client -t /dev/pts/7");

	await fs.writeFile(fake.log, "", "utf8");
	process.env.ATTACH_FAKE_CLIENTS = "/dev/pts/7\n/dev/pts/8";
	expect(() => detachManagedClient({ rootDir: root, tmuxPath: fake.path })).toThrow(/Multiple terminals/);
	expect(await fs.readFile(fake.log, "utf8")).toContain("list-clients");
	expect(await fs.readFile(fake.log, "utf8")).not.toContain("detach-client");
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
