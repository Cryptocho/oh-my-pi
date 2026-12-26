import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import type { Api, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { MODEL_KINDS, type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import {
	type ModelsListingSource,
	type RunModelsListingOptions,
	renderProviderModels,
	runModelsListing,
} from "@oh-my-pi/pi-coding-agent/cli/models-cli";
import Models from "@oh-my-pi/pi-coding-agent/commands/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { CliConfig } from "@oh-my-pi/pi-utils/cli";
import { testModel } from "./helpers/t-model-3";

/** Runs `action` with stdout captured and returns what it wrote, without ANSI styling. */
async function captureStdout(action: () => unknown): Promise<string> {
	const output: string[] = [];
	const write = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	});
	try {
		await action();
	} finally {
		write.mockRestore();
	}
	return output.join("").replace(/\u001b\[[0-9;]*m/g, "");
}

const proxyModel = (spec: Partial<ModelSpec> & { id: string }) =>
	testModel<Api>({ provider: "myproxy", input: ["text", "image"], ...spec });
const render = (source: ModelsListingSource, kind?: ModelKind | "all", json = false) =>
	captureStdout(() => renderProviderModels(source, "ls", undefined, json, kind));

describe("omp models kind filtering", () => {
	it("accepts every advertised kind and rejects invalid values", async () => {
		const config: CliConfig = { bin: "omp", version: "test", commands: new Map() };
		const parseKind = async (...argv: string[]) => (await new Models(argv, config).parse(Models)).flags.kind;
		for (const kind of [...MODEL_KINDS, "all"]) expect(await parseKind("--kind", kind)).toBe(kind);
		expect(await parseKind()).toBe("chat");
		await expect(parseKind("--kind", "hologram")).rejects.toThrow(
			`one of: ${MODEL_KINDS.join(", ")}, all; got "hologram"`,
		);
	});

	it("keeps the default listing chat-only and selects runner or all pools", async () => {
		const models = [
			proxyModel({ id: "chat-model" }),
			proxyModel({ id: "image-runner", api: "openai-images", kind: "image" }),
		];
		const requested: (ModelKind | "all")[] = [];
		const source: ModelsListingSource = {
			getAvailable(kind: ModelKind | "all" = "chat") {
				requested.push(kind);
				return kind === "all" ? models : models.filter(model => modelKind(model) === kind);
			},
			getError: () => undefined,
		};

		const chat = await render(source);
		expect([chat.includes("chat-model"), chat.includes("image-runner")]).toEqual([true, false]);
		const image = await render(source, "image");
		expect([image.includes("chat-model"), image.includes("image-runner")]).toEqual([false, true]);
		const all = JSON.parse(await render(source, "all", true)).models;
		expect(all).toMatchObject([
			{ id: "chat-model", kind: "chat" },
			{ id: "image-runner", kind: "image" },
		]);
		expect(requested).toEqual(["chat", "image", "all"]);
	});
});

describe("omp models image support column", () => {
	const DEEPSEEK = "deepseek-v4-flash";
	const NO_STRIP = { stripImageInput: false };
	const previous = Bun.env.PI_OPENROUTER_RESPONSES;
	afterEach(() => {
		if (previous === undefined) delete Bun.env.PI_OPENROUTER_RESPONSES;
		else Bun.env.PI_OPENROUTER_RESPONSES = previous;
	});
	const rows: [name: string, images: string, spec: Partial<ModelSpec> & { id: string }, responses?: string][] = [
		// The catalog strips images for the DeepSeek class on any provider, so the
		// listing must not advertise the declared `input: [text, image]`.
		["DeepSeek-class id on an image-accepting proxy", "no", { id: DEEPSEEK }],
		["compat.stripImageInput opt-out", "yes", { id: DEEPSEEK, compat: NO_STRIP }],
		["API without the text-only guard", "yes", { id: "claude-sonnet-4-6", api: "anthropic-messages" }],
		["declared text-only model", "no", { id: "text-only-model", input: ["text"] }],
		// PI_OPENROUTER_RESPONSES=0 dispatches openrouter models through
		// streamOpenAICompletions, so the Chat Completions guard applies.
		["OpenRouter chat fallback", "no", { id: DEEPSEEK, api: "openrouter" }, "0"],
		[
			"OpenRouter chat fallback with strip opt-out",
			"yes",
			{ id: DEEPSEEK, api: "openrouter", compat: NO_STRIP },
			"0",
		],
		// The default Responses transport ignores stripImageInput (openai-shared
		// derives supportsImages from the declared input), so the column must too.
		["OpenRouter Responses path", "yes", { id: DEEPSEEK, api: "openrouter" }],
		// pi-native short-circuits to streamPiNative before the Chat Completions
		// encoder, so compat.stripImageInput never runs client-side.
		["pi-native transport", "yes", { id: DEEPSEEK, transport: "pi-native" }],
		["declared text-only pi-native model", "no", { id: "text-only-model", input: ["text"], transport: "pi-native" }],
	];
	it.each(rows)("%s reports images=%s", async (_name, images, spec, responses) => {
		if (responses === undefined) delete Bun.env.PI_OPENROUTER_RESPONSES;
		else Bun.env.PI_OPENROUTER_RESPONSES = responses;
		const output = await render({ getAvailable: () => [proxyModel(spec)], getError: () => undefined });

		const cells = output
			.split("\n")
			.find(line => line.includes(spec.id))
			?.split("│")
			.map(cell => cell.trim());
		expect(cells?.filter(Boolean).at(-2)).toBe(images);
	});
});

describe("omp models configured providers", () => {
	let tmp: TempDir;

	beforeAll(async () => {
		tmp = await TempDir.create("models-listing-");
		await Bun.write(
			tmp.join("invalid-models.yml"),
			JSON.stringify({
				providers: {
					myprovider: {
						baseUrl: "http://localhost:8000/v1",
						api: "openai-completions",
						auth: "none",
						compat: { thinkingFormat: "deepseek" },
						models: [],
					},
				},
			}),
		);
	});

	afterAll(async () => {
		await tmp.remove();
	});

	async function listModels(options: Omit<RunModelsListingOptions, "modelRegistry">, modelsPath?: string) {
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const modelRegistry = new ModelRegistry(authStorage, modelsPath);
			return await captureStdout(() => runModelsListing({ modelRegistry, action: "ls", ...options }));
		} finally {
			authStorage.close();
		}
	}

	it("prints invalid models.yml schema errors before listing output", async () => {
		const output = await listModels({ pattern: "myprovider" }, tmp.join("invalid-models.yml"));
		expect(output).toContain("Warning: models.yml validation failed — custom providers disabled");
		expect(output).toContain("providers.myprovider.compat.thinkingFormat");
		expect(output).toContain("deepseek");
	});
});
