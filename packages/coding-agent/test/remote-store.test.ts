import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	readRemoteConfig,
	remoteConfigPath,
	removeRemoteCredential,
	storeRemoteCredential,
	writeRemoteConfig,
} from "../src/remote/store";

let tempDir: TempDir | undefined;

afterEach(() => {
	tempDir?.removeSync();
	tempDir = undefined;
});

describe("remote desktop settings", () => {
	it("does not chmod protected settings on every read", async () => {
		tempDir = TempDir.createSync("omp-remote-store-");
		await writeRemoteConfig(tempDir.path(), {
			address: "wss://127.0.0.1",
			identityId: "test-identity",
			deviceId: "test-device",
			name: "Test desktop",
			label: "Test",
			enabled: true,
			credentialStorage: "file",
			credential: "test-credential",
		});
		const chmod = spyOn(fs, "chmod");
		try {
			expect(await readRemoteConfig(tempDir.path())).toMatchObject({ identityId: "test-identity" });
			expect(await readRemoteConfig(tempDir.path())).toMatchObject({ identityId: "test-identity" });
			expect(chmod).not.toHaveBeenCalled();
		} finally {
			chmod.mockRestore();
		}
	});

	it("stores platform credentials in Bun.secrets and writes only a reference to settings", async () => {
		tempDir = TempDir.createSync("omp-remote-store-");
		const config = {
			address: "wss://127.0.0.1",
			identityId: "test-identity",
			deviceId: "test-device",
			name: "Test desktop",
			label: "Test",
			enabled: true,
			credentialStorage: "platform" as const,
		};
		const setSecret = spyOn(Bun.secrets, "set").mockResolvedValue(undefined);
		const deleteSecret = spyOn(Bun.secrets, "delete").mockResolvedValue(true);
		try {
			await storeRemoteCredential(config, "fixture-platform-secret");
			await writeRemoteConfig(tempDir.path(), config);
			const raw = await fs.readFile(remoteConfigPath(tempDir.path()), "utf8");
			expect(setSecret).toHaveBeenCalledWith({
				service: "sh.omp.remote",
				name: "test-identity:test-device",
				value: "fixture-platform-secret",
				persist: "local",
			});
			expect(raw).not.toContain("fixture-platform-secret");
			expect(JSON.parse(raw)).toMatchObject({ credentialStorage: "platform" });
			await removeRemoteCredential(config);
			expect(deleteSecret).toHaveBeenCalledWith({
				service: "sh.omp.remote",
				name: "test-identity:test-device",
			});
		} finally {
			setSecret.mockRestore();
			deleteSecret.mockRestore();
		}
	});
});
