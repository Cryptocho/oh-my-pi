import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { TaskEffort } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskSession, testAgent } from "../helpers/Ucodingagen10";

const perCallSettings = (model: Model, extra: Record<string, unknown> = {}) =>
	Settings.isolated({
		"task.maxRecursionDepth": 2,
		"task.perCallModel": "on",
		"task.isolation.enabled": false,
		"compaction.enabled": false,
		modelRoles: { review: `mock/${model.id}` },
		...extra,
	});

const cleanups: (() => Promise<void>)[] = [];
let runs = 0;

/** Runs a bundled `worker` through the real executor with the supplied model catalog. */
async function runWorker(options: {
	model: Model;
	perCallModel?: string;
	models?: Model[];
	agentModelPatterns?: string[];
	effort?: TaskEffort;
	spawnHookModel?: string;
	settings?: Settings;
	assignment?: string;
	setup?: (modelRegistry: ModelRegistry) => void;
}) {
	const { model } = options;
	const run = ++runs;
	const sourceId = `executor-exact-model-${run}`;
	const agentId = `ExactModel${run}`;
	const dir = await TempDir.create("omp-executor-exact-model-");
	const cwd = dir.path();
	const authStorage = await AuthStorage.create(":memory:");
	cleanups.push(async () => {
		await AgentRegistry.global().get(agentId)?.session?.dispose();
		AgentRegistry.global().unregister(agentId);
		unregisterCustomApis(sourceId);
		authStorage.close();
		await dir.remove();
	});
	authStorage.keys.setRuntime("mock", "test-key");
	registerMockApi(sourceId);
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const models = options.models ?? [model];
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation(
		(provider, id) =>
			(provider === "mock" ? models.find(candidate => candidate.id === id) : undefined) ?? find(provider, id),
	);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => models);
	vi.spyOn(modelRegistry, "getAll").mockImplementation(() => models);
	options.setup?.(modelRegistry);
	mockDiscovery([
		{
			...testAgent("worker"),
			...(options.agentModelPatterns ? { model: options.agentModelPatterns } : {}),
			tools: ["read"],
		},
	]);
	const session = taskSession(undefined, {
		cwd,
		settings: options.settings ?? perCallSettings(model),
		authStorage,
		modelRegistry,
		restrictToolNames: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		getSessionAgents: () => [],
		emitBeforeSubagentSpawn: options.spawnHookModel ? async () => ({ model: options.spawnHookModel }) : undefined,
	});
	const execution = await runStructuredSubagent({
		session,
		invocationKind: "task",
		assignment: options.assignment ?? "Answer the question.",
		agent: "worker",
		perCallModel: options.perCallModel,
		effort: options.effort,
		structured: false,
		identity: { id: agentId },
		keepAlive: false,
	});
	return execution.result;
}

function reasoningModel(id: string, efforts: readonly Effort[]) {
	return Object.assign(createMockModel({ id, reasoning: true, handler: () => ({ content: ["Answer."] }) }), {
		thinking: { mode: "effort", efforts: [...efforts] } satisfies ThinkingConfig,
	});
}

const failure = (result: { error?: string; stderr: string; output: string }) =>
	`${result.error ?? ""}${result.stderr}${result.output}`;

