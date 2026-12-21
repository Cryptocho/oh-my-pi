import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	hasCurrentStatsDashboard,
	STATS_DASHBOARD_HEADER,
	STATS_DASHBOARD_HOSTNAME,
	STATS_DASHBOARD_HOSTNAME_HEADER,
	STATS_DASHBOARD_SECURITY_VERSION,
} from "../../stats/src/port-conflict";
import { runBun } from "./helpers/Ucodingagen30";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const DEFAULT_PORT = 3847;

function canBindDefaultPort(): boolean {
	try {
		const server = Bun.serve({
			port: DEFAULT_PORT,
			hostname: STATS_DASHBOARD_HOSTNAME,
			fetch: () => new Response(""),
		});
		server.stop(true);
		return true;
	} catch {
		return false;
	}
}

const defaultPortIsFree = canBindDefaultPort();

function isolatedEnv(home: string): Record<string, string | undefined> {
	const desktopKeys = new Set(["BROWSER", "DISPLAY", "WAYLAND_DISPLAY", "TERM_PROGRAM", "WT_SESSION"]);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith("TERN_") && !desktopKeys.has(key)),
	);
	return {
		...env,
		HOME: home,
		USERPROFILE: home,
		PI_CODING_AGENT_DIR: path.join(home, "agent"),
		PI_TEST_RUNTIME: "1",
		OMP_PROFILE: "",
		PI_PROFILE: "",
		XDG_CONFIG_HOME: path.join(home, "config"),
		XDG_CACHE_HOME: path.join(home, "cache"),
		XDG_DATA_HOME: path.join(home, "data"),
		XDG_STATE_HOME: path.join(home, "state"),
		PATH: `${home}${path.delimiter}${process.env.PATH ?? ""}`,
		HTTP_PROXY: "http://127.0.0.1:9",
		HTTPS_PROXY: "http://127.0.0.1:9",
		ALL_PROXY: "http://127.0.0.1:9",
		NO_PROXY: "",
		no_proxy: "",
		NO_COLOR: "1",
	};
}

function startDashboardProcess(port: number, home: string, directory: string, id: string) {
	const moduleUrl = new URL("../../stats/src/server.ts", import.meta.url).href;
	const source = `
		import { startServer } from ${JSON.stringify(moduleUrl)};
		const directory = process.env.STATS_RACE_DIR!;
		const id = process.env.STATS_RACE_ID!;
		await Bun.write(\`\${directory}/\${id}.ready\`, "ready");
		while (!(await Bun.file(\`\${directory}/release\`).exists())) await Bun.sleep(5);
		const server = await startServer(${port}, "${STATS_DASHBOARD_HOSTNAME}", { takeover: true });
		process.stdout.write(JSON.stringify({ port: server.port, reused: server.reused }) + "\\n");
		await new Promise(() => {});
	`;
	const child = Bun.spawn([process.execPath, "-e", source], {
		cwd: home,
		env: { ...isolatedEnv(home), STATS_RACE_DIR: directory, STATS_RACE_ID: id },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const reader = child.stdout.getReader();
	let buffered = "";
	const readLine = async (): Promise<string> => {
		while (!buffered.includes("\n")) {
			const { done, value } = await reader.read();
			if (done) throw new Error(`Dashboard process ${id} exited before reporting: ${child.exitCode}`);
			buffered += new TextDecoder().decode(value);
		}
		const end = buffered.indexOf("\n");
		const line = buffered.slice(0, end);
		buffered = buffered.slice(end + 1);
		return line;
	};
	return { child, readLine };
}

async function waitForCurrentDashboard(port: number, timeoutMs = 8_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await hasCurrentStatsDashboard(port, STATS_DASHBOARD_HOSTNAME)) return true;
		await Bun.sleep(50);
	}
	return false;
}

it.skipIf(process.platform === "win32")(
	"prints only an existing dashboard URL without opening or stopping it",
	async () => {
		using tempDir = TempDir.createSync("omp-cli-stats-reuse-");
		const opener = tempDir.join(process.platform === "darwin" ? "open" : "xdg-open");
		const openedMarker = tempDir.join("opened");
		await Bun.write(opener, `#!/bin/sh\nprintf opened > "${openedMarker}"\n`);
		await fs.chmod(opener, 0o755);

		const existing = Bun.serve({
			port: 0,
			hostname: STATS_DASHBOARD_HOSTNAME,
			fetch: () =>
				Response.json([], {
					headers: {
						[STATS_DASHBOARD_HEADER]: STATS_DASHBOARD_SECURITY_VERSION,
						[STATS_DASHBOARD_HOSTNAME_HEADER]: STATS_DASHBOARD_HOSTNAME,
					},
				}),
		});
		try {
			const home = tempDir.path();
			// TERN_* would open the real pane instead of the PATH stub.
			const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("TERN_")));
			const { exitCode, stdout, stderr } = await runBun([cliEntry, "stats", "--port", String(existing.port)], home, {
				...env,
				HOME: home,
				USERPROFILE: home,
				PI_CODING_AGENT_DIR: tempDir.join("agent"),
				OMP_PROFILE: "",
				PI_PROFILE: "",
				XDG_CONFIG_HOME: tempDir.join("config"),
				XDG_CACHE_HOME: tempDir.join("cache"),
				XDG_DATA_HOME: tempDir.join("data"),
				XDG_STATE_HOME: tempDir.join("state"),
				PATH: `${home}${path.delimiter}${process.env.PATH ?? ""}`,
				NO_COLOR: "1",
			});
			const url = `http://${STATS_DASHBOARD_HOSTNAME}:${existing.port}`;
			expect(exitCode, stderr).toBe(0);
			expect(stdout).toBe(`${url}\n`);
			expect(await Bun.file(openedMarker).exists()).toBe(false);
			const response = await fetch(`${url}/api/stats/models`);
			expect(response.status).toBe(200);
			await response.body?.cancel();
		} finally {
			existing.stop(true);
		}
	},
	30_000,
);

