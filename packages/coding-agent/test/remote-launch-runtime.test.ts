import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	RemoteLaunchActor,
	RemoteLaunchCreateOptions,
	RemoteLaunchTrustedProject,
} from "../src/remote/launch-protocol";
import { RemoteLaunchRuntime } from "../src/remote/launch-runtime";
import { writeRemoteConfig } from "../src/remote/store";
import { trustLaunchProjects } from "../src/remote/launch-projects";

interface RelayFrame {
	v: 1;
	type: string;
	[key: string]: unknown;
}

class FakeRelay {
	readonly sockets = new Set<FakeWebSocket>();
	readonly registrations: RelayFrame[] = [];
	readonly notifications: RelayFrame[] = [];
	readonly results: RelayFrame[] = [];
	readonly directoryResults: RelayFrame[] = [];
	#connectionId = 0;

	add(socket: FakeWebSocket): void {
		this.sockets.add(socket);
	}

	remove(socket: FakeWebSocket): void {
		this.sockets.delete(socket);
	}

	receive(socket: FakeWebSocket, raw: string): void {
		const frame = JSON.parse(raw) as RelayFrame;
		switch (frame.type) {
			case "auth":
				socket.deliver({
					v: 1,
					type: "authenticated",
					id: frame.id,
					connectionId: `desktop-connection-${++this.#connectionId}`,
					identityId: "owner",
					name: "Owner",
					deviceId: "desktop",
					kind: "desktop",
					label: "Workstation",
					computer: { computerId: "computer-1", label: "Workstation", enabled: true },
				});
				break;
			case "launch_register":
				this.registrations.push(frame);
				socket.deliver({ v: 1, type: "ok", id: frame.id });
				break;
			case "launch_notify":
				this.notifications.push(frame);
				break;
			case "launch_result":
				this.results.push(frame);
				break;
			case "launch_directory_result":
				this.directoryResults.push(frame);
				break;
			default:
				throw new Error(`Unexpected fake relay frame: ${frame.type}`);
		}
	}

	route(type: string, actor: RemoteLaunchActor, payload: Record<string, unknown>): void {
		const socket = [...this.sockets].find(candidate => candidate.readyState === FakeWebSocket.OPEN);
		if (!socket) throw new Error("No live desktop connection.");
		socket.deliver({ v: 1, type, from: actor, payload });
	}
}

class FakeWebSocket extends EventTarget {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	readyState = FakeWebSocket.CONNECTING;
	readonly #relay: FakeRelay;

	constructor(_url: string, relay: FakeRelay) {
		super();
		this.#relay = relay;
		relay.add(this);
		queueMicrotask(() => {
			if (this.readyState !== FakeWebSocket.CONNECTING) return;
			this.readyState = FakeWebSocket.OPEN;
			this.dispatchEvent(new Event("open"));
		});
	}

	send(data: string): void {
		if (this.readyState !== FakeWebSocket.OPEN) throw new Error("fake socket is closed");
		this.#relay.receive(this, data);
	}

	close(): void {
		if (this.readyState === FakeWebSocket.CLOSED) return;
		this.readyState = FakeWebSocket.CLOSED;
		this.#relay.remove(this);
		this.dispatchEvent(new Event("close"));
	}

	deliver(frame: RelayFrame): void {
		if (this.readyState !== FakeWebSocket.OPEN) return;
		this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(frame) }));
	}
}

const originalWebSocket = globalThis.WebSocket;
let root: string | undefined;
let runtime: RemoteLaunchRuntime | undefined;
let runPromise: Promise<void> | undefined;

afterEach(async () => {
	runtime?.stop();
	await runPromise?.catch(() => {});
	runtime = undefined;
	runPromise = undefined;
	Reflect.set(globalThis, "WebSocket", originalWebSocket);
	if (root) await fs.rm(root, { recursive: true, force: true });
	root = undefined;
});

async function waitFor(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for fake relay state.");
		await new Promise(resolve => setTimeout(resolve, 5));
	}
}

