import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

describe("RPC global Fast toggle", () => {
	let client: RpcClient | undefined;
	let tempDir: TempDir | undefined;
	let sessionDir: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
		sessionDir = undefined;
	});

	test("atomically toggles when enabled is omitted, rejects invalid values, and returns the committed state", async () => {
		tempDir = TempDir.createSync("omp-rpc-global-fast-");
		sessionDir = tempDir.path();
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")],
			cwd: sessionDir,
			env: {
				HOME: path.join(sessionDir, "home"),
				XDG_CONFIG_HOME: path.join(sessionDir, "config"),
				XDG_DATA_HOME: path.join(sessionDir, "data"),
				XDG_CACHE_HOME: path.join(sessionDir, "cache"),
				PI_CODING_AGENT_DIR: sessionDir,
				// The test parent is isolated, but this CLI child must exercise the real coordinator.
				PI_TEST_RUNTIME: "0",
			},
			provider: "openai-codex",
			model: "gpt-6.1-sol",
		});
		await client.start();

		const initial = await client.getGlobalFastMode();
		const enabled = await client.setGlobalFastMode();
		expect(enabled).toEqual({ enabled: !initial.enabled, revision: initial.revision + 1 });

		const disabled = await client.setGlobalFastMode();
		expect(disabled).toEqual({ enabled: initial.enabled, revision: enabled.revision + 1 });

		const explicit = await client.setGlobalFastMode(true);
		expect(explicit).toEqual({ enabled: true, revision: disabled.revision + 1 });
		await expect(rejectionOf(client.setGlobalFastMode(null as unknown as boolean))).resolves.toMatchObject({
			message: "set_global_fast_mode enabled must be boolean when supplied",
		});
		expect(await client.getGlobalFastMode()).toEqual(explicit);
	});
});
