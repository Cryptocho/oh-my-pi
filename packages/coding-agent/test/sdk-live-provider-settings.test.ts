import { afterEach, describe, expect, it } from "bun:test";
import { Effort, type Api, type Context, type Model, type ModelSpec, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai";
import { getProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgToolsFormat } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
	cfgProvidersKimiApiFormat,
	cfgProvidersOpenaiWebsockets,
	cfgThinkingBudgetsLow,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("primary-agent provider settings changed mid-session", () => {
	const previousDialectEnv = Bun.env.PI_DIALECT;
	let kit: LeanSessionKit | undefined;
	let restoreModelProviderHook: (() => void) | undefined;
	afterEach(async () => {
		restoreModelProviderHook?.();
		restoreModelProviderHook = undefined;
		clearCustomApis();
		await kit?.[Symbol.asyncDispose]();
		if (previousDialectEnv === undefined) delete Bun.env.PI_DIALECT;
		else Bun.env.PI_DIALECT = previousDialectEnv;
	});

	it("applies thinking budgets, Kimi format, and tool format on the next request without leaking Codex websocket policy", async () => {
		delete Bun.env.PI_DIALECT;
		const api = "test-live-provider-settings";
		const requests: Array<{ context: Context; options: SimpleStreamOptions | undefined }> = [];
		registerCustomApi(api, (_model, context, options) => {
			requests.push({ context, options });
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message = createAssistantMessage("ok");
				stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		});
		const model = buildModel({
			id: "live-provider-settings",
			name: "Live provider settings",
			api,
			provider: "managed-primary",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_768,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		kit = new LeanSessionKit("pi-live-provider-settings-", { keys: [model.provider] });
		// A forced in-band dialect takes effect only with text tool calls allowed.
		const settings = Settings.isolated({ "compaction.enabled": false, "tools.textToolCalls": true });
		const session = await kit.start({ settings, model, taskDepth: 1, agentId: "SubAgent" });

		await session.sendUserMessage("first");
		const first = requests.at(-1)!;
		expect(first.options?.thinkingBudgets?.low).toBe(2048);
		expect(first.options?.kimiApiFormat).toBeUndefined();
		expect(first.options?.preferWebsockets).toBeUndefined();
		expect(first.context.tools?.length).toBeGreaterThan(0);

		cfgThinkingBudgetsLow.set(settings, 777);
		cfgProvidersKimiApiFormat.set(settings, "openai");
		cfgProvidersOpenaiWebsockets.set(settings, "off");
		cfgToolsFormat.set(settings, "glm");
		// Let the coalesced `tools.format` watcher republish the base prompt.
		await Promise.resolve();

		await session.sendUserMessage("second");
		const second = requests.at(-1)!;
		expect(second).not.toBe(first);
		expect(second.options?.thinkingBudgets?.low).toBe(777);
		expect(second.options?.kimiApiFormat).toBe("openai");
		// `providers.openaiWebsockets` governs Codex only; an unrelated API keeps its own transport.
		expect(second.options?.preferWebsockets).toBeUndefined();
		// Owned dialect: no native tool specs; the catalog rides in the system prompt.
		expect(second.context.tools).toBeUndefined();
		expect(second.context.systemPrompt!.join("").length).toBeGreaterThan(first.context.systemPrompt!.join("").length);
	});

	it("applies a live role model, effort, and inherited tier before the real next provider request", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const authStarted = Promise.withResolvers<void>();
		const releaseAuth = Promise.withResolvers<void>();
		const requests: Array<{ model: Model; options: SimpleStreamOptions | undefined }> = [];
		let apiKeyCalls = 0;
		kit = new LeanSessionKit("pi-live-subagent-role-sync-", { keys: ["openai"] });
		const modelA = getBundledModel("openai", "gpt-5.2")!;
		const modelB = getBundledModel("openai", "gpt-5.4")!;
		const previousHooks = getProviderHooks(modelA.provider);
		setProviderHooks(modelA.provider, {
			...previousHooks,
			stream: (model, _context, options) => {
				const index = requests.length;
				requests.push({ model, options });
				const stream = new AssistantMessageEventStream();
				void (async () => {
					if (index === 0) {
						firstStarted.resolve();
						await releaseFirst.promise;
					}
					const message = createAssistantMessage("ok");
					stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				})();
				return stream;
			},
		});
		restoreModelProviderHook = () => setProviderHooks(modelA.provider, previousHooks);
		const sourceSettings = Settings.isolated({
			modelRoles: { task: `${modelA.provider}/${modelA.id}:low` },
			"features.precise": false,
		});
		const settings = Settings.mirror(
			{
				write: () => sourceSettings.mirrorState(),
				snapshot: async () => sourceSettings.mirrorState(),
				refresh: async () => sourceSettings.mirrorState(),
				cloneForCwd: cwd => sourceSettings.cloneForCwd(cwd),
			},
			sourceSettings.mirrorState(),
		);
		const session = await kit.start({
			settings,
			model: modelA,
			modelRole: "task",
			modelRoleSync: true,
			modelRoleEffortSync: true,
			serviceTierInherited: true,
			resolveServiceTierByFamily: () => ({ openai: "flex" }),
			getApiKey: async () => {
				apiKeyCalls++;
				if (apiKeyCalls === 2) {
					authStarted.resolve();
					await releaseAuth.promise;
				}
				return "test-key";
			},
			taskDepth: 1,
			agentId: "SubAgent",
		});
		await session.syncInheritedModelRoleNow();

		const inFlight = session.prompt("keep this turn");
		await firstStarted.promise;
		expect(requests).toHaveLength(1);
		expect(requests[0]?.model.id).toBe(modelA.id);
		expect(requests[0]?.options?.reasoning).toBe(Effort.Low);
		expect(requests[0]?.options?.serviceTier).toBe("flex");
		sourceSettings.setModelRole("task", `${modelB.provider}/${modelB.id}:high`);
		await session.syncInheritedServiceTiers({ openai: "priority" });
		releaseFirst.resolve();
		await inFlight;
		expect(requests).toHaveLength(1);
		await session.waitForModelRoleSync();

		const nextPrompt = session.prompt("credential race");
		await authStarted.promise;
		sourceSettings.setModelRole("task", `${modelA.provider}/${modelA.id}:high`);
		await session.syncInheritedServiceTiers({ openai: "flex" });
		releaseAuth.resolve();
		await nextPrompt;
		expect(apiKeyCalls).toBe(3);
		const next = requests[1]!;
		expect(next.model.id).toBe(modelA.id);
		expect(next.options?.reasoning).toBe(Effort.High);
		expect(next.options?.serviceTier).toBe("flex");

		sourceSettings.setModelRole("task", `${modelA.provider}/${modelA.id}:low`);
		await session.syncInheritedServiceTiers({ openai: "priority" });
		await session.prompt("effort-only request");
		const effortOnly = requests[2]!;
		expect(effortOnly.model.id).toBe(modelA.id);
		expect(effortOnly.options?.reasoning).toBe(Effort.Low);
		expect(effortOnly.options?.serviceTier).toBe("priority");
	});
});
