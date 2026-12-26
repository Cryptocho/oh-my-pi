import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ResetCreditTarget, UsageReport } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createExtensionRuntime } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import { createAcpExtensionUiContext } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { builtinRunnerFor, withBuiltinRunner } from "../src/session/agent-session-internal";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { createCodexAutoRedeemCoordinator } from "@oh-my-pi/pi-coding-agent/session/codex-auto-reset";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, CreateElicitationRequest } from "@oh-my-pi/pi-utils/acp";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { getTestModel } from "./helpers/model-fixtures";

const EMAIL = "user@example.com";
const ACCOUNT_ID = "acct-a";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CODEX_USAGE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"usage_limit_reached"}} retry-after-ms=259200000';

/** A weekly-exhausted, limit-reached Codex account. */
function codexReport(): UsageReport {
	const now = Date.now();
	const scope = { provider: "openai-codex", accountId: ACCOUNT_ID };
	const limit = (id: string, windowId: string, label: string, resetsInMs: number, usedFraction: number) => ({
		id: `openai-codex:${id}`,
		label,
		scope,
		window: { id: windowId, label, resetsAt: now + resetsInMs },
		amount: { usedFraction, unit: "percent" as const },
	});
	return {
		provider: "openai-codex",
		fetchedAt: now,
		limits: [limit("primary", "5h", "5 Hour", 2 * HOUR, 0.1), limit("secondary", "7d", "Weekly", 72 * HOUR, 1)],
		metadata: { accountId: ACCOUNT_ID, email: EMAIL, limitReached: true },
	};
}

