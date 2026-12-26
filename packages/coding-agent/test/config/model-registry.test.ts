import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Api, AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import {
	ALIBABA_TOKEN_PLAN_CN_BASE_URL,
	serializeAlibabaTokenPlanCredential,
} from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";
import { runModelsListing } from "../../src/cli/models-cli";
import { ModelRegistry } from "../../src/config/model-registry";

interface ListedModel {
	provider: string;
	id: string;
}

/** Resolves once `promise` settles or after `ticks` microtasks, reporting whether it settled. */
async function settlesWithin(promise: Promise<void>, ticks: number): Promise<boolean> {
	let settled = false;
	void promise.then(() => {
		settled = true;
	});
	for (let i = 0; i < ticks; i++) await Promise.resolve();
	return settled;
}

describe("ModelRegistry", () => {
	let tmpDir: string;
	let modelsPath: string;
	let registry: ModelRegistry;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-reg-"));
		modelsPath = path.join(tmpDir, "models.yaml");
		authStorage = await AuthStorage.create(":memory:");
		// An explicit modelsPath keeps the host's models.yaml out; the test runtime stubs #fetch.
		registry = new ModelRegistry(authStorage, modelsPath);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	async function listModels(action: "ls" | "refresh" = "ls"): Promise<{ models: ListedModel[]; stderr: string }> {
		const out = { stdout: "", stderr: "" };
		const spies = (["stdout", "stderr"] as const).map(stream =>
			vi.spyOn(process[stream], "write").mockImplementation(chunk => {
				out[stream] += String(chunk);
				return true;
			}),
		);
		try {
			await runModelsListing({
				modelRegistry: registry,
				action,
				json: true,
			});
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		return { models: JSON.parse(out.stdout).models, stderr: out.stderr };
	}

	const compatWarning = (key: string) =>
		`Warning: Unknown compat key in ${modelsPath}: providers.custom.${key} (configuration still loaded).`;

	test("warns once for unknown compat keys without disabling models or corrupting JSON output", async () => {
		const compat = { supportsStroe: false, supportsStore: false };
		const models = [{ id: "custom-model", compat }];
		const custom = { baseUrl: "https://example.test/v1", auth: "none", api: "openai-completions", compat, models };
		const content = JSON.stringify({
			providers: { custom: { ...custom, modelOverrides: { "custom-model": { compat } } } },
		});
		await Bun.write(modelsPath, content);
		await registry.refresh("offline");
		const listing = await listModels();
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("custom", "custom-model")?.compatConfig).toMatchObject({
			supportsStore: false,
			supportsStroe: false,
		});
		expect(listing.models).toContainEqual(expect.objectContaining({ id: "custom-model" }));
		expect(listing.stderr.trim().split("\n")).toEqual(
			["compat", "models.0.compat", "modelOverrides.custom-model.compat"].map(at =>
				compatWarning(`${at}.supportsStroe`),
			),
		);

		await registry.refresh("offline");
		await registry.refresh("offline", { refreshCommandCredentials: true });
		// A file-watch reload can change mtime without changing any diagnostics.
		await Bun.write(modelsPath, content);
		const later = new Date(Date.now() + 1000);
		fs.utimesSync(modelsPath, later, later);
		await registry.refresh("offline");
		expect((await listModels()).stderr).toBe("");

		await Bun.write(modelsPath, content.replace("supportsStroe", "supportsStorre"));
		await registry.refresh("offline", { refreshCommandCredentials: true });
		expect((await listModels()).stderr).toBe(`${compatWarning("compat.supportsStorre")}\n`);
	});

	test("warns for nested fixed-field compat keys only, accepting declared keys and open extraBody", async () => {
		const nested = { arbitrary: { nested: true } };
		const compat = {
			supportsStore: false,
			supportsSamplingParams: false,
			streamFirstEventTimeoutMs: 0,
			openRouterRouting: { only: ["example"], onyl: ["example"] },
			vercelGatewayRouting: { order: ["example"], oder: [] },
			reasoningEffortMap: { high: "high", hgh: "high" },
			whenThinking: {
				supportsStroe: false,
				reasoningDisableMode: "none-effort",
				extraBody: nested,
				whenThinking: {},
			},
			extraBody: { supportsStroe: false, ...nested },
			defaultLevel: "high",
		};
		await Bun.write(modelsPath, JSON.stringify({ providers: { custom: { compat } } }));
		await registry.refresh("offline");
		expect(registry.getError()).toBeUndefined();
		expect((await listModels()).stderr.trim().split("\n")).toEqual(
			[
				"openRouterRouting.onyl",
				"vercelGatewayRouting.oder",
				"reasoningEffortMap.hgh",
				"whenThinking.supportsStroe",
				"whenThinking.whenThinking",
				"defaultLevel",
			].map(key => compatWarning(`compat.${key}`)),
		);
	});

	test("a forced refresh reports why Beijing Token Plan discovery fell back to bundled models", async () => {
		const provider = "alibaba-token-plan";
		for (const suffix of ["first", "second", "third"]) {
			await authStorage.credentials.set(provider, {
				type: "api_key",
				key: serializeAlibabaTokenPlanCredential(`sk-sp-X.${suffix}`, "", ALIBABA_TOKEN_PLAN_CN_BASE_URL),
				source: "login",
			});
		}
		const urls: string[] = [];
		let rejectDiscovery = true;
		registry = new ModelRegistry(authStorage, modelsPath, {
			cacheDbPath: path.join(tmpDir, "models.db"),
			fetch: async input => {
				const url = String(input);
				urls.push(url);
				return rejectDiscovery || url !== `${ALIBABA_TOKEN_PLAN_CN_BASE_URL}/models`
					? new Response(null, { status: 401 })
					: Response.json({ data: [{ id: "qwen-auto" }] });
			},
		});

		await registry.refreshProvider(provider, "online");
		const failed = await listModels("refresh");
		const bundled = failed.models.filter(model => model.provider === provider);
		expect(bundled).toContainEqual(expect.objectContaining({ id: "qwen3.7-plus" }));
		expect(bundled).not.toContainEqual(expect.objectContaining({ id: "qwen-auto" }));
		expect(urls).toEqual([`${ALIBABA_TOKEN_PLAN_CN_BASE_URL}/models`]);
		expect(failed.stderr).toContain("alibaba-token-plan model discovery failed");
		expect(failed.stderr).toContain("HTTP 401");

		rejectDiscovery = false;
		await registry.refreshProvider(provider, "online");
		const recovered = await listModels("refresh");
		expect(recovered.models).toContainEqual(expect.objectContaining({ provider, id: "qwen-auto" }));
		expect(recovered.stderr).toBe("");
	});

	test("awaitBackgroundRefresh settles at once when idle and waits out the single deduplicated in-flight refresh, even a failing one", async () => {
		expect(await settlesWithin(registry.awaitBackgroundRefresh(), 1)).toBe(true);

		const first = Promise.withResolvers<void>();
		const refreshSpy = vi.spyOn(registry, "refresh").mockReturnValue(first.promise);
		registry.refreshInBackground();
		registry.refreshInBackground();
		await Promise.resolve();
		expect(refreshSpy).toHaveBeenCalledTimes(1);

		const awaiting = registry.awaitBackgroundRefresh();
		expect(await settlesWithin(awaiting, 5)).toBe(false);
		first.resolve();
		await awaiting;

		// The settled refresh is cleared: awaiting is a no-op again and a new call starts a fresh refresh.
		expect(await settlesWithin(registry.awaitBackgroundRefresh(), 1)).toBe(true);
		const second = Promise.withResolvers<void>();
		refreshSpy.mockReturnValue(second.promise);
		registry.refreshInBackground();
		await Promise.resolve();
		expect(refreshSpy).toHaveBeenCalledTimes(2);
		// A rejected refresh is swallowed: awaiters still resolve.
		second.reject(new Error("synthetic discovery failure"));
		await registry.awaitBackgroundRefresh();
	});

	test("getApiKeyAndHeaders reports a missing key, maps auth failures, and returns the key with provider headers", async () => {
		const model = { provider: "test", id: "test-model" } as Model<Api>;
		expect(await registry.getApiKeyAndHeaders(model)).toEqual({ ok: false, error: 'No API key found for "test"' });

		const getApiKey = vi.spyOn(registry, "getApiKey").mockRejectedValue(new Error("auth failed"));
		expect(await registry.getApiKeyAndHeaders(model)).toEqual({ ok: false, error: "auth failed" });

		getApiKey.mockResolvedValue("test-key");
		vi.spyOn(registry, "getProviderHeaders").mockResolvedValue({ "x-test": "value" });
		expect(await registry.getApiKeyAndHeaders(model)).toEqual({
			ok: true,
			apiKey: "test-key",
			headers: { "x-test": "value" },
		});
	});
});