async function startFixture(directoryMode: "owner" | "restricted" = "restricted", directoryRootCount = 0) {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-launch-runtime-"));
	const projectDir = path.join(root, "trusted");
	await fs.mkdir(projectDir);
	const rootPaths = [projectDir];
	for (let index = 1; index < directoryRootCount; index++) {
		const extraRoot = path.join(root, `trusted-${index}`);
		await fs.mkdir(extraRoot);
		rootPaths.push(extraRoot);
	}
	const trusted = await trustLaunchProjects(directoryRootCount > 0 ? rootPaths : [projectDir], root);
	const projects: RemoteLaunchTrustedProject[] = trusted.map(project => ({
		...project,
		models: ["provider/model-a"],
		effortsByModel: { "provider/model-a": ["off", "auto", "low"] },
	}));
	const startingDirectories: RemoteLaunchTrustedProject[] = directoryRootCount > 0 ? projects : [];
	await writeRemoteConfig(root, {
		address: "wss://127.0.0.1",
		identityId: "owner",
		deviceId: "desktop",
		name: "Owner",
		label: "Workstation",
		computer: { computerId: "computer-1", label: "Workstation", enabled: true },
		enabled: true,
		credentialStorage: "file",
		credential: "fixture-only",
	});

	const relay = new FakeRelay();
	Reflect.set(
		globalThis,
		"WebSocket",
		class extends FakeWebSocket {
			constructor(url: string) {
				super(url, relay);
			}
		},
	);
	const starts: RemoteLaunchCreateOptions[] = [];
	runtime = new RemoteLaunchRuntime({
		agentDir: root,
		projects,
		directoryMode,
		startingDirectories,
		initialDirectory: startingDirectories[0]?.directory ?? root,
		resolveDirectoryOptions: async () => ({
			models: ["provider/model-a"],
			effortsByModel: { "provider/model-a": ["off", "auto", "low"] },
		}),
		authorization: {
			isActive: () => true,
		},
		createManagedInstance: async options => {
			starts.push(options);
			return {
				instanceId: `instance-${starts.length}`,
				remoteInstanceId: `remote-instance-${starts.length}`,
				sessionId: `session-${starts.length}`,
				waitUntilRegistered: async () => {},
			};
		},
	});
	runPromise = runtime.start();
	await waitFor(() => relay.registrations.length === 1);
	return { relay, starts, project: projects[0]!, projects };
}

const owner: RemoteLaunchActor = {
	connectionId: "owner-phone",
	identityId: "owner",
	deviceId: "owner-phone",
	name: "Owner",
};
const guest: RemoteLaunchActor = {
	connectionId: "guest-phone",
	identityId: "guest",
	deviceId: "guest-phone",
	name: "Guest",
};

