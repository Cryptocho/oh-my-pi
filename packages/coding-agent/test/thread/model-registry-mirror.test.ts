import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { authService, prewarmModelRegistryMirror } from "../../src/thread/services/auth";
import type { MirrorProbe } from "../fixtures/model-registry-mirror-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const MODEL_PROVIDER = "unit-configured-mirror";

interface ModelDefinition {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
}

function modelDefinition(id: string): ModelDefinition {
	return {
		id,
		name: `Model ${id}`,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
		maxTokens: 4_096,
	};
}

describe("worker model registry mirror", () => {
	let dir = "";
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let fixture: ServiceWorker<MirrorProbe>;
	let probe: MirrorProbe;

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-registry-mirror-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		authStorage = createInMemoryAuthStorage();
		const modelsPath = path.join(dir, "models.yml");
		fs.writeFileSync(modelsPath, "providers: {}\n");
		registry = new ModelRegistry(authStorage, modelsPath, { cacheDbPath: path.join(dir, "models.db") });
		fixture = await startServiceWorker<MirrorProbe>(
			new URL("../fixtures/model-registry-mirror-worker.ts", import.meta.url),
			[authService],
		);
		probe = fixture.probe;
	});

	afterEach(async () => {
		await fixture.stop();
		authStorage.close();
		removeSyncWithRetries(dir);
	});

	it("answers the model-switch auth pre-flight for a provider keyed on main", async () => {
		authStorage.keys.setRuntime("openai", "sk-main-runtime");
		expect(registry.hasConfiguredAuth(registry.find("openai", "gpt-4o-mini")!)).toBe(true);

		expect(await probe.hasConfiguredAuth(registry, "openai", "gpt-4o-mini")).toBe(true);
		expect(await probe.hasConfiguredAuth(registry, "openai", "gpt-4o-mini")).toBe(true);
	});

	/** Main batches changes per microtask; let that flush post them ahead of the next probe call. */
	async function flushToMirrors(): Promise<void> {
		await Promise.resolve();
	}

	it("replays configured model catalog changes to a worker mirror", async () => {
		const modelsPath = path.join(dir, "models.yml");
		const configured = (models: ModelDefinition[]) =>
			JSON.stringify({
				providers: {
					[MODEL_PROVIDER]: {
						baseUrl: "https://configured-mirror.example.invalid/v1",
						api: "openai-completions",
						apiKey: "configured-key",
						models,
					},
				},
			});

		expect(await probe.providerModels(registry, MODEL_PROVIDER)).toBe("[]");
		fs.writeFileSync(modelsPath, configured([modelDefinition("one")]));
		await registry.refresh("offline");
		await flushToMirrors();
		expect(await probe.providerModels(registry, MODEL_PROVIDER)).toBe(
			JSON.stringify(registry.getAll("all").filter(model => model.provider === MODEL_PROVIDER)),
		);
		expect(await probe.apiKey(registry, MODEL_PROVIDER)).toBe("configured-key");
		expect(await probe.find(registry, MODEL_PROVIDER, "one")).toBe(
			JSON.stringify(registry.find(MODEL_PROVIDER, "one")),
		);

		fs.writeFileSync(modelsPath, configured([modelDefinition("one"), modelDefinition("two")]));
		await registry.refresh("offline");
		await flushToMirrors();
		expect(await probe.find(registry, MODEL_PROVIDER, "two")).toBe(
			JSON.stringify(registry.find(MODEL_PROVIDER, "two")),
		);
	});

	it("re-runs a worker-cached `!command` header after main's credential refresh", async () => {
		const tokenFile = path.join(dir, "header-token.txt");
		fs.writeFileSync(tokenFile, "stale-header");
		fs.writeFileSync(
			path.join(dir, "models.yml"),
			JSON.stringify({
				providers: {
					"command-header-proxy": {
						baseUrl: "https://command-header-proxy.example.invalid/v1",
						api: "openai-completions",
						apiKey: "literal-key",
						headers: { "x-token": `!cat ${JSON.stringify(tokenFile)}` },
						models: [{ id: "command-header-model", name: "Command Header Model" }],
					},
				},
			}),
		);
		await registry.refresh("offline");
		await flushToMirrors();
		const workerHeader = async (): Promise<string | undefined> =>
			(await probe.resolveHeaders(registry, "command-header-proxy", "command-header-model"))?.["x-token"];
		expect(await workerHeader()).toBe("stale-header");

		fs.writeFileSync(tokenFile, "fresh-header");
		expect(await workerHeader()).toBe("stale-header");

		await registry.refresh("offline", { refreshCommandCredentials: true });
		await flushToMirrors();
		expect(await workerHeader()).toBe("fresh-header");
	});

	it("makes only the requested credential-scoped roster visible on a worker mirror", async () => {
		const id = "worker-cache-only";
		for (const [provider, baseUrl] of [
			["opencode-go", "https://opencode.ai/zen/go/v1"],
			["opencode-zen", "https://opencode.ai/zen/v1"],
		]) {
			const apiKey = `fixture-${provider}`;
			authStorage.keys.setRuntime(provider, apiKey);
			const model = buildModel({ ...modelDefinition(id), provider, baseUrl, api: "openai-responses" });
			const namespace = resolveModelCacheProviderId(provider, { apiKey });
			writeModelCache(namespace, Date.now(), [model], true, "", path.join(dir, "models.db"));
		}

		await probe.hydrateCredentialScopedModelCaches(registry, []);
		expect(await probe.available(registry, "opencode-go", id)).toBe(false);
		await probe.hydrateCredentialScopedModelCaches(registry, ["OpenCode-Go"]);
		expect(await probe.available(registry, "opencode-go", id)).toBe(true);
		expect(await probe.available(registry, "opencode-zen", id)).toBe(false);
		await probe.hydrateCredentialScopedModelCaches(registry);
		expect(await probe.available(registry, "opencode-zen", id)).toBe(true);
	});

	it("prewarms a worker mirror that later configured model changes still reach", async () => {
		await prewarmModelRegistryMirror(fixture.peer, registry);
		const modelsPath = path.join(dir, "models.yml");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					[MODEL_PROVIDER]: {
						baseUrl: "https://configured-mirror.example.invalid/v1",
						api: "openai-completions",
						apiKey: "configured-key",
						models: [modelDefinition("prewarmed")],
					},
				},
			}),
		);
		await registry.refresh("offline");
		await flushToMirrors();
		expect(await probe.find(registry, MODEL_PROVIDER, "prewarmed")).toBe(
			JSON.stringify(registry.find(MODEL_PROVIDER, "prewarmed")),
		);
	});
});
