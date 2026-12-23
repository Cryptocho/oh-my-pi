import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { credentialVaultAvailable } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { remoteWebSocketUrl, type RemoteComputer } from "./connection";

export type RemoteCredentialStorage = "platform" | "file";

export interface RemoteDesktopConfig {
	address: string;
	identityId: string;
	deviceId: string;
	name: string;
	label: string;
	computer?: RemoteComputer;
	enabled: boolean;
	credentialStorage: RemoteCredentialStorage;
	/** Only present after explicit opt-in to the restricted plaintext-file fallback. */
	credential?: string;
}

const REMOTE_CREDENTIAL_SERVICE = "sh.omp.remote";

function remoteCredentialEntry(config: Pick<RemoteDesktopConfig, "identityId" | "deviceId">) {
	return { service: REMOTE_CREDENTIAL_SERVICE, name: `${config.identityId}:${config.deviceId}` };
}

/** Safe, non-prompting preflight; false means setup must request explicit file-fallback consent. */
export function remoteCredentialVaultAvailable(): Promise<boolean> {
	return credentialVaultAvailable();
}

export async function storeRemoteCredential(
	config: Pick<RemoteDesktopConfig, "identityId" | "deviceId">,
	credential: string,
): Promise<void> {
	await Bun.secrets.set({ ...remoteCredentialEntry(config), value: credential, persist: "local" });
}

export async function loadRemoteCredential(config: RemoteDesktopConfig): Promise<string | undefined> {
	if (config.credentialStorage === "file") return config.credential;
	if (!(await remoteCredentialVaultAvailable())) return undefined;
	return (await Bun.secrets.get(remoteCredentialEntry(config))) ?? undefined;
}

export async function removeRemoteCredential(
	config: Pick<RemoteDesktopConfig, "identityId" | "deviceId">,
): Promise<void> {
	await Bun.secrets.delete(remoteCredentialEntry(config));
}

export function remoteConfigPath(agentDir: string): string {
	return path.join(agentDir, "remote", "desktop.json");
}

async function ensureMode(file: string, mode: number, ignoreFailure = false): Promise<void> {
	try {
		const stat = await fs.stat(file);
		if ((stat.mode & 0o777) !== mode) await fs.chmod(file, mode);
	} catch (error) {
		// Missing or inaccessible settings are handled by the surrounding read/write path.
		if (!ignoreFailure) throw error;
	}
}

export async function readRemoteConfig(agentDir: string): Promise<RemoteDesktopConfig | undefined> {
	const file = remoteConfigPath(agentDir);
	let raw: string;
	try {
		raw = await fs.readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new Error("Remote device settings are invalid. Re-run /remote setup.");
	}
	if (!isConfig(value)) throw new Error("Remote device settings are invalid. Re-run /remote setup.");
	try {
		remoteWebSocketUrl(value.address);
	} catch {
		throw new Error("Remote server address is invalid. Re-run /remote setup.");
	}
	await ensureMode(file, 0o600, true);
	await ensureMode(path.dirname(file), 0o700, true);
	return value;
}

export async function writeRemoteConfig(agentDir: string, config: RemoteDesktopConfig): Promise<void> {
	const directory = path.dirname(remoteConfigPath(agentDir));
	const file = remoteConfigPath(agentDir);
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	await ensureMode(directory, 0o700);
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		const handle = await fs.open(temporary, "wx", 0o600);
		try {
			await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(temporary, file);
		await ensureMode(file, 0o600);
	} catch (error) {
		await fs.rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
}

export async function removeRemoteConfig(agentDir: string): Promise<void> {
	await fs.rm(remoteConfigPath(agentDir), { force: true });
}

function isConfig(value: unknown): value is RemoteDesktopConfig {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const config = value as Record<string, unknown>;
	return (
		typeof config.address === "string" &&
		typeof config.identityId === "string" &&
		typeof config.deviceId === "string" &&
		typeof config.name === "string" &&
		typeof config.label === "string" &&
		typeof config.enabled === "boolean" &&
		(config.credentialStorage === "platform"
			? config.credential === undefined
			: config.credentialStorage === "file" &&
				typeof config.credential === "string" &&
				config.credential.length > 0) &&
		(config.computer === undefined || isComputer(config.computer))
	);
}

function isComputer(value: unknown): value is RemoteComputer {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const computer = value as Record<string, unknown>;
	return (
		typeof computer.computerId === "string" &&
		typeof computer.label === "string" &&
		typeof computer.enabled === "boolean"
	);
}
