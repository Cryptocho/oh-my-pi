import * as fs from "node:fs/promises";
import * as syncFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { formatModelStringWithRouting } from "../config/model-resolver";
import {
	connectManagedTerminal,
	MANAGED_TERMINAL_ENV_KEYS,
	probeManagedTerminalStatus,
	type ManagedTerminalProbeResult,
} from "./attach-terminal";
import { AUTO_THINKING } from "../thinking/levels";

const INSTANCE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STARTUP_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 40;
const ROOT_NAME = `omp-attach-${process.getuid?.() ?? "user"}`;
const METADATA_FILE = "instance.json";
const CLAIM_FILE = "registration.claim";
const READY_FILE = "registration.json";
const FAILURE_FILE = "startup-failure.json";

export interface ManagedLaunchRequest {
	projectDir: string;
	projectIdentity: { dev: number; ino: number };
	model?: string;
	effort?: string;
	/** Local request correlation only; never included in child argv or environment. */
	ownerRequestId: string;
	signal?: AbortSignal;
}

export interface ManagedInstanceHandle {
	/** Random ID of the private instance directory and its live OMP process. */
	readonly instanceId: string;
	/** ID acknowledged by the Remote relay; different from the local managed instance ID. */
	readonly remoteInstanceId: string;
	/** The session ID reported by the real child after InteractiveMode initialization. */
	readonly sessionId: string;
	/** Idempotently re-check that the registered process is still live. */
	waitUntilRegistered(): Promise<void>;
}

export interface ManagedLaunchOptions {
	models: readonly string[];
	/** Exact session-selector effort choices for each qualified provider/model ID. */
	effortsByModel: Readonly<Record<string, readonly string[]>>;
}

export interface ManagedInstanceSummary {
	instanceId: string;
	sessionId: string;
	projectDir: string;
	createdAt: string;
	title?: string;
	status: "active" | "idle";
	model?: string;
	effort?: string;
}

export interface ManagedInstanceState {
	title?: string;
	status: "active" | "idle";
	model?: string;
	effort?: string;
}

interface InstanceMetadata {
	version: 1;
	instanceId: string;
	sessionId: string;
	terminalTransport?: "socket-v1";
	projectDir: string;
	projectIdentity: { dev: number; ino: number };
	model?: string;
	effort?: string;
	createdAt: string;
	title?: string;
	status?: "active" | "idle";
}

interface Registration {
	sessionId: string;
	remoteInstanceId: string;
}

type ManagedStartupFailureCode =
	| "setup-required"
	| "config-review-required"
	| "worktree-decision-required"
	| "project-changed"
	| "remote-registration-failed"
	| "startup-failed";

const STARTUP_FAILURE_MESSAGES: Readonly<Record<ManagedStartupFailureCode, string>> = {
	"setup-required": "Run OMP interactively once to complete setup before creating managed sessions.",
	"config-review-required": "Review inherited OMP project configuration locally before creating managed sessions.",
	"worktree-decision-required":
		"Resolve the configured startup worktree prompt locally before creating managed sessions.",
	"project-changed": "The authorized project directory changed before the session started.",
	"remote-registration-failed": "The new OMP session could not register with OMP Remote, so it was not started.",
	"startup-failed": "The managed OMP process failed before it registered.",
};

interface BackendOptions {
	/** Internal test seam. Production callers use the private per-user runtime directory. */
	rootDir?: string;
	startupTimeoutMs?: number;
}

interface ManagedProcess {
	child: Bun.Subprocess;
	exited: boolean;
	done: Promise<number>;
}

function qualifiedModelId(model: Model): string {
	return formatModelStringWithRouting(model);
}

/**
 * Selector choices for a sessionless launcher, using the same model metadata and
 * configured-effort helper that a live session uses.
 */
