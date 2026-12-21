import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";

test("ModelRegistry discovers CheaperInference models from its dynamic-only provider descriptor", async () => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cheaperinference-registry-"));
	const apiKey = "ci_live_registry-mock-key";
	const previousEnvKey = Bun.env.CHEAPER_INFERENCE_API_KEY;
	delete Bun.env.CHEAPER_INFERENCE_API_KEY;
	const authStorage = await AuthStorage.create(":memory:", { copilotBillingProbe: false });
	const requests: Array<{ url: string; authorization: string | null }> = [];
	try {
		await authStorage.credentials.set("cheaperinference", { type: "api_key", key: apiKey });
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			requests.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
			if (url === "https://api.cheaperinference.com/v1/models") {
				return Response.json({
					data: [
						{
							id: "ci-registry-model",
							type: "text",
							endpoint: "/v1/responses",
							supported_endpoints: ["/v1/responses"],
							capabilities: { streaming: true, reasoning: false, vision: false },
							features: ["tool-use"],
						},
					],
				});
			}
			return new Response("Not Found", { status: 404 });
		};
		const registry = new ModelRegistry(authStorage, path.join(tempDir, "models.json"), {
			fetch,
			cacheDbPath: path.join(tempDir, "models.db"),
		});

		await registry.refresh("online");

		expect(getBundledModels("cheaperinference")).toEqual([]);
		expect(registry.find("cheaperinference", "ci-registry-model")).toMatchObject({
			id: "ci-registry-model",
			api: "openai-responses",
			baseUrl: "https://api.cheaperinference.com/v1",
			supportsTools: true,
		});
		expect(requests).toContainEqual({
			url: "https://api.cheaperinference.com/v1/models",
			authorization: `Bearer ${apiKey}`,
		});
	} finally {
		authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
		if (previousEnvKey === undefined) delete Bun.env.CHEAPER_INFERENCE_API_KEY;
		else Bun.env.CHEAPER_INFERENCE_API_KEY = previousEnvKey;
	}
});
