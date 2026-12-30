import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { isProviderEnabled, resetCapabilityForTests } from "@oh-my-pi/pi-coding-agent/capability";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { effectsSettings } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeWithSettings } from "@oh-my-pi/pi-coding-agent/discovery";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// A top-level SDK session holds process-wide state on its settings until disposed: setting effects (theme, credential
// redaction fallback, request limits), and discovery provider toggles. Holds stack across
// concurrent sessions; none may outlive its session, a startup failure must not leave them bound to a discarded
// Settings instance, and subagent overlays and helper sessions must not take them over.
describe("createAgentSession process-state holds", () => {
	const kit = new LeanSessionKit("pi-sdk-process-state-");
	const releases: Array<() => void> = [];
	const topLevel = (values: Record<string, unknown> = {}) =>
		Settings.isolated({ "compaction.enabled": false, ...values });
	const startSubagent = (parent: Settings) =>
		kit.start({
			settings: createSubagentSettings(parent),
			parentTaskPrefix: "0-Sub",
			taskDepth: 1,
			agentId: "0-Sub",
		});
	/** A helper session (e.g. a security scan) on a clone of the host settings. */
	const startHelper = async (host: Settings, agentId?: string) =>
		kit.start({
			settings: await host.cloneForCwd(kit.dir.path()),
			bindProcessState: false,
			...(agentId ? { agentId } : {}),
		});

	afterEach(async () => {
		await kit.disposeSessions();
		for (const release of releases.splice(0).reverse()) release();
		resetCapabilityForTests();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	it("releases the effects and provider holds when startup fails", async () => {
		const previousEffects = effectsSettings();
		releases.push(initializeWithSettings(Settings.isolated({ disabledProviders: ["claude"] })));
		const otherAuth = createInMemoryAuthStorage();
		releases.push(() => otherAuth.close());
		await expect(kit.create({ modelRegistry: new ModelRegistry(otherAuth) })).rejects.toThrow(
			"must be the same instance",
		);
		expect(effectsSettings()).toBe(previousEffects);
		expect(isProviderEnabled("claude")).toBe(false);
	});

	it("keeps effects and provider toggles driven by the remaining session when the first of two is disposed", async () => {
		const previousEffects = effectsSettings();
		releases.push(initializeWithSettings(Settings.isolated()));
		const secondSettings = Settings.isolated({ disabledProviders: ["cursor"] });
		const first = await kit.start({ settings: Settings.isolated({ disabledProviders: ["claude"] }) });
		const second = await kit.start({ settings: secondSettings });

		await first.dispose();
		expect(effectsSettings()).toBe(secondSettings);
		expect(isProviderEnabled("claude")).toBe(true);
		expect(isProviderEnabled("cursor")).toBe(false);

		await second.dispose();
		expect(effectsSettings()).toBe(previousEffects);
		expect(isProviderEnabled("cursor")).toBe(true);
	});

	it("keeps following the parent's disabledProviders after a subagent session starts", async () => {
		const parent = topLevel();
		await kit.start({ settings: parent });
		await startSubagent(parent);
		cfgDisabledProviders.set(parent, ["claude"]);
		expect(isProviderEnabled("claude")).toBe(false);
		cfgDisabledProviders.set(parent, []);
		expect(isProviderEnabled("claude")).toBe(true);
	});

	it("a helper session releases only its spawn tree and leaves the host tree revivable", async () => {
		const hostSettings = topLevel();
		const host = await kit.start({ settings: hostSettings });
		const helper = await startHelper(hostSettings, "Scan");
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		const worker = registry.register({
			id: "Worker",
			displayName: "task",
			kind: "sub",
			ownerKey: host.instanceKey,
			session: null,
			status: "parked",
		});
		const reviewer = registry.register({
			id: "Reviewer",
			displayName: "task",
			kind: "sub",
			ownerKey: helper.instanceKey,
			session: null,
			status: "parked",
		});
		const revived = { dispose: async () => {} } as unknown as AgentSession;
		lifecycle.adopt("Worker", { idleTtlMs: 0, revive: async () => revived }, worker);
		lifecycle.adopt("Reviewer", { idleTtlMs: 0 }, reviewer);

		await helper.dispose();

		expect(registry.get("Worker")).toBe(worker);
		expect(registry.get("Reviewer")).toBeUndefined();
		expect(lifecycle.has("Worker", worker)).toBe(true);
		expect(await lifecycle.ensureLive("Worker")).toBe(revived);
	});

	it("keeps host edits reaching discovery during a helper session and after a top-level session ends", async () => {
		const host = topLevel();
		releases.push(initializeWithSettings(host));
		const helper = await startHelper(host);
		cfgDisabledProviders.set(host, ["claude"]);
		expect(isProviderEnabled("claude")).toBe(false);
		await helper.dispose();

		const session = await kit.start({ settings: topLevel() });
		expect(isProviderEnabled("claude")).toBe(true);
		await session.dispose();

		cfgDisabledProviders.set(host, ["cursor"]);
		expect(isProviderEnabled("claude")).toBe(true);
		expect(isProviderEnabled("cursor")).toBe(false);
	});
});