export function getManagedLaunchOptions(models: readonly Model[]): ManagedLaunchOptions {
	const effortsByModel: Record<string, readonly string[]> = {};
	for (const model of models) {
		if (!model.reasoning) {
			effortsByModel[qualifiedModelId(model)] = [];
			continue;
		}
		effortsByModel[qualifiedModelId(model)] = [
			ThinkingLevel.Off,
			AUTO_THINKING,
			...getSupportedEfforts(model).map(String),
		];
	}
	return { models: models.map(qualifiedModelId), effortsByModel };
}

function runtimeRoot(options: BackendOptions): string {
	if (options.rootDir) return path.resolve(options.rootDir);
	const runtimeBase = process.env.XDG_RUNTIME_DIR || os.tmpdir();
	return path.join(path.resolve(runtimeBase), ROOT_NAME);
}

function assertPrivateDirectory(stat: {
	isDirectory(): boolean;
	isSymbolicLink(): boolean;
	uid: number;
	mode: number;
}): void {
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Managed instance path is not a directory.");
	const uid = process.getuid?.();
	if (uid !== undefined && stat.uid !== uid) throw new Error("Managed instance path is owned by another user.");
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
	const stat = await fs.lstat(directory);
	assertPrivateDirectory(stat);
	if ((stat.mode & 0o077) !== 0) await fs.chmod(directory, 0o700);
}

async function ensurePrivateRoot(rootDir: string): Promise<void> {
	await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
	await ensurePrivateDirectory(rootDir);
}

function ensurePrivateDirectorySync(directory: string): void {
	const stat = syncFs.lstatSync(directory);
	assertPrivateDirectory(stat);
	if ((stat.mode & 0o077) !== 0) syncFs.chmodSync(directory, 0o700);
}

function assertUnixManagedRuntime(): void {
	if (process.platform === "win32" || process.getuid === undefined) {
		throw new Error("Managed instances require Unix-domain sockets.");
	}
}

/** Fail during local privilege setup, not after a phone request arrives. */
export function assertManagedAttachAvailable(): void {
	assertUnixManagedRuntime();
}

function socketPathAt(rootDir: string, instanceId: string): string {
	if (!INSTANCE_ID_RE.test(instanceId)) throw new Error("Invalid managed instance ID.");
	return path.join(terminalSocketRoot(rootDir), `${instanceId}.sock`);
}

function terminalSocketRoot(rootDir: string): string {
	const runtimeKey = createHash("sha256").update(path.resolve(rootDir)).digest("hex").slice(0, 16);
	const uid = process.getuid?.() ?? "user";
	return path.join("/tmp", `omp-t-${uid}-${runtimeKey}`);
}

/** Return the local terminal endpoint for one managed process. */
export function managedSocketPath(instanceId: string): string {
	return socketPathAt(runtimeRoot({}), instanceId);
}

function trackManagedProcess(child: Bun.Subprocess): ManagedProcess {
	const processRecord: ManagedProcess = {
		child,
		exited: false,
		done: child.exited,
	};
	void processRecord.done.then(() => {
		processRecord.exited = true;
	});
	return processRecord;
}

async function terminalStatus(rootDir: string, instanceId: string): Promise<ManagedTerminalProbeResult> {
	try {
		await ensurePrivateDirectory(terminalSocketRoot(rootDir));
		return await probeManagedTerminalStatus(socketPathAt(rootDir, instanceId));
	} catch {
		return "unknown";
	}
}

