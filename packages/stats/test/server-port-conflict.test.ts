import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { networkInterfaces } from "node:os";
import * as os from "node:os";
import * as path from "node:path";
import { connect, type Subprocess } from "bun";
import {
	STATS_DASHBOARD_HEADER,
	STATS_DASHBOARD_HOSTNAME,
	STATS_DASHBOARD_HOSTNAME_HEADER,
	STATS_DASHBOARD_SECURITY_VERSION,
} from "../src/port-conflict";
import { startServer } from "../src/server";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-port-conflict-");

/**
 * Directly probe a TCP endpoint, bypassing any configured HTTP proxy so the
 * loopback-only bind is asserted against the real listener rather than a proxy
 * response. Resolves true when the connection is accepted, false when refused or
 * unanswered: a firewall in stealth mode drops the SYN to a closed port instead of
 * refusing it, and an unanswered SYN raises no event to await or fake clock to
 * advance, so a real one-second bound keeps the probe inside the test timeout.
 */
async function tcpConnects(hostname: string, port: number): Promise<boolean> {
	const attempt = connect({ hostname, port, socket: { data() {}, open() {}, close() {}, error() {} } }).then(
		socket => {
			socket.end();
			return true;
		},
		() => false,
	);
	return Promise.race([attempt, Bun.sleep(1_000).then(() => false)]);
}
function getNonLoopbackHostname(): string | undefined {
	const interfaces = networkInterfaces();
	for (const name in interfaces) {
		for (const address of interfaces[name] ?? []) {
			if (address.family === "IPv4" && !address.internal) return address.address;
		}
	}
	return undefined;
}

const holderProcesses: Array<Subprocess<"ignore", "pipe", "pipe">> = [];

/** A loopback port that was free a moment ago. */
function reservePort(): number {
	const reservation = Bun.serve({ port: 0, hostname: STATS_DASHBOARD_HOSTNAME, fetch: () => new Response("") });
	const port = reservation.port;
	reservation.stop(true);
	return port;
}