describe("Remote sessionless launcher", () => {
	test("starts owner requests directly and treats replay as the same one-shot result", async () => {
		const { relay, starts, project } = await startFixture();
		expect(relay.registrations[0]?.projects).toEqual([
			{
				projectId: project.projectId,
				label: project.label,
				models: ["provider/model-a"],
				effortsByModel: { "provider/model-a": ["off", "auto", "low"] },
			},
		]);
		expect(JSON.stringify(relay.registrations[0])).not.toContain(project.directory);
		const request = {
			type: "launch_request",
			id: "request-owner-1",
			computerId: "computer-1",
			projectId: project.projectId,
			expiresAt: Date.now() + 10_000,
		};
		relay.route("launch_request", owner, request);
		await waitFor(() => relay.results.length === 1);
		expect(relay.results[0]).toMatchObject({
			state: "started",
			requestId: request.id,
			sessionId: "session-1",
			instanceId: "remote-instance-1",
		});
		expect(starts).toHaveLength(1);
		expect(starts[0]).toMatchObject({
			projectDir: project.directory,
			projectIdentity: project.identity,
			ownerRequestId: request.id,
		});

		relay.route("launch_request", owner, request);
		await waitFor(() => relay.results.length === 2);
		expect(starts).toHaveLength(1);
		await runtime!.stop();
		await runPromise;
	});

	test("owner launcher browses, creates, selects and starts a directory by opaque ID", async () => {
		const { relay, starts } = await startFixture("owner");
		expect(relay.registrations[0]?.directoryMode).toBe("owner");
		for (let index = 0; index < 101; index++) {
			await fs.mkdir(path.join(root!, `page-${index.toString().padStart(3, "0")}`));
		}
		await fs.mkdir(path.join(root!, "a\\b"));
		await fs.mkdir(path.join(root!, "hidden\nname"));
		const listRequest = {
			type: "launch_directory_request",
			id: "directory-list-1",
			computerId: "computer-1",
			action: "list",
			expiresAt: Date.now() + 10_000,
		};
		relay.route("launch_directory_request", owner, listRequest);
		await waitFor(() => relay.directoryResults.length === 1);
		expect(relay.directoryResults[0]).toMatchObject({
			state: "ok",
			action: "list",
			path: root,
			offset: 0,
			hasMore: true,
		});
		expect(relay.directoryResults[0]).not.toHaveProperty("startingDirectories");
		const firstPageEntries = relay.directoryResults[0]?.entries as Array<{ name: string }> | undefined;
		expect(firstPageEntries).toHaveLength(100);
		const nextOffset = 100;
		relay.route("launch_directory_request", owner, {
			type: "launch_directory_request",
			id: "directory-list-2",
			computerId: "computer-1",
			action: "list",
			path: root,
			offset: nextOffset,
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.directoryResults.length === 2);
		expect(relay.directoryResults[1]).toMatchObject({
			state: "ok",
			action: "list",
			offset: nextOffset,
			hasMore: false,
		});
		const secondPageEntries = relay.directoryResults[1]?.entries as Array<{ name: string }> | undefined;
		expect(secondPageEntries).toHaveLength(4);
		const listedNames = [...(firstPageEntries ?? []), ...(secondPageEntries ?? [])].map(entry => entry.name);
		expect(listedNames).toContain("a\\b");
		expect(listedNames.some(name => name.includes("\n"))).toBe(false);

		const mkdirRequest = {
			type: "launch_directory_request",
			id: "directory-mkdir-1",
			computerId: "computer-1",
			action: "mkdir",
			path: root,
			name: "new-project",
			expiresAt: Date.now() + 10_000,
		};
		relay.route("launch_directory_request", owner, mkdirRequest);
		await waitFor(() => relay.directoryResults.length === 3);
		const createdPath = path.join(root!, "new-project");
		expect(relay.directoryResults[2]).toMatchObject({ state: "ok", action: "mkdir", path: createdPath });

		relay.route("launch_directory_request", owner, {
			type: "launch_directory_request",
			id: "directory-select-1",
			computerId: "computer-1",
			action: "select",
			path: createdPath,
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.directoryResults.length === 4);
		const selection = relay.directoryResults[3]!;
		expect(selection).toMatchObject({
			state: "ok",
			action: "select",
			path: createdPath,
			models: ["provider/model-a"],
		});
		expect(selection.directoryId).toEqual(expect.any(String));
		expect(JSON.stringify(relay.registrations[0])).not.toContain(createdPath);

		const request = {
			type: "launch_request",
			id: "directory-launch-1",
			computerId: "computer-1",
			directoryId: selection.directoryId,
			model: "provider/model-a",
			effort: "low",
			expiresAt: Date.now() + 10_000,
		};
		relay.route("launch_request", owner, request);
		await waitFor(() => relay.results.length === 1);
		expect(relay.results[0]).toMatchObject({
			state: "started",
			directoryId: selection.directoryId,
			sessionId: "session-1",
		});
		expect(starts).toHaveLength(1);
		expect(starts[0]).toMatchObject({
			projectDir: createdPath,
			projectIdentity: { dev: expect.any(Number), ino: expect.any(Number) },
		});
		await runtime!.stop();
		await runPromise;
	});

	test("explicit directories are starting shortcuts; owner can browse upward and launch a sibling", async () => {
		const { relay, starts, project, projects } = await startFixture("owner", 2);
		const secondShortcut = projects[1];
		if (!secondShortcut) throw new Error("Expected two starting shortcuts.");
		const sibling = path.join(root!, "sibling");
		await fs.mkdir(sibling);
		const symlink = path.join(project.directory, "sibling-link");
		await fs.symlink(sibling, symlink);

		relay.route("launch_directory_request", owner, {
			type: "launch_directory_request",
			id: "shortcut-list-initial",
			computerId: "computer-1",
			action: "list",
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.directoryResults.length === 1);
		expect(relay.directoryResults[0]).toMatchObject({
			state: "ok",
			path: project.directory,
			startingDirectories: [project.directory, secondShortcut.directory],
		});
		expect(relay.directoryResults[0]?.entries).toContainEqual(
			expect.objectContaining({ name: "sibling-link", path: symlink }),
		);
		expect(JSON.stringify(relay.registrations[0])).not.toContain(project.directory);

		relay.route("launch_directory_request", owner, {
			type: "launch_directory_request",
			id: "shortcut-list-parent",
			computerId: "computer-1",
			action: "list",
			path: root,
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.directoryResults.length === 2);
		expect(relay.directoryResults[1]).toMatchObject({ state: "ok", path: root });
		expect(relay.directoryResults[1]?.entries).toContainEqual(
			expect.objectContaining({ name: "sibling", path: sibling }),
		);
		expect(relay.directoryResults[1]).not.toHaveProperty("startingDirectories");

		const createdPath = path.join(sibling, "项目-雪龙");
		relay.route("launch_directory_request", owner, {
			type: "launch_directory_request",
			id: "shortcut-mkdir-sibling",
			computerId: "computer-1",
			action: "mkdir",
			path: sibling,
			name: "项目-雪龙",
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.directoryResults.length === 3);
		expect(relay.directoryResults[2]).toMatchObject({ state: "ok", path: createdPath });

		relay.route("launch_directory_request", owner, {
			type: "launch_directory_request",
			id: "shortcut-select-sibling",
			computerId: "computer-1",
			action: "select",
			path: createdPath,
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.directoryResults.length === 4);
		const selection = relay.directoryResults[3]!;
		expect(selection).toMatchObject({
			state: "ok",
			path: createdPath,
			models: ["provider/model-a"],
		});
		const request = {
			type: "launch_request",
			id: "shortcut-launch-sibling",
			computerId: "computer-1",
			directoryId: selection.directoryId,
			model: "provider/model-a",
			effort: "low",
			expiresAt: Date.now() + 10_000,
		};
		relay.route("launch_request", owner, request);
		await waitFor(() => relay.results.length === 1);
		expect(relay.results[0]).toMatchObject({ state: "started", directoryId: selection.directoryId });
		expect(starts[0]).toMatchObject({ projectDir: createdPath, model: "provider/model-a", effort: "low" });
		await runtime!.stop();
		await runPromise;
	});

	test("initial list errors still return the explicit starting shortcuts", async () => {
		const { relay, project, projects } = await startFixture("owner", 2);
		const secondShortcut = projects[1];
		if (!secondShortcut) throw new Error("Expected a second starting shortcut.");
		await fs.rename(project.directory, `${project.directory}.moved`);
		relay.route("launch_directory_request", owner, {
			type: "launch_directory_request",
			id: "shortcut-list-initial-error",
			computerId: "computer-1",
			action: "list",
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.directoryResults.length === 1);
		expect(relay.directoryResults[0]).toMatchObject({
			state: "rejected",
			startingDirectories: [project.directory, secondShortcut.directory],
		});

		relay.route("launch_directory_request", owner, {
			type: "launch_directory_request",
			id: "shortcut-list-second",
			computerId: "computer-1",
			action: "list",
			path: secondShortcut.directory,
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.directoryResults.length === 2);
		expect(relay.directoryResults[1]).toMatchObject({ state: "ok", path: secondShortcut.directory });
	});

	test("restricted launcher rejects directory requests and dynamic launches cannot use stale or invalid options", async () => {
		const { relay, starts, project } = await startFixture();
		relay.route("launch_directory_request", owner, {
			type: "launch_directory_request",
			id: "restricted-directory-list",
			computerId: "computer-1",
			action: "list",
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.directoryResults.length === 1);
		expect(relay.directoryResults[0]).toMatchObject({ state: "rejected" });

		relay.route("launch_request", owner, {
			type: "launch_request",
			id: "restricted-directory-launch",
			computerId: "computer-1",
			directoryId: "unknown-directory-id",
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.results.length === 1);
		expect(relay.results[0]).toMatchObject({ state: "rejected", directoryId: "unknown-directory-id" });
		expect(starts).toHaveLength(0);
		expect(project).toBeDefined();
		await runtime!.stop();
		await runPromise;
	});

	test("dynamic launch selections reject invalid options and inode replacement", async () => {
		const { relay, starts } = await startFixture("owner");
		const directory = path.join(root!, "selected");
		await fs.mkdir(directory);
		await fs.chmod(directory, 0o300);
		relay.route("launch_directory_request", owner, {
			type: "launch_directory_request",
			id: "directory-select-stale",
			computerId: "computer-1",
			action: "select",
			path: directory,
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.directoryResults.length === 1);
		const directoryId = relay.directoryResults[0]?.directoryId;
		expect(directoryId).toEqual(expect.any(String));

		relay.route("launch_request", owner, {
			type: "launch_request",
			id: "directory-invalid-options",
			computerId: "computer-1",
			directoryId,
			model: "provider/not-listed",
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.results.length === 1);
		expect(relay.results[0]).toMatchObject({ state: "rejected" });
		expect(starts).toHaveLength(0);

		const replacedDirectory = `${directory}.old`;
		await fs.rename(directory, replacedDirectory);
		await fs.chmod(replacedDirectory, 0o700);
		await fs.mkdir(directory);
		relay.route("launch_request", owner, {
			type: "launch_request",
			id: "directory-replaced",
			computerId: "computer-1",
			directoryId,
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.results.length === 2);
		expect(relay.results[1]).toMatchObject({ state: "rejected" });
		expect(starts).toHaveLength(0);
		await runtime!.stop();
		await runPromise;
	});

	test("non-owner needs one owner decision; request and decision replays never create twice", async () => {
		const { relay, starts, project } = await startFixture("owner");
		const request = {
			type: "launch_request",
			id: "request-guest-1",
			computerId: "computer-1",
			projectId: project.projectId,
			expiresAt: Date.now() + 10_000,
			model: "provider/model-a",
			effort: "low",
		};
		relay.route("launch_request", guest, request);
		await waitFor(() => relay.notifications.length === 1);
		expect(relay.notifications[0]).toMatchObject({
			requestId: request.id,
			projectId: project.projectId,
			expiresAt: request.expiresAt,
		});
		expect(starts).toHaveLength(0);
		relay.route("launch_decide", guest, {
			type: "launch_decide",
			id: "decision-guest",
			requestId: request.id,
			decision: "allow",
		});
		await new Promise(resolve => setTimeout(resolve, 5));
		expect(starts).toHaveLength(0);

		const decision = {
			type: "launch_decide",
			id: "decision-owner",
			requestId: request.id,
			decision: "allow",
		};
		relay.route("launch_decide", owner, decision);
		await waitFor(() => relay.results.length === 1);
		expect(relay.results[0]).toMatchObject({ state: "started", requestId: request.id });
		expect(starts).toHaveLength(1);
		relay.route("launch_decide", owner, decision);
		relay.route("launch_request", guest, request);
		await new Promise(resolve => setTimeout(resolve, 5));
		expect(starts).toHaveLength(1);
		await runtime!.stop();
		await runPromise;
	});

	test("default-only fixed projects keep guest approval and start with computer defaults", async () => {
		const { relay, starts, project } = await startFixture("owner");
		project.models = [];
		project.effortsByModel = {};
		relay.route("launch_request", guest, {
			type: "launch_request",
			id: "request-default-only",
			computerId: "computer-1",
			projectId: project.projectId,
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.notifications.length === 1);
		expect(starts).toHaveLength(0);
		relay.route("launch_decide", owner, {
			type: "launch_decide",
			id: "decision-default-only",
			requestId: "request-default-only",
			decision: "allow",
		});
		await waitFor(() => relay.results.length === 1);
		expect(relay.results[0]).toMatchObject({ state: "started", requestId: "request-default-only" });
		expect(starts[0]).toMatchObject({ projectDir: project.directory });
		expect(starts[0]?.model).toBeUndefined();
		expect(starts[0]?.effort).toBeUndefined();
		await runtime!.stop();
		await runPromise;
	});

	test("denies invalid model/effort combinations and changed trusted directories", async () => {
		const { relay, starts, project } = await startFixture();
		relay.route("launch_request", owner, {
			type: "launch_request",
			id: "request-invalid-effort",
			computerId: "computer-1",
			projectId: project.projectId,
			expiresAt: Date.now() + 10_000,
			model: "provider/model-a",
			effort: "xhigh",
		});
		await waitFor(() => relay.results.length === 1);
		expect(relay.results[0]).toMatchObject({ state: "rejected", requestId: "request-invalid-effort" });
		expect(starts).toHaveLength(0);

		await fs.rename(project.directory, `${project.directory}.saved`);
		await fs.symlink("/etc", project.directory);
		relay.route("launch_request", owner, {
			type: "launch_request",
			id: "request-swapped-path",
			computerId: "computer-1",
			projectId: project.projectId,
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.results.length === 2);
		expect(relay.results[1]).toMatchObject({ state: "rejected", requestId: "request-swapped-path" });
		expect(starts).toHaveLength(0);
		await runtime!.stop();
		await runPromise;
	});

	test("uses the relay-authored deadline and rejects an already-expired request", async () => {
		const { relay, starts, project } = await startFixture();
		relay.route("launch_request", guest, {
			type: "launch_request",
			id: "request-expired",
			computerId: "computer-1",
			projectId: project.projectId,
			expiresAt: Date.now() - 1,
		});
		await waitFor(() => relay.results.length === 1);
		expect(relay.results[0]).toMatchObject({ state: "expired", requestId: "request-expired" });
		expect(starts).toHaveLength(0);
		await runtime!.stop();
		await runPromise;
	});

	test("owner denial is terminal and a replay cannot start the pending guest request", async () => {
		const { relay, starts, project } = await startFixture();
		const request = {
			type: "launch_request",
			id: "request-denied",
			computerId: "computer-1",
			projectId: project.projectId,
			expiresAt: Date.now() + 10_000,
		};
		relay.route("launch_request", guest, request);
		await waitFor(() => relay.notifications.length === 1);
		const decision = {
			type: "launch_decide",
			id: "decision-deny",
			requestId: request.id,
			decision: "deny",
		};
		relay.route("launch_decide", owner, decision);
		await waitFor(() => relay.results.length === 1);
		expect(relay.results[0]).toMatchObject({ state: "denied", requestId: request.id });

		relay.route("launch_decide", owner, { ...decision, id: "decision-replay", decision: "allow" });
		relay.route("launch_request", guest, request);
		await new Promise(resolve => setTimeout(resolve, 5));
		expect(starts).toHaveLength(0);
		await runtime!.stop();
		await runPromise;
	});

	test("manual shutdown rejects pending owner approval without creating a session", async () => {
		const { relay, starts, project } = await startFixture();
		relay.route("launch_request", guest, {
			type: "launch_request",
			id: "request-pending",
			computerId: "computer-1",
			projectId: project.projectId,
			expiresAt: Date.now() + 10_000,
		});
		await waitFor(() => relay.notifications.length === 1);
		runtime!.stop("manual shutdown");
		await runPromise;
		expect(relay.results).toContainEqual(
			expect.objectContaining({ state: "cancelled", requestId: "request-pending" }),
		);
		expect(starts).toHaveLength(0);
	});
});