async function removeManagedSocket(rootDir: string, instanceId: string): Promise<void> {
	const socketPath = socketPathAt(rootDir, instanceId);
	try {
		const stat = await fs.lstat(socketPath);
		const uid = process.getuid?.();
		if (!stat.isSocket() || (uid !== undefined && stat.uid !== uid)) {
			throw new Error("Managed terminal endpoint is not an owned Unix socket.");
		}
		await fs.unlink(socketPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

async function removeManagedInstance(rootDir: string, instanceId: string): Promise<void> {
	await removeManagedSocket(rootDir, instanceId);
	await fs.rm(path.join(rootDir, instanceId), { recursive: true, force: true });
}

function writeCancelClaimSync(instanceDir: string): boolean {
	try {
		const fd = syncFs.openSync(path.join(instanceDir, CLAIM_FILE), "wx", 0o600);
		try {
			syncFs.writeFileSync(fd, "cancelled\n");
		} finally {
			syncFs.closeSync(fd);
		}
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

async function readMetadata(instanceDir: string): Promise<InstanceMetadata | undefined> {
	try {
		const metadata = JSON.parse(await fs.readFile(path.join(instanceDir, METADATA_FILE), "utf8")) as InstanceMetadata;
		if (
			metadata.version !== 1 ||
			!INSTANCE_ID_RE.test(metadata.instanceId) ||
			!SESSION_ID_RE.test(metadata.sessionId) ||
			typeof metadata.projectDir !== "string" ||
			typeof metadata.projectIdentity?.dev !== "number" ||
			typeof metadata.projectIdentity?.ino !== "number" ||
			typeof metadata.createdAt !== "string" ||
			(metadata.terminalTransport !== undefined && metadata.terminalTransport !== "socket-v1")
		) {
			return undefined;
		}
		return metadata;
	} catch {
		return undefined;
	}
}

async function readRegistration(instanceDir: string): Promise<Registration | "cancelled" | undefined> {
	try {
		const claim = await fs.readFile(path.join(instanceDir, CLAIM_FILE), "utf8");
		if (claim.trim() === "cancelled") return "cancelled";
		if (claim.trim() !== "registered") return undefined;
		const registration = JSON.parse(await fs.readFile(path.join(instanceDir, READY_FILE), "utf8")) as Registration;
		if (!SESSION_ID_RE.test(registration.sessionId) || !INSTANCE_ID_RE.test(registration.remoteInstanceId)) {
			return undefined;
		}
		return registration;
	} catch {
		return undefined;
	}
}

/** Construct only the executable/internal-command argv; request fields stay in the private descriptor file. */
function internalChildArgv(instanceId: string): string[] {
	const executable = process.execPath;
	const argv = [executable];
	const entry = process.argv[1];
	if (entry && /\.(?:[cm]?[jt]sx?)$/i.test(entry)) argv.push(path.resolve(entry));
	argv.push("attach", "--__managed-child", instanceId);
	return argv;
}

function claimRegisteredSync(instanceDir: string, sessionId: string, remoteInstanceId: string): void {
	const readyPath = path.join(instanceDir, READY_FILE);
	const readyTemp = `${readyPath}.${process.pid}.tmp`;
	syncFs.writeFileSync(readyTemp, JSON.stringify({ sessionId, remoteInstanceId } satisfies Registration), {
		mode: 0o600,
		flag: "wx",
	});
	syncFs.renameSync(readyTemp, readyPath);

	try {
		const fd = syncFs.openSync(path.join(instanceDir, CLAIM_FILE), "wx", 0o600);
		try {
			syncFs.writeFileSync(fd, "registered\n");
		} finally {
			syncFs.closeSync(fd);
		}
	} catch (error) {
		try {
			syncFs.unlinkSync(readyPath);
		} catch {
			// The cancelled launch owns the claim; no registration was published.
		}
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			throw new Error("Managed instance launch was cancelled before registration.");
		}
		throw error;
	}
}

/**
 * Called only by the hidden child command after the real InteractiveMode has
 * initialized. The exclusive claim is the registration/cancellation boundary.
 */
export function registerManagedInstanceReady(instanceId: string, sessionId: string, remoteInstanceId: string): void {
	if (!INSTANCE_ID_RE.test(instanceId)) throw new Error("Invalid managed instance ID.");
	if (!SESSION_ID_RE.test(sessionId) || !INSTANCE_ID_RE.test(remoteInstanceId)) {
		throw new Error("The managed OMP and Remote instance IDs are invalid.");
	}
	const rootDir = runtimeRoot({});
	const instanceDir = path.join(rootDir, instanceId);
	ensurePrivateDirectorySync(rootDir);
	ensurePrivateDirectorySync(instanceDir);
	const metadata = syncFs.readFileSync(path.join(instanceDir, METADATA_FILE), "utf8");
	const parsed = JSON.parse(metadata) as InstanceMetadata;
	if (
		parsed.instanceId !== instanceId ||
		parsed.version !== 1 ||
		parsed.sessionId !== sessionId ||
		parsed.terminalTransport !== "socket-v1"
	) {
		throw new Error("Managed instance metadata did not match.");
	}
	claimRegisteredSync(instanceDir, sessionId, remoteInstanceId);
}

function startupFailureCode(error: unknown): ManagedStartupFailureCode {
	const message = error instanceof Error ? error.message : "";
	if (message.includes("Complete OMP's interactive setup locally")) return "setup-required";
	if (message.includes("Review inherited project configuration locally")) return "config-review-required";
	if (message.includes("Resolve the startup worktree prompt locally")) return "worktree-decision-required";
	if (message.includes("authorized project directory changed")) return "project-changed";
	if (message.includes("Remote") || message.includes("relay")) return "remote-registration-failed";
	return "startup-failed";
}

function recordManagedStartupFailure(instanceId: string, error: unknown): void {
	if (!INSTANCE_ID_RE.test(instanceId)) return;
	const instanceDir = path.join(runtimeRoot({}), instanceId);
	const failurePath = path.join(instanceDir, FAILURE_FILE);
	const tempPath = `${failurePath}.${process.pid}.tmp`;
	try {
		syncFs.writeFileSync(tempPath, JSON.stringify({ code: startupFailureCode(error) }), {
			mode: 0o600,
			flag: "w",
		});
		syncFs.renameSync(tempPath, failurePath);
	} catch {
		// The creator's timeout still provides a safe fallback when the sidecar cannot be written.
	}
}

async function managedStartupFailure(instanceDir: string): Promise<string | undefined> {
	try {
		const value = JSON.parse(await fs.readFile(path.join(instanceDir, FAILURE_FILE), "utf8")) as { code?: string };
		if (value.code && value.code in STARTUP_FAILURE_MESSAGES) {
			return STARTUP_FAILURE_MESSAGES[value.code as ManagedStartupFailureCode];
		}
	} catch {
		// A running child has no failure sidecar.
	}
	return undefined;
}

/** Update the live-session facts displayed by the attach picker. */
export function updateManagedInstanceState(instanceId: string, state: ManagedInstanceState): void {
	if (!INSTANCE_ID_RE.test(instanceId)) throw new Error("Invalid managed instance ID.");
	const rootDir = runtimeRoot({});
	const instanceDir = path.join(rootDir, instanceId);
	ensurePrivateDirectorySync(rootDir);
	ensurePrivateDirectorySync(instanceDir);
	const metadataPath = path.join(instanceDir, METADATA_FILE);
	const metadata = JSON.parse(syncFs.readFileSync(metadataPath, "utf8")) as InstanceMetadata;
	if (
		metadata.version !== 1 ||
		metadata.instanceId !== instanceId ||
		!SESSION_ID_RE.test(metadata.sessionId) ||
		metadata.terminalTransport !== "socket-v1"
	) {
		throw new Error("Managed instance metadata did not match.");
	}
	metadata.title = state.title?.trim() || undefined;
	metadata.status = state.status;
	metadata.model = state.model;
	metadata.effort = state.effort;
	const tempPath = `${metadataPath}.${process.pid}.tmp`;
	syncFs.writeFileSync(tempPath, JSON.stringify(metadata), { mode: 0o600, flag: "w" });
	syncFs.renameSync(tempPath, metadataPath);
}

async function verifyProjectIdentity(projectDir: string, expected: { dev: number; ino: number }): Promise<string> {
	const resolved = await fs.realpath(projectDir);
	const stat = await fs.stat(resolved);
	if (!stat.isDirectory()) throw new Error("The managed project path is not a directory.");
	if (stat.dev !== expected.dev || stat.ino !== expected.ino) {
		throw new Error("The authorized project directory changed before the managed session could start.");
	}
	return resolved;
}

/** Read-only project and option data for the hidden child command. */
export async function managedChildLaunch(instanceId: string): Promise<{
	sessionId: string;
	projectDir: string;
	projectIdentity: { dev: number; ino: number };
	model?: string;
	effort?: string;
}> {
	if (!INSTANCE_ID_RE.test(instanceId)) throw new Error("Invalid managed instance ID.");
	const rootDir = runtimeRoot({});
	const instanceDir = path.join(rootDir, instanceId);
	await ensurePrivateDirectory(rootDir);
	await ensurePrivateDirectory(instanceDir);
	await ensurePrivateDirectory(terminalSocketRoot(rootDir));
	const metadata = await readMetadata(instanceDir);
	if (
		!metadata ||
		metadata.instanceId !== instanceId ||
		!SESSION_ID_RE.test(metadata.sessionId) ||
		metadata.terminalTransport !== "socket-v1"
	) {
		throw new Error("Managed instance metadata was not found.");
	}
	const claim = await readRegistration(instanceDir);
	if (claim) throw new Error("Managed instance creation was already cancelled or registered.");
	const projectDir = await verifyProjectIdentity(metadata.projectDir, metadata.projectIdentity);
	return {
		sessionId: metadata.sessionId,
		projectDir,
		projectIdentity: metadata.projectIdentity,
		model: metadata.model,
		effort: metadata.effort,
	};
}

/** Start the real interactive OMP mode as a detached, headless process. */
export async function runManagedInstanceChild(instanceId: string): Promise<void> {
	try {
		const launch = await managedChildLaunch(instanceId);
		process.chdir(launch.projectDir);
		const cwdIdentity = syncFs.statSync(".");
		if (cwdIdentity.dev !== launch.projectIdentity.dev || cwdIdentity.ino !== launch.projectIdentity.ino) {
			throw new Error("The authorized project directory changed while the managed OMP process started.");
		}
		const rawArgs = ["--cwd", launch.projectDir, "--session-id", launch.sessionId];
		if (launch.model) rawArgs.push("--model", launch.model);
		if (launch.effort) rawArgs.push("--thinking", launch.effort);
		const [{ parseArgs }, { runRootCommand }] = await Promise.all([import("../cli/args"), import("../main")]);
		const parsed = parseArgs(rawArgs);
		await runRootCommand(parsed, {
			managedInstance: {
				instanceId,
				socketPath: managedSocketPath(instanceId),
				projectIdentity: launch.projectIdentity,
				onReady: async (sessionId, state, remoteInstanceId) => {
					updateManagedInstanceState(instanceId, state);
					registerManagedInstanceReady(instanceId, sessionId, remoteInstanceId);
				},
				onUpdate: state => updateManagedInstanceState(instanceId, state),
			},
		});
	} catch (error) {
		recordManagedStartupFailure(instanceId, error);
		throw error;
	}
}

async function waitForRegistration(
	rootDir: string,
	instanceDir: string,
	instanceId: string,
	processRecord: ManagedProcess,
	signal: AbortSignal | undefined,
	options: BackendOptions,
): Promise<Registration> {
	const deadline = Date.now() + (options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS);
	for (;;) {
		const startupFailure = await managedStartupFailure(instanceDir);
		if (startupFailure) throw new Error(startupFailure);
		const registration = await readRegistration(instanceDir);
		if (registration === "cancelled") throw new Error("Managed instance creation was cancelled before registration.");
		if (registration) {
			const status = await terminalStatus(rootDir, instanceId);
			if (status === "dead" || processRecord.exited) {
				throw new Error("Managed instance exited before registration could be confirmed.");
			}
			return registration;
		}
		if (signal?.aborted) {
			const cancelled = writeCancelClaimSync(instanceDir);
			if (!cancelled) {
				const racedRegistration = await readRegistration(instanceDir);
				if (racedRegistration && racedRegistration !== "cancelled") {
					const status = await terminalStatus(rootDir, instanceId);
					if (status !== "dead" && !processRecord.exited) return racedRegistration;
				}
			}
			throw signal.reason instanceof Error ? signal.reason : new Error("Managed instance creation was cancelled.");
		}
		if (processRecord.exited) {
			throw new Error("Managed OMP process exited before it registered.");
		}
		if (Date.now() >= deadline) throw new Error("Timed out waiting for the managed OMP process to register.");
		await Bun.sleep(POLL_INTERVAL_MS);
	}
}

async function stopOwnedProcess(processRecord: ManagedProcess): Promise<void> {
	if (processRecord.exited) return;
	try {
		processRecord.child.kill("SIGTERM");
	} catch {
		// The process may have exited between the state check and signal delivery.
	}
	await Promise.race([processRecord.done, Bun.sleep(1_000)]);
	if (!processRecord.exited) {
		try {
			processRecord.child.kill("SIGKILL");
		} catch {
			// The process may have exited between the state check and signal delivery.
		}
		await processRecord.done;
	}
}

function childEnvironment(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	const localeKeys = new Set(["LANG", "LC_ALL", "LC_CTYPE"]);
	for (const name of MANAGED_TERMINAL_ENV_KEYS) {
		if (!localeKeys.has(name)) delete env[name];
	}
	delete env.TMUX_PANE;
	delete env.TERM_SESSION_ID;
	delete env.PI_TERMINAL_OWNER_PID;
	return env;
}

export async function createManagedInstance(
	request: ManagedLaunchRequest,
	options: BackendOptions = {},
): Promise<ManagedInstanceHandle> {
	assertUnixManagedRuntime();
	if (request.signal?.aborted) {
		throw request.signal.reason instanceof Error
			? request.signal.reason
			: new Error("Managed instance creation was cancelled.");
	}
	if (
		typeof request.ownerRequestId !== "string" ||
		request.ownerRequestId.length === 0 ||
		request.ownerRequestId.length > 512
	) {
		throw new Error("A local owner request ID is required.");
	}
	const projectDir = await fs.realpath(request.projectDir);
	const projectStat = await fs.stat(projectDir);
	if (!projectStat.isDirectory()) throw new Error("The managed project path is not a directory.");
	if (projectStat.dev !== request.projectIdentity.dev || projectStat.ino !== request.projectIdentity.ino) {
		throw new Error("The authorized project directory changed before the managed session could start.");
	}

	const rootDir = runtimeRoot(options);
	await ensurePrivateRoot(rootDir);
	await ensurePrivateRoot(terminalSocketRoot(rootDir));
	const instanceId = crypto.randomUUID();
	const instanceDir = path.join(rootDir, instanceId);
	await fs.mkdir(instanceDir, { mode: 0o700 });
	const metadata: InstanceMetadata = {
		version: 1,
		instanceId,
		sessionId: Bun.randomUUIDv7(),
		terminalTransport: "socket-v1",
		projectDir,
		projectIdentity: request.projectIdentity,
		model: request.model,
		effort: request.effort,
		createdAt: new Date().toISOString(),
	};
	let processRecord: ManagedProcess | undefined;

	const cancel = (): void => {
		try {
			writeCancelClaimSync(instanceDir);
		} catch {
			// The wait path reports filesystem errors; never let an abort listener throw into its caller.
		}
	};
	request.signal?.addEventListener("abort", cancel, { once: true });
	try {
		await ensurePrivateDirectory(instanceDir);
		await fs.writeFile(path.join(instanceDir, METADATA_FILE), JSON.stringify(metadata), { mode: 0o600, flag: "wx" });
		if (request.signal?.aborted) {
			cancel();
			throw request.signal.reason instanceof Error
				? request.signal.reason
				: new Error("Managed instance creation was cancelled.");
		}
		const child = Bun.spawn(internalChildArgv(instanceId), {
			cwd: path.parse(projectDir).root,
			env: childEnvironment(),
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			detached: true,
		});
		const launchedProcess = trackManagedProcess(child);
		processRecord = launchedProcess;
		child.unref();
		const registration = await waitForRegistration(
			rootDir,
			instanceDir,
			instanceId,
			launchedProcess,
			request.signal,
			options,
		);
		void launchedProcess.done.then(() => removeManagedInstance(rootDir, instanceId)).catch(() => {});
		return {
			instanceId,
			remoteInstanceId: registration.remoteInstanceId,
			sessionId: registration.sessionId,
			async waitUntilRegistered() {
				const status = await terminalStatus(rootDir, instanceId);
				if (status === "dead" || launchedProcess.exited) {
					throw new Error("The managed OMP process is no longer running.");
				}
			},
		};
	} catch (error) {
		const registered = await readRegistration(instanceDir);
		if (registered !== "cancelled") cancel();
		if (processRecord) await stopOwnedProcess(processRecord).catch(() => {});
		await removeManagedInstance(rootDir, instanceId).catch(() => {});
		throw error;
	} finally {
		request.signal?.removeEventListener("abort", cancel);
	}
}

export async function listManagedInstances(options: BackendOptions = {}): Promise<ManagedInstanceSummary[]> {
	assertUnixManagedRuntime();
	const rootDir = runtimeRoot(options);
	try {
		await ensurePrivateRoot(rootDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const instances: ManagedInstanceSummary[] = [];
	for (const name of await fs.readdir(rootDir)) {
		if (!INSTANCE_ID_RE.test(name)) continue;
		const instanceDir = path.join(rootDir, name);
		try {
			await ensurePrivateDirectory(instanceDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		const metadata = await readMetadata(instanceDir);
		if (!metadata || metadata.instanceId !== name) continue;
		if (metadata.terminalTransport !== "socket-v1") continue;
		const registration = await readRegistration(instanceDir);
		const status = await terminalStatus(rootDir, name);
		const startupFailure = await managedStartupFailure(instanceDir);
		if (status === "dead" && (registration !== undefined || startupFailure !== undefined)) {
			await removeManagedInstance(rootDir, name).catch(() => {});
			continue;
		}
		if (!registration || registration === "cancelled" || status !== "alive") continue;
		instances.push({
			instanceId: name,
			sessionId: registration.sessionId,
			projectDir: metadata.projectDir,
			createdAt: metadata.createdAt,
			title: metadata.title,
			status: metadata.status ?? "idle",
			model: metadata.model,
			effort: metadata.effort,
		});
	}
	return instances.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function resolveInstanceId(selector: string, options: BackendOptions): Promise<string> {
	if (!selector || selector.length > 64) throw new Error("Choose a managed instance by ID.");
	const instances = await listManagedInstances(options);
	const matches = instances.filter(instance => instance.instanceId.startsWith(selector));
	if (matches.length === 0) throw new Error(`No live managed instance matches "${selector}".`);
	if (matches.length > 1) throw new Error(`Instance ID "${selector}" is ambiguous; use more characters.`);
	return matches[0]!.instanceId;
}

/** Attach only to an already-running managed session; this never creates a shell or a session. */
export async function attachManagedInstance(selector: string, options: BackendOptions = {}): Promise<void> {
	assertUnixManagedRuntime();
	const rootDir = runtimeRoot(options);
	const instanceId = await resolveInstanceId(selector, options);
	await connectManagedTerminal(socketPathAt(rootDir, instanceId));
}