describe("per-call exact selection after background discovery", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	it.each([false, true])("holds exact selection through cold discovery (%s)", async exact => {
		const model = createMockModel({
			id: "requested-model-complete",
			handler: () => ({ content: ["Exact answer."] }),
		});
		let options: sdk.CreateAgentSessionOptions | undefined;
		const result = await runWorker({
			model,
			perCallModel: exact ? `mock/${model.id}` : "mock/requested-model",
			setup: modelRegistry => {
				let warm = false;
				vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => (warm ? [model] : []));
				vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockImplementation(async () => {
					warm = true;
				});
				const createAgentSession = sdk.createAgentSession;
				vi.spyOn(sdk, "createAgentSession").mockImplementation(created => {
					warm = true;
					options ??= created;
					return createAgentSession(created);
				});
			},
		});
		if (exact) {
			expect(result.exitCode).toBe(0);
			expect(result.output).toBe("Exact answer.");
			expect(model.calls).toHaveLength(1);
			// The worker never switches models.
			expect(options?.disableModelFallback).toBe(true);
			expect(options?.disableServerSideFallback).toBe(true);
		} else {
			expect(model.calls).toHaveLength(0);
			expect(result.exitCode).not.toBe(0);
			expect(failure(result)).toMatch(/exact model|unavailable/);
		}
	});

	it("refuses the next request once the operator revokes the grant mid-run", async () => {
		const settings = perCallSettings(createMockModel({ id: "revoked-model" }), { "retry.enabled": false });
		const model = createMockModel({
			id: "revoked-model",
			responses: [
				() => {
					// The operator points the only granting role elsewhere while the worker is running.
					settings.setModelRole("review", "mock/other-model");
					return { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }] };
				},
			],
			handler: () => ({ content: ["Answer after revocation."] }),
		});
		const result = await runWorker({
			model,
			settings,
			perCallModel: `mock/${model.id}`,
			assignment: "Read notes.txt, then answer.",
		});
		// Only the request admitted before the revocation reached the model.
		expect(model.calls).toHaveLength(1);
		expect(result.output).not.toContain("Answer after revocation.");
		expect(failure(result)).toMatch(/not approved/);
	});

	it("does not attach a later role alias to an earlier explicit startup candidate", async () => {
		const explicit = reasoningModel("explicit-first", [Effort.Low, Effort.High]);
		const role = reasoningModel("task-role", [Effort.Low, Effort.High]);
		const settings = Settings.isolated({
			"task.perCallModel": "off",
			modelRoles: { task: `mock/${role.id}` },
		});
		let created: sdk.CreateAgentSessionOptions | undefined;
		const createAgentSession = sdk.createAgentSession;
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			created = options;
			return createAgentSession(options);
		});

		const result = await runWorker({
			model: explicit,
			models: [explicit, role],
			settings,
			agentModelPatterns: [`mock/${explicit.id}`, "@task"],
		});

		expect(result.exitCode).toBe(0);
		expect(created?.model).toBe(explicit);
		expect(created?.modelRole).toBeUndefined();
		expect(created?.modelRoleSync).toBe(false);
		expect(explicit.calls).toHaveLength(1);
		expect(role.calls).toHaveLength(0);
	});

	it("does not attach a leading role alias to a later explicit fallback candidate", async () => {
		const explicit = reasoningModel("explicit-after-role", [Effort.Low, Effort.High]);
		const settings = Settings.isolated({
			"task.perCallModel": "off",
			modelRoles: { task: "mock/unavailable-role" },
		});
		let created: sdk.CreateAgentSessionOptions | undefined;
		const createAgentSession = sdk.createAgentSession;
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			created = options;
			return createAgentSession(options);
		});

		const result = await runWorker({
			model: explicit,
			settings,
			agentModelPatterns: ["@task", `mock/${explicit.id}`],
		});

		expect(result.exitCode).toBe(0);
		expect(created?.model).toBe(explicit);
		expect(created?.modelRole).toBeUndefined();
		expect(created?.modelRoleSync).toBe(false);
		expect(explicit.calls).toHaveLength(1);
	});

	it.each([
		{ label: "clamps a :high selector to task.maxEffort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
		{ label: "fails a model whose lowest effort is above task.maxEffort", efforts: [Effort.High] },
	])("$label on the running worker", async ({ efforts }) => {
		const model = reasoningModel("laddered", efforts);
		const result = await runWorker({
			model,
			settings: perCallSettings(model, { "task.maxEffort": "low" }),
			perCallModel: `mock/${model.id}:high`,
		});
		if (efforts.length > 1) {
			expect(result.exitCode).toBe(0);
			// The request the provider receives runs at the ceiling, not the requested `:high`.
			expect(model.calls.map(call => call.options?.reasoning)).toEqual([Effort.Low]);
		} else {
			expect(model.calls).toHaveLength(0);
			expect(result.exitCode).not.toBe(0);
			expect(failure(result)).toMatch(/no supported thinking effort at or below task\.maxEffort=low/);
		}
	});

	it.each([
		{ suffix: ":medium", reasoning: Effort.Medium },
		{ suffix: "", hookSuffix: ":low", reasoning: Effort.High },
		{ suffix: "", reasoning: Effort.High },
		{ suffix: ":auto", reasoning: Effort.High },
	])(
		"resolves caller suffix '$suffix' and effort: hi against routing hooks",
		async ({ suffix, hookSuffix, reasoning }) => {
			const model = reasoningModel("hinted", [Effort.Low, Effort.Medium, Effort.High]);
			const result = await runWorker({
				model,
				perCallModel: `mock/${model.id}${suffix}`,
				spawnHookModel: hookSuffix ? `mock/${model.id}${hookSuffix}` : undefined,
				effort: "hi",
			});
			expect(result.exitCode).toBe(0);
			expect(model.calls.map(call => call.options?.reasoning)).toEqual([reasoning]);
		},
	);

	it.each([
		{ id: "coding-router", selector: "mock/coding-router:low", identity: "mock/coding-router", level: Effort.Low },
		{
			id: "coding-router:low",
			selector: "mock/coding-router:low:high",
			identity: "mock/coding-router:low",
			level: Effort.High,
		},
	])("persists $selector as separate identity and thinking fields", async ({ id, selector, identity, level }) => {
		const model = Object.assign(
			createMockModel({ id, reasoning: true, handler: () => ({ content: ["Persisted."] }) }),
			{ thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] } satisfies ThinkingConfig },
		);
		const init = vi.spyOn(SessionManager.prototype, "appendSessionInit");
		const result = await runWorker({
			model,
			settings: perCallSettings(model, { "task.maxEffort": "high" }),
			perCallModel: selector,
		});
		expect(result.exitCode).toBe(0);
		expect(init.mock.calls[0]?.[0]).toMatchObject({
			perCallModel: true,
			perCallModelIdentity: identity,
			perCallThinkingLevel: level,
		});
	});
});
