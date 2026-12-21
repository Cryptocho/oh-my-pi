import { expect, test } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { cheaperInferenceModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { sse, toolEvents } from "./fixtures/openai-responses-server";

test("a discovered Responses model streams tool calls to the authenticated CheaperInference endpoint", async () => {
	const apiKey = "ci_live_mock-test-key";
	const requests: Array<{ url: string; authorization: string | null; body?: Record<string, unknown> }> = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = String(input);
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
		requests.push({ url, authorization: new Headers(init?.headers).get("Authorization"), body });
		if (url === "https://api.cheaperinference.com/v1/models") {
			return Response.json({
				data: [
					{
						id: "deepseek-v4.1-flash-1214",
						type: "text",
						supported_endpoints: ["/v1/chat/completions", "/v1/responses"],
						capabilities: { streaming: true, reasoning: true, vision: false },
						features: ["tool-use"],
					},
				],
			});
		}
		if (url === "https://api.cheaperinference.com/v1/responses") {
			return sse(toolEvents("read", '{"path":"src/index.ts"}', "resp_mock", "call_mock"));
		}
		throw new Error(`Unexpected mock request: ${url}`);
	};
	const options = cheaperInferenceModelManagerOptions({ apiKey, fetch });
	const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
	const model = models.find(item => item.id === "deepseek-v4.1-flash-1214") as Model<"openai-responses"> | undefined;
	expect(model?.api).toBe("openai-responses");
	if (!model) throw new Error("CheaperInference model was not discovered");

	const context: Context = {
		messages: [{ role: "user", content: "Read the source file.", timestamp: 0 }],
		tools: [{ name: "read", description: "Read a file.", parameters: type({ path: "string" }) }],
	};
	const reply = await streamSimple(model, context, { apiKey, fetch }).result();

	expect(requests.map(request => request.url)).toEqual([
		"https://api.cheaperinference.com/v1/models",
		"https://api.cheaperinference.com/v1/responses",
	]);
	expect(requests.map(request => request.authorization)).toEqual([`Bearer ${apiKey}`, `Bearer ${apiKey}`]);
	expect(requests[1]?.body).toMatchObject({
		model: "deepseek-v4.1-flash-1214",
		stream: true,
	});
	expect(requests[1]?.body?.tools).toMatchObject([{ type: "function", name: "read" }]);
	expect(reply.content).toHaveLength(1);
	expect(reply.content[0]).toMatchObject({
		type: "toolCall",
		id: "call_mock|fc_resp_mock",
		name: "read",
		arguments: { path: "src/index.ts" },
	});
});
