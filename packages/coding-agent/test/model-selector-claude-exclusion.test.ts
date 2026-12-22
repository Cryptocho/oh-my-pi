import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

test("normal provider-qualified selectors cannot resolve configured Claude routes", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-model-selector-claude-"));
	const modelsPath = path.join(dir, "models.json");
	const authStorage = await AuthStorage.create(":memory:", { copilotBillingProbe: false });
	try {
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"test-proxy": {
						baseUrl: "https://proxy.example/v1",
						apiKey: "TEST_KEY",
						api: "openai-completions",
						models: [{ id: "claude-opus-5-5" }, { id: "gpt-5.6-luna" }],
					},
					nanogpt: {
						baseUrl: "https://nanogpt.example/v1",
						apiKey: "TEST_KEY",
						api: "openai-completions",
						models: [{ id: "deepclaude" }, { id: "nanogpt-neutral" }],
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsPath, {
			settings: Settings.isolated(),
			cacheDbPath: path.join(dir, "models.db"),
		});
		expect(registry.find("test-proxy", "claude-opus-5-5")).toBeUndefined();
		expect(registry.find("test-proxy", "gpt-5.6-luna")?.id).toBe("gpt-5.6-luna");
		expect(registry.find("nanogpt", "deepclaude")).toBeUndefined();
		expect(registry.find("nanogpt", "nanogpt-neutral")?.id).toBe("nanogpt-neutral");
	} finally {
		authStorage.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});