async function startBunHolder(responseExpr: string, options?: { hostname?: string; statsOwned?: boolean }) {
	const hostname = options?.hostname ?? STATS_DASHBOARD_HOSTNAME;
	const port = reservePort();

	const source = `Bun.serve({ port: ${port}, hostname: "${hostname}", fetch: () => ${responseExpr} }); process.stdout.write("ready"); await Promise.withResolvers().promise;`;
	const args = [process.execPath, "-e", source];
	if (options?.statsOwned) args.push("omp-stats");
	const child = Bun.spawn(args, {
		// The isolated environment, passed explicitly: a child must never resolve the user's stats database.
		env: { ...process.env },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	holderProcesses.push(child);

	const reader = child.stdout.getReader();
	const ready = await reader.read();
	reader.releaseLock();
	if (!ready.done && new TextDecoder().decode(ready.value) === "ready") {
		return { child, port };
	}

	await child.exited;
	const stderr = await new Response(child.stderr).text();
	throw new Error(`Holder failed to listen on port ${port}: ${stderr}`);
}

function startDashboardContender(port: number, directory: string, id: "first" | "second") {
	const moduleUrl = new URL("../src/server.ts", import.meta.url).href;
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
		env: { ...process.env, STATS_RACE_DIR: directory, STATS_RACE_ID: id },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	holderProcesses.push(child);
	const reader = child.stdout.getReader();
	let buffered = "";
	const readLine = async (): Promise<string> => {
		while (!buffered.includes("\n")) {
			const { done, value } = await reader.read();
			if (done) throw new Error(`Dashboard contender ${id} exited before reporting: ${child.exitCode}`);
			buffered += new TextDecoder().decode(value);
		}
		const end = buffered.indexOf("\n");
		const line = buffered.slice(0, end);
		buffered = buffered.slice(end + 1);
		return line;
	};
	return { child, readLine };
}

/** Assert that a current, same-origin-only dashboard answers on `port`, bound to `boundHostname` when given. */
async function expectCurrentDashboard(port: number, boundHostname?: string): Promise<void> {
	const response = await fetch(`http://${STATS_DASHBOARD_HOSTNAME}:${port}/api/stats/models`);
	expect(response.status).toBe(200);
	expect(response.headers.get(STATS_DASHBOARD_HEADER)).toBe(STATS_DASHBOARD_SECURITY_VERSION);
	expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
	if (boundHostname) expect(response.headers.get(STATS_DASHBOARD_HOSTNAME_HEADER)).toBe(boundHostname);
	await response.body?.cancel();
}

afterEach(async () => {
	for (const child of holderProcesses) {
		if (child.exitCode === null) child.kill();
		await child.exited;
	}
	holderProcesses.length = 0;
});

describe("startServer access", () => {
	it("only serves loopback requests without cross-origin access", async () => {
		const server = await startServer(0);

		try {
			expect(server.hostname).toBe(STATS_DASHBOARD_HOSTNAME);
			await expectCurrentDashboard(server.port, STATS_DASHBOARD_HOSTNAME);

			const nonLoopbackHostname = getNonLoopbackHostname();
			expect(await tcpConnects(server.hostname, server.port)).toBe(true);
			if (nonLoopbackHostname) expect(await tcpConnects(nonLoopbackHostname, server.port)).toBe(false);
		} finally {
			server.stop();
		}
	});

	it("serves non-loopback requests only when explicitly requested", async () => {
		const nonLoopbackHostname = getNonLoopbackHostname();
		if (!nonLoopbackHostname) return;

		const server = await startServer(0, "0.0.0.0");

		try {
			expect(server.hostname).toBe("0.0.0.0");
			expect(await tcpConnects(nonLoopbackHostname, server.port)).toBe(true);
			await expectCurrentDashboard(server.port, "0.0.0.0");
		} finally {
			server.stop();
		}
	});
});

describe("startServer port conflicts", () => {
	it("returns the live in-process handle when started twice on the same port", async () => {
		// Start on an explicit port so the memo applies.
		const port = reservePort();
		const first = await startServer(port);
		try {
			// Regression: the second start used to probe our own port and could
			// dead-end in "Port X is held by the current process".
			expect(await startServer(port)).toBe(first);
		} finally {
			first.stop();
		}
	});

	it("reuses a live stats dashboard identified by its header", async () => {
		const existing = Bun.serve({
			port: 0,
			hostname: STATS_DASHBOARD_HOSTNAME,
			fetch: request =>
				request.method === "OPTIONS"
					? new Response(null, {
							headers: {
								[STATS_DASHBOARD_HEADER]: STATS_DASHBOARD_SECURITY_VERSION,
								[STATS_DASHBOARD_HOSTNAME_HEADER]: STATS_DASHBOARD_HOSTNAME,
							},
						})
					: new Response("The identity probe must not query the stats API", { status: 500 }),
		});

		try {
			const server = await startServer(existing.port);
			expect([server.port, server.reused]).toEqual([existing.port, true]);
			server.stop();

			// The existing dashboard is untouched: it still answers on the port.
			const response = await fetch(`http://${STATS_DASHBOARD_HOSTNAME}:${existing.port}/`, { method: "OPTIONS" });
			expect(response.status).toBe(200);
			expect(response.headers.get(STATS_DASHBOARD_HEADER)).toBe(STATS_DASHBOARD_SECURITY_VERSION);
			await response.body?.cancel();
		} finally {
			existing.stop(true);
		}
	});

	it("coalesces a real process race and takes over when the first owner exits", async () => {
		const port = reservePort();
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stats-race-"));
		const first = startDashboardContender(port, directory, "first");
		const second = startDashboardContender(port, directory, "second");
		try {
			const markers = ["first.ready", "second.ready"].map(name => path.join(directory, name));
			const markerDeadline = Date.now() + 5_000;
			while (Date.now() < markerDeadline) {
				const ready = await Promise.all(
					markers.map(file =>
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
					markers.map(file =>
						fs.stat(file).then(
							() => true,
							() => false,
						),
					),
				),
			).toEqual([true, true]);
			await Bun.write(path.join(directory, "release"), "go");

			const results = await Promise.all(
				[first, second].map(async contender => {
					const line = await Promise.race([
						contender.readLine(),
						Bun.sleep(10_000).then(() => {
							throw new Error("Dashboard process race did not settle");
						}),
					]);
					return { contender, ...(JSON.parse(line) as { port: number; reused: boolean }) };
				}),
			);
			expect(results.map(result => result.port)).toEqual([port, port]);
			expect(results.map(result => result.reused).sort()).toEqual([false, true]);

			const owner = results.find(result => !result.reused)!.contender;
			const survivor = results.find(result => result.reused)!.contender;
			owner.child.kill();
			await owner.child.exited;

			let currentDashboard = false;
			const takeoverDeadline = Date.now() + 8_000;
			while (!currentDashboard && Date.now() < takeoverDeadline) {
				try {
					const response = await fetch(`http://${STATS_DASHBOARD_HOSTNAME}:${port}/`, { method: "OPTIONS" });
					currentDashboard =
						response.headers.get(STATS_DASHBOARD_HEADER) === STATS_DASHBOARD_SECURITY_VERSION &&
						response.headers.get(STATS_DASHBOARD_HOSTNAME_HEADER) === STATS_DASHBOARD_HOSTNAME;
					await response.body?.cancel();
				} catch {}
				if (!currentDashboard) await Bun.sleep(50);
			}

			expect(currentDashboard).toBe(true);
			expect(survivor.child.exitCode).toBeNull();
		} finally {
			for (const child of [first.child, second.child]) {
				if (child.exitCode === null) child.kill();
				await child.exited;
			}
			await fs.rm(directory, { recursive: true, force: true });
		}
	}, 20_000);

	it("reuses a live dashboard that answers slowly while it ingests", async () => {
		// The identity probe is OPTIONS, so page-independent ownership checks do
		// not need a database request even while the dashboard is busy.
		const headers = `{ "${STATS_DASHBOARD_HEADER}": "${STATS_DASHBOARD_SECURITY_VERSION}", "${STATS_DASHBOARD_HOSTNAME_HEADER}": "${STATS_DASHBOARD_HOSTNAME}" }`;
		const holder = await startBunHolder(`Bun.sleep(1_000).then(() => new Response(null, { headers: ${headers} }))`);

		const server = await startServer(holder.port);
		expect(server.port).toBe(holder.port);
		expect(holder.child.exitCode).toBeNull();
	});

	it.each([
		{
			name: "a version 1 dashboard without command identity",
			response: `Response.json([], { headers: { "${STATS_DASHBOARD_HEADER}": "1", "Access-Control-Allow-Origin": "*" } })`,
			hostname: "0.0.0.0",
			statsOwned: false,
		},
		{ name: "a headerless legacy dashboard", response: "Response.json([])", hostname: undefined, statsOwned: true },
		{
			name: "a confirmed stats listener that fails the probe",
			response: 'new Response("holder", { status: 404 })',
			hostname: undefined,
			statsOwned: true,
		},
	])("leaves $name alone and serves on an ephemeral port", async ({ response, hostname, statsOwned }) => {
		const holder = await startBunHolder(response, { hostname, statsOwned });
		const server = await startServer(holder.port);
		try {
			expect(server.port).not.toBe(holder.port);
			expect(holder.child.exitCode).toBeNull();
			await expectCurrentDashboard(server.port);
		} finally {
			server.stop();
		}
	});

	it.each([
		{
			name: "a newer dashboard without command identity",
			response: `Response.json([], { headers: { "${STATS_DASHBOARD_HEADER}": "${Number(STATS_DASHBOARD_SECURITY_VERSION) + 1}" } })`,
			statsOwned: false,
		},
		{ name: "a foreign 200 responder", response: 'Response.json({ app: "spa" })', statsOwned: false },
		{
			name: "an unrelated Bun listener that fails the probe",
			response: 'new Response("foreign", { status: 404 })',
			statsOwned: false,
		},
		// Never answering is what a dashboard stalled mid-ingest looks like; stopping it would kill a live `omp stats`.
		{ name: "a stats listener that never answers", response: "Promise.withResolvers().promise", statsOwned: true },
	])(
		"serves on an ephemeral port beside $name",
		async ({ response, statsOwned }) => {
			const holder = await startBunHolder(response, { statsOwned });
			const server = await startServer(holder.port);
			try {
				expect(server.port).not.toBe(holder.port);
				expect(holder.child.exitCode).toBeNull();
				await expectCurrentDashboard(server.port);
			} finally {
				server.stop();
			}
		},
		10_000,
	);
});