it.skipIf(process.platform === "win32" || !defaultPortIsFree)(
	"shares one default endpoint across Main processes and omp stats, then takes over cleanly",
	async () => {
		using tempDir = TempDir.createSync("omp-cli-stats-shared-");
		const home = tempDir.path();
		const opener = path.join(home, process.platform === "darwin" ? "open" : "xdg-open");
		const openedMarker = path.join(home, "opened");
		await fs.mkdir(home, { recursive: true });
		await Bun.write(opener, `#!/bin/sh\nprintf opened > "${openedMarker}"\n`);
		await fs.chmod(opener, 0o755);

		const directDir = path.join(home, "direct");
		await fs.mkdir(directDir, { recursive: true });
		await Bun.write(path.join(directDir, "release"), "go");
		const directOwner = startDashboardProcess(DEFAULT_PORT, home, directDir, "owner");
		try {
			const direct = JSON.parse(await directOwner.readLine()) as { port: number; reused: boolean };
			expect(direct).toEqual({ port: DEFAULT_PORT, reused: false });
			const cli = await runBun([cliEntry, "stats"], home, isolatedEnv(home));
			const url = `http://${STATS_DASHBOARD_HOSTNAME}:${DEFAULT_PORT}`;
			expect(cli.exitCode, cli.stderr).toBe(0);
			expect(cli.stdout).toBe(`${url}\n`);
			expect(await Bun.file(openedMarker).exists()).toBe(false);
		} finally {
			if (directOwner.child.exitCode === null) directOwner.child.kill();
			await directOwner.child.exited;
		}
		expect(await hasCurrentStatsDashboard(DEFAULT_PORT, STATS_DASHBOARD_HOSTNAME)).toBe(false);

		const foreign = Bun.serve({
			port: DEFAULT_PORT,
			hostname: STATS_DASHBOARD_HOSTNAME,
			fetch: () => new Response("foreign listener"),
		});
		const raceDir = path.join(home, "race");
		await fs.mkdir(raceDir, { recursive: true });
		const first = startDashboardProcess(DEFAULT_PORT, home, raceDir, "first");
		const second = startDashboardProcess(DEFAULT_PORT, home, raceDir, "second");
		try {
			const readyFiles = ["first.ready", "second.ready"].map(name => path.join(raceDir, name));
			const readyDeadline = Date.now() + 5_000;
			while (Date.now() < readyDeadline) {
				const ready = await Promise.all(
					readyFiles.map(file =>
						fs.stat(file).then(
							() => true,
							() => false,
						),
					),
				);
				if (ready.every(Boolean)) break;
				await Bun.sleep(10);
			}
			expect(
				await Promise.all(
					readyFiles.map(file =>
						fs.stat(file).then(
							() => true,
							() => false,
						),
					),
				),
			).toEqual([true, true]);
			await Bun.write(path.join(raceDir, "release"), "go");

			const results = await Promise.all(
				[first, second].map(async process => ({
					process,
					...(JSON.parse(await process.readLine()) as { port: number; reused: boolean }),
				})),
			);
			const dashboardPort = results[0]!.port;
			expect(dashboardPort).not.toBe(DEFAULT_PORT);
			expect(results.map(result => result.port)).toEqual([dashboardPort, dashboardPort]);
			expect(results.map(result => result.reused).sort()).toEqual([false, true]);

			const cli = await runBun([cliEntry, "stats"], home, isolatedEnv(home));
			const url = `http://${STATS_DASHBOARD_HOSTNAME}:${dashboardPort}`;
			expect(cli.exitCode, cli.stderr).toBe(0);
			expect(cli.stdout).toBe(`${url}\n`);
			expect(await Bun.file(openedMarker).exists()).toBe(false);

			const owner = results.find(result => !result.reused)!.process;
			const survivor = results.find(result => result.reused)!.process;
			owner.child.kill();
			await owner.child.exited;
			expect(await waitForCurrentDashboard(dashboardPort)).toBe(true);
			expect(survivor.child.exitCode).toBeNull();

			const foreignResponse = await fetch(`http://${STATS_DASHBOARD_HOSTNAME}:${DEFAULT_PORT}`);
			expect(await foreignResponse.text()).toBe("foreign listener");
			survivor.child.kill();
			await survivor.child.exited;
			expect(await hasCurrentStatsDashboard(dashboardPort, STATS_DASHBOARD_HOSTNAME)).toBe(false);
		} finally {
			for (const child of [first.child, second.child]) {
				if (child.exitCode === null) child.kill();
				await child.exited;
			}
			foreign.stop(true);
		}
	},
	30_000,
);
