import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Effort, type Api, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelControls } from "@oh-my-pi/pi-coding-agent/session/model-controls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { TempDir } from "@oh-my-pi/pi-utils";

const modelA = getBundledModel("openai", "gpt-5.2")!;
const modelB = getBundledModel("openai", "gpt-5.4")!;
const selector = (model: Model<Api>): string => `${model.provider}/${model.id}`;

describe("live subagent model controls", () => {
	let dir: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		dir = TempDir.createSync("pi-live-subagent-model-sync-");
		auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		auth.keys.setRuntime("openai", "test-key");
		auth.keys.setRuntime("anthropic", "test-key");
		registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	});

	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
	});

	afterAll(() => {
		auth.close();
		dir.removeSync();
	});

	function openSession(
		options: {
			model?: Model<Api>;
			settings?: Settings;
			modelRoleSyncRole?: string;
			modelRoleEffortSync?: boolean;
			modelRoleDefaultEffort?: ConfiguredThinkingLevel;
			modelRoleAllowedProvider?: string;
			inheritServiceTiers?: boolean;
			serviceTierByFamily?: AgentSession["serviceTierByFamily"];
			agentId?: string;
			agentKind?: "main" | "sub";
			agentRegistry?: AgentRegistry;
			modelRegistry?: ModelRegistry;
			sessionManager?: SessionManager;
			streamFn?: AgentSession["agent"]["streamFn"];
		} = {},
	) {
		const model = options.model ?? modelA;
		const sessionManager = options.sessionManager ?? SessionManager.inMemory();
		const settings = options.settings ?? Settings.isolated();
		if (
			options.modelRoleSyncRole &&
			sessionManager.getLastModelChangeRole({ skipEphemeral: true }) !== options.modelRoleSyncRole
		) {
			sessionManager.appendModelChange(selector(model), options.modelRoleSyncRole);
		}
		const created = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: options.streamFn,
			}),
			sessionManager,
			settings,
			modelRegistry: options.modelRegistry ?? registry,
			modelRoleSyncRole: options.modelRoleSyncRole,
			modelRoleEffortSync: options.modelRoleEffortSync,
			modelRoleDefaultEffort: options.modelRoleDefaultEffort,
			thinkingLevel: options.modelRoleDefaultEffort,
			modelRoleAllowedProvider: options.modelRoleAllowedProvider,
			inheritServiceTiers: options.inheritServiceTiers,
			serviceTierByFamily: options.serviceTierByFamily,
			agentId: options.agentId,
			agentKind: options.agentKind,
			agentRegistry: options.agentRegistry,
		});
		sessions.push(created);
		return { session: created, settings, sessionManager };
	}

	it("resolves nested role edits and retry fallback candidates for the next child request", async () => {
		const settings = Settings.isolated({
			defaultThinkingLevel: "low",
			modelRoles: { task: selector(modelA), review: selector(modelA) },
			"retry.fallbackChains": { task: [selector(modelB)] },
		});
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendModelChange(selector(modelA), "task");
		const { session } = openSession({
			model: modelA,
			settings,
			sessionManager,
			modelRoleSyncRole: "task",
			modelRoleEffortSync: true,
		});
		sessionManager.appendModelChange(selector(modelA), "subagent:child");

		settings.setModelRole("review", selector(modelB));
		await session.waitForModelRoleSync();
		expect(session.model?.id).toBe(modelA.id);

		settings.setModelRole("task", `${selector(modelA)}:high`);
		await session.waitForModelRoleSync();
		expect(session.model?.id).toBe(modelA.id);
		expect(session.configuredThinkingLevel()).toBe(ThinkingLevel.High);

		settings.setModelRole("task", "missing/provider-model");
		await session.waitForModelRoleSync();
		expect(session.model?.id).toBe(modelB.id);
		expect(session.configuredThinkingLevel()).toBe(ThinkingLevel.Low);
	});

	it("re-resolves a role after a resumed session opens and preserves explicit child overrides", async () => {
		const resumedSettings = Settings.isolated({ modelRoles: { task: selector(modelB) } });
		const resumedManager = SessionManager.inMemory();
		resumedManager.appendModelChange(selector(modelA), "task");
		const resumed = openSession({
			model: modelA,
			settings: resumedSettings,
			sessionManager: resumedManager,
			modelRoleSyncRole: "task",
			modelRoleEffortSync: true,
		}).session;
		await resumed.syncInheritedModelRoleNow();
		expect(resumed.model?.id).toBe(modelB.id);

		const modelSettings = Settings.isolated({ modelRoles: { task: selector(modelA) } });
		const manualModel = openSession({
			model: modelA,
			settings: modelSettings,
			modelRoleSyncRole: "task",
			modelRoleEffortSync: true,
		}).session;
		const effortSettings = Settings.isolated({ modelRoles: { task: selector(modelA) } });
		const manualEffort = openSession({
			model: modelA,
			settings: effortSettings,
			modelRoleSyncRole: "task",
			modelRoleEffortSync: true,
		}).session;

		await manualModel.setModelTemporary(modelB);
		manualEffort.setThinkingLevel(ThinkingLevel.Low);
		modelSettings.setModelRole("task", selector(modelA));
		effortSettings.setModelRole("task", `${selector(modelB)}:high`);
		await Promise.all([manualModel.waitForModelRoleSync(), manualEffort.waitForModelRoleSync()]);

		expect(manualModel.model?.id).toBe(modelB.id);
		expect(manualEffort.model?.id).toBe(modelB.id);
		expect(manualEffort.configuredThinkingLevel()).toBe(ThinkingLevel.Low);
	});

	it("keeps the agent default effort when a role suffix is added and removed", async () => {
		const settings = Settings.isolated({
			defaultThinkingLevel: "high",
			modelRoles: { task: selector(modelA) },
		});
		const { session } = openSession({
			model: modelA,
			settings,
			modelRoleSyncRole: "task",
			modelRoleEffortSync: true,
			modelRoleDefaultEffort: "auto",
		});

		await session.syncInheritedModelRoleNow();
		expect(session.configuredThinkingLevel()).toBe("auto");
		settings.setModelRole("task", `${selector(modelA)}:high`);
		await session.waitForModelRoleSync();
		expect(session.configuredThinkingLevel()).toBe(ThinkingLevel.High);
		settings.setModelRole("task", selector(modelA));
		await session.waitForModelRoleSync();
		expect(session.configuredThinkingLevel()).toBe("auto");
	});

	it("keeps live role resolution within an offline child's allowed provider", async () => {
		const offlineRegistry = new ModelRegistry(auth, path.join(dir.path(), "offline-models.yml"));
		offlineRegistry.registerProvider(
			"anthropic",
			{
				api: "anthropic-messages",
				apiKey: "test-api-key",
				baseUrl: "https://example.invalid/v1",
				models: [
					{
						id: "offline-only",
						name: "offline-only",
						reasoning: true,
						thinking: {
							mode: "anthropic-adaptive",
							efforts: [Effort.Low, Effort.Medium, Effort.High],
						},
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 32_768,
						maxTokens: 1024,
					} satisfies NonNullable<ProviderConfigInput["models"]>[number],
				],
			},
			"test://offline-model",
		);
		const otherProviderModel = offlineRegistry.getAvailable().find(model => model.id === "offline-only");
		if (!otherProviderModel) throw new Error("Expected offline-only model in the temporary registry");
		const settings = Settings.isolated({
			modelRoles: { task: selector(modelA) },
			"retry.fallbackChains": { task: [selector(modelB)] },
		});
		const { session } = openSession({
			model: modelA,
			settings,
			modelRoleSyncRole: "task",
			modelRoleEffortSync: true,
			modelRoleAllowedProvider: modelA.provider,
			modelRegistry: offlineRegistry,
		});

		settings.setModelRole("task", selector(otherProviderModel));
		await session.waitForModelRoleSync();
		expect(session.model?.provider).toBe(modelA.provider);
		expect(session.model?.id).toBe(modelB.id);
	});

	it("rechecks role changes that arrive while a model switch is pending", async () => {
		const settings = Settings.isolated({ modelRoles: { task: selector(modelA) } });
		const { session } = openSession({
			model: modelA,
			settings,
			modelRoleSyncRole: "task",
			modelRoleEffortSync: true,
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const originalSetModel = ModelControls.prototype.setModel;
		let hold = true;
		ModelControls.prototype.setModel = async function (model, role, options) {
			if (hold && model.id === modelB.id) {
				hold = false;
				started.resolve();
				await release.promise;
			}
			return originalSetModel.call(this, model, role, options);
		};
		try {
			settings.setModelRole("task", selector(modelB));
			await started.promise;
			settings.setModelRole("task", selector(modelA));
			release.resolve();
			await session.waitForModelRoleSync();
			expect(session.model?.id).toBe(modelA.id);
		} finally {
			release.resolve();
			ModelControls.prototype.setModel = originalSetModel;
		}
	});

	it("keeps a manual model choice made while role metadata is loading", async () => {
		const settings = Settings.isolated({ modelRoles: { task: selector(modelA) } });
		const { session } = openSession({
			model: modelA,
			settings,
			modelRoleSyncRole: "task",
			modelRoleEffortSync: true,
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const originalRefresh = registry.refreshSelectedModelMetadata.bind(registry);
		let held = false;
		registry.refreshSelectedModelMetadata = async model => {
			if (!held && model.id === modelB.id) {
				held = true;
				started.resolve();
				await release.promise;
			}
			return originalRefresh(model);
		};
		try {
			settings.setModelRole("task", selector(modelB));
			await started.promise;
			await session.setModelTemporary(modelA);
			release.resolve();
			await session.waitForModelRoleSync();
			expect(session.model?.id).toBe(modelA.id);
		} finally {
			release.resolve();
			registry.refreshSelectedModelMetadata = originalRefresh;
		}
	});

	it("does not interrupt a running child turn or discard its conversation on a role edit", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let first = true;
		const mockA = createMockModel({
			provider: modelA.provider,
			id: modelA.id,
			handler: async () => {
				if (first) {
					first = false;
					firstStarted.resolve();
					await releaseFirst.promise;
				}
				return { content: ["first completed"], stopReason: "stop" };
			},
		});
		const mockB = createMockModel({
			provider: modelB.provider,
			id: modelB.id,
			handler: { content: ["second completed"], stopReason: "stop" },
		});
		const requestedModels: string[] = [];
		const settings = Settings.isolated({ modelRoles: { task: selector(modelA) } });
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendModelChange(selector(modelA), "task");
		const { session } = openSession({
			model: modelA,
			settings,
			sessionManager,
			modelRoleSyncRole: "task",
			modelRoleEffortSync: true,
			streamFn: (model, context, options) => {
				requestedModels.push(model.id);
				return (model.id === modelA.id ? mockA : mockB).stream(model, context, options);
			},
		});

		const inFlight = session.prompt("keep this turn");
		await firstStarted.promise;
		settings.setModelRole("task", selector(modelB));
		await session.waitForModelRoleSync();
		expect(session.model?.id).toBe(modelB.id);
		expect(session.isStreaming).toBe(true);

		releaseFirst.resolve();
		await inFlight;
		await session.prompt("next turn");
		expect(requestedModels).toEqual([modelA.id, modelB.id]);
		expect(session.agent.state.messages.some(message => message.role === "user")).toBe(true);
		expect(session.agent.state.messages.some(message => message.role === "assistant")).toBe(true);
	});

	it("propagates Fast through nested inheritors and stops at an explicit tier choice", async () => {
		const agents = new AgentRegistry();
		const root = openSession({ agentId: "root", agentRegistry: agents }).session;
		const child = openSession({
			agentId: "child",
			agentKind: "sub",
			agentRegistry: agents,
			inheritServiceTiers: true,
		}).session;
		const nested = openSession({
			agentId: "nested",
			agentKind: "sub",
			agentRegistry: agents,
			inheritServiceTiers: true,
		}).session;
		const explicit = openSession({
			agentId: "explicit",
			agentKind: "sub",
			agentRegistry: agents,
			inheritServiceTiers: false,
			serviceTierByFamily: { openai: "flex" },
		}).session;
		const childFastChanges: boolean[] = [];
		child.subscribe(event => {
			if (event.type === "fast_mode_changed") childFastChanges.push(event.active);
		});
		agents.register({ id: "root", displayName: "root", kind: "main", session: root });
		agents.register({ id: "child", displayName: "child", kind: "sub", parentId: "root", session: child });
		agents.register({ id: "nested", displayName: "nested", kind: "sub", parentId: "child", session: nested });
		agents.register({ id: "explicit", displayName: "explicit", kind: "sub", parentId: "root", session: explicit });

		expect(root.setFastMode(true)).toBe(true);
		await root.waitForServiceTierSync();
		expect(child.serviceTierByFamily.openai).toBe("priority");
		expect(nested.serviceTierByFamily.openai).toBe("priority");
		expect(root.isFastModeActive()).toBe(true);
		expect(child.isFastModeActive()).toBe(true);
		expect(nested.isFastModeActive()).toBe(true);
		expect(childFastChanges).toEqual([true]);
		expect(explicit.serviceTierByFamily.openai).toBe("flex");

		expect(child.setFastMode(false)).toBe(true);
		await child.waitForServiceTierSync();
		expect(nested.serviceTierByFamily.openai).toBeUndefined();
		expect(child.isFastModeActive()).toBe(false);
		expect(nested.isFastModeActive()).toBe(false);
		expect(root.setFastMode(false)).toBe(true);
		await root.waitForServiceTierSync();
		expect(root.setFastMode(true)).toBe(true);
		await root.waitForServiceTierSync();
		expect(child.serviceTierByFamily.openai).toBeUndefined();
		expect(nested.serviceTierByFamily.openai).toBeUndefined();
		expect(explicit.serviceTierByFamily.openai).toBe("flex");
	});
});