describe("Codex saved-reset automation", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];
	let managers: SessionManager[];
	let tempDir: TempDir;
	let extraAuthStorages: AuthStorage[];

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	});

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		sessions = [];
		managers = [];
		extraAuthStorages = [];
		tempDir = TempDir.createSync("pi-codex-reset-");
	});

	afterEach(async () => {
		vi.useRealTimers();
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		for (const manager of managers.splice(0).reverse()) await manager.close();
		for (const storage of extraAuthStorages.splice(0)) storage.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => authStorage.close());

	/** Session whose first turn hits a Codex usage limit; `acpForm` builds it the way ACP does. */
	function buildSession(
		creditExpiresInMs: number,
		acpForm?: boolean,
		options: {
			authStorage?: AuthStorage;
			modelRegistry?: ModelRegistry;
			autoRedeem?: "unset" | "yes";
			targets?: ResetCreditTarget[];
			resetLockPath?: string;
			firstRequestBarrier?: () => Promise<void>;
		} = {},
	) {
		const storage = options.authStorage ?? authStorage;
		const registry = options.modelRegistry ?? modelRegistry;
		const model = getTestModel("openai-codex", candidate => !candidate.id.includes("-spark"));
		storage.keys.setRuntime("openai-codex", "test-key");
		vi.spyOn(storage.oauth, "identity").mockReturnValue({ accountId: ACCOUNT_ID, email: EMAIL });
		vi.spyOn(storage.usage, "reports").mockImplementation(async () => [codexReport()]);
		vi.spyOn(storage.resets, "list").mockImplementation(async () => [
			{
				provider: "openai-codex",
				credentialId: 1,
				accountId: ACCOUNT_ID,
				email: EMAIL,
				active: true,
				availableCount: 1,
				credits: [
					{
						id: "credit-1",
						status: "available",
						expiresAt: new Date(Date.now() + creditExpiresInMs).toISOString(),
					},
				],
			},
		]);
		const targets = options.targets ?? [];
		vi.spyOn(storage.resets, "redeem").mockImplementation(async request => {
			targets.push(request.target);
			return { ok: true, code: "reset", provider: "openai-codex", email: EMAIL, creditId: "credit" };
		});

		const mock = createMockModel();
		let calls = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: async (requestedModel, context, streamOptions) => {
				if (++calls === 1) {
					mock.push({ throw: CODEX_USAGE_LIMIT_ERROR });
					await options.firstRequestBarrier?.();
				} else mock.push({ content: ["recovered after reset redemption"], stopReason: "stop" });
				return mock.stream(requestedModel, context, streamOptions);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"codexResets.autoRedeem": options.autoRedeem ?? "unset",
			"claudeResets.autoRedeem": "no",
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const sessionManager = SessionManager.inMemory();
		managers.push(sessionManager);
		const coordinator = createCodexAutoRedeemCoordinator();
		coordinator.resetLockPath = options.resetLockPath ?? `${tempDir.path()}/agent.db`;
		const session = new AgentSession(
			withBuiltinRunner(
				{
					agent,
					sessionManager,
					settings,
					modelRegistry: registry,
					codexResetCoordinator: coordinator,
					interactivePrompts: acpForm,
				},
				acpForm === undefined
					? undefined
					: new ExtensionRunner([], createExtensionRuntime(), tempDir.path(), sessionManager, registry),
			),
		);
		sessions.push(session);
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		return { session, targets, notices, coordinator };
	}

	/** Initializes the builtin runtime with ACP's elicitation-bridged UI context. */
	async function attachAcpClient(session: AgentSession, form: boolean): Promise<string[]> {
		const elicitations: string[] = [];
		const connection = {
			unstable_createElicitation: async (request: CreateElicitationRequest) => {
				elicitations.push(request.message);
				return { action: "decline" };
			},
		} as unknown as AgentSideConnection;
		await initializeExtensions(session, {
			mode: "rpc",
			reportSendError: () => {},
			reportRuntimeError: () => {},
			uiContext: createAcpExtensionUiContext(
				connection,
				() => session.sessionId,
				form ? { elicitation: { form: {} } } : {},
			),
		});
		return elicitations;
	}

	async function trigger(session: AgentSession) {
		mockSchedulerWaitWithClock();
		await session.prompt("trigger a codex usage limit");
		await session.waitForIdle();
	}

	it("silently spends an expiring reset from fresh idle usage while auto-redeem is unset", async () => {
		const { session, targets, notices, coordinator } = buildSession(4 * MINUTE);
		await session.fetchUsageReports(undefined, true);
		await coordinator.sweepPromise;
		expect(targets).toHaveLength(1);
		expect(notices).toEqual([]);
		expect(session.agent.state.messages).toEqual([]);
	});

	it("refreshes usage and sweeps an expiring reset while the CLI is idle", async () => {
		vi.useFakeTimers();
		const { session, targets, notices, coordinator } = buildSession(4 * MINUTE);

		vi.advanceTimersByTime(5 * MINUTE);
		await Promise.resolve();
		await coordinator.sweepPromise;

		expect(session.agent.state.messages).toEqual([]);
		expect(targets).toHaveLength(1);
		expect(notices).toEqual([]);
	});

	it("does not ask or spend for a non-expiring blocked reset while auto-redeem is unset", async () => {
		const { session, targets, notices, coordinator } = buildSession(6 * HOUR);
		await session.fetchUsageReports(undefined, true);
		await coordinator.sweepPromise;
		await trigger(session);
		expect(targets).toEqual([]);
		expect(notices).toEqual([]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	});

	it("lets a second isolated session adopt one fenced reset and retry its 429", async () => {
		const storeA = await AuthStorage.create(":memory:");
		const storeB = await AuthStorage.create(":memory:");
		extraAuthStorages.push(storeA, storeB);
		const registryA = new ModelRegistry(storeA, undefined, { ignoreLocalModelConfig: true });
		const registryB = new ModelRegistry(storeB, undefined, { ignoreLocalModelConfig: true });
		const sharedResetLockRoot = `${tempDir.path()}/shared-agent.db`;
		const targets: ResetCreditTarget[] = [];
		const requestsArrived = Promise.withResolvers<void>();
		let firstRequests = 0;
		const firstRequestBarrier = () => {
			firstRequests++;
			if (firstRequests === 2) requestsArrived.resolve();
			return requestsArrived.promise;
		};
		const a = buildSession(6 * HOUR, undefined, {
			authStorage: storeA,
			modelRegistry: registryA,
			autoRedeem: "yes",
			targets,
			resetLockPath: sharedResetLockRoot,
			firstRequestBarrier,
		});
		const b = buildSession(6 * HOUR, undefined, {
			authStorage: storeB,
			modelRegistry: registryB,
			autoRedeem: "yes",
			targets,
			resetLockPath: sharedResetLockRoot,
			firstRequestBarrier,
		});

		// Keep real scheduler waits here: mockSchedulerWaitWithClock collapses
		// the file-lock acquisition window into immediate retries.
		await Promise.all([a.session.prompt("first request"), b.session.prompt("first request")]);
		await Promise.all([a.session.waitForIdle(), b.session.waitForIdle()]);

		expect(targets).toHaveLength(1);
		expect(a.session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		expect(b.session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("silently spends an expiring reset for an ACP client without form elicitation", async () => {
		const { session, targets, notices, coordinator } = buildSession(4 * MINUTE, false);
		const elicitations = await attachAcpClient(session, false);
		await session.fetchUsageReports(undefined, true);
		await coordinator.sweepPromise;
		// Expiry salvage is consent-free; it does not ask an ACP client that cannot display forms.
		expect(builtinRunnerFor(session)?.hasUI()).toBe(true);
		expect(elicitations).toEqual([]);
		expect(targets).toHaveLength(1);
		expect(notices).toEqual([]);
		expect(session.agent.state.messages).toEqual([]);
	});

	it("does not prompt an ACP client with form elicitation before expiring-credit salvage", async () => {
		const { session, targets, notices, coordinator } = buildSession(4 * MINUTE, true);
		const elicitations = await attachAcpClient(session, true);
		await session.fetchUsageReports(undefined, true);
		await coordinator.sweepPromise;
		expect(elicitations).toEqual([]);
		expect(targets).toHaveLength(1);
		expect(notices).toEqual([]);
	});
});
