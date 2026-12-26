import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { bindBuiltinExtension, createExtensionRuntime } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { withBuiltinRunner } from "../../src/session/agent-session-internal";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// Real RPC mode and AgentSession with a scripted model and internal test hooks:
// - a prompt starting with "hold-start:" pauses during key preflight (after
//   admission, before agent_start), notifies the client, and releases right after
//   session.abort() returns so the admitted prompt drops before any run starts;
// - a prompt containing "hold-resume" arms a one-shot hold in the usage preflight
//   (retry.usageAwareFallback is on) right after the next session.abort() returns:
//   the next authStorage.health.model call notifies the client and settles only when
//   its signal aborts, so a resumed continuation waits there, before agent_start,
//   until the next abort; every other call reports unknown usage health at once;
// - a prompt containing "agent-followup" queues an agent-attributed follow-up on
//   turn_start and notifies the client once it is queued;
// - a model call whose last user message contains "long turn" stays open until the
//   abort; every other call replies at once;
// - SETTLE_HOLD_GOAL_HOOK=1 holds a loaded session transition for four macrotasks,
//   longer than a settle check's two hops, then waits for abort_branch_summary.
// Optional env knobs:
// - SETTLE_HOLD_PERSIST=1: persist the session under cwd instead of in-memory;
// - SETTLE_HOLD_PAUSED_JOB=1: register a long-lived owned background job so a finished turn yields paused;
// - SETTLE_HOLD_PROVIDER_SESSION_ID=<id>: pin AgentSession's providerSessionId;
// - SETTLE_HOLD_SLOW_LOAD_MS=<ms>: delay every session-file load (a switch's target load) by that long.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("openai", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const sessionManager =
	Bun.env.SETTLE_HOLD_PERSIST === "1" ? SessionManager.create(cwd, cwd) : SessionManager.inMemory(cwd);
const runtime = createExtensionRuntime();
const slowLoadMs = Number(Bun.env.SETTLE_HOLD_SLOW_LOAD_MS ?? 0);
if (slowLoadMs > 0) {
	const setSessionFile = sessionManager.setSessionFile.bind(sessionManager);
	sessionManager.setSessionFile = async sessionFile => {
		await Bun.sleep(slowLoadMs);
		await setSessionFile(sessionFile);
	};
}

let holdRelease: PromiseWithResolvers<void> | undefined;
let goalHookRelease: PromiseWithResolvers<void> | undefined;
let holdStartRequested = false;
let resumeHoldRequested = false;
let preflightHoldArmed = false;
let agentFollowUpRequested = false;
const extension = await bindBuiltinExtension(
	pi => {
		pi.on("input", event => {
			if (event.text.startsWith("hold-start:")) holdStartRequested = true;
			if (event.text.includes("hold-resume")) resumeHoldRequested = true;
			if (event.text.includes("agent-followup")) agentFollowUpRequested = true;
			return undefined;
		});
	},
	cwd,
	new EventBus(),
	runtime,
	"test:settle-hold",
);
const extensionRunner = new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry);
const held: MockResponse = { content: ["Held"], delayMs: 600_000 };
const reply: MockResponse = { content: ["Done"] };
const mock = createMockModel({
	handler: context => {
		const content = context.messages.findLast(message => message.role === "user")?.content;
		const text =
			typeof content === "string" ? content : content?.map(part => (part.type === "text" ? part.text : "")).join("");
		return text?.includes("long turn") ? held : reply;
	},
});
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("openai", "gpt-4o-mini")!, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const jobs = Bun.env.SETTLE_HOLD_PAUSED_JOB === "1" ? new AsyncJobManager({}) : undefined;
const providerSessionId = Bun.env.SETTLE_HOLD_PROVIDER_SESSION_ID || undefined;
const session = new AgentSession(
	withBuiltinRunner(
		{
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"retry.usageAwareFallback": true,
			}),
			modelRegistry,
			...(providerSessionId ? { providerSessionId } : {}),
			...(jobs ? { agentId: "Main", ownedAsyncJobManager: jobs } : {}),
		},
		extensionRunner,
	),
);
const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
modelRegistry.getApiKey = async (...args) => {
	if (holdStartRequested) {
		holdStartRequested = false;
		const gate = Promise.withResolvers<void>();
		holdRelease = gate;
		session.emitNotice("info", "start held");
		await gate.promise;
	}
	return getApiKey(...args);
};
session.subscribe(event => {
	if (event.type !== "turn_start" || !agentFollowUpRequested) return;
	agentFollowUpRequested = false;
	const unsubscribe = agent.onQueueChange(() => {
		if (session.queuedMessageCount === 0) return;
		unsubscribe();
		session.emitNotice("info", "agent followup queued");
	});
	void session
		.sendCustomMessage(
			{ customType: "test-agent-followup", content: "agent follow-up", display: true, attribution: "agent" },
			{ deliverAs: "followUp" },
		)
		.catch(error => session.emitNotice("error", String(error)));
});
if (Bun.env.SETTLE_HOLD_GOAL_HOOK === "1") {
	const setSessionFile = sessionManager.setSessionFile.bind(sessionManager);
	sessionManager.setSessionFile = async sessionFile => {
		await setSessionFile(sessionFile);
		const gate = Promise.withResolvers<void>();
		goalHookRelease = gate;
		for (let hop = 0; hop < 4; hop++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		}
		session.emitNotice("info", "goal hook held");
		await gate.promise;
	};
}
jobs?.register("bash", "wake the run", ({ signal }) => delay(600_000, "job finished", { signal }), { ownerId: "Main" });
authStorage.health.model = (_provider, { signal }) => {
	if (!preflightHoldArmed) return Promise.resolve({ state: "unknown" as const, accounts: [] });
	preflightHoldArmed = false;
	const aborted = Promise.withResolvers<never>();
	const release = () => aborted.reject(signal?.reason);
	if (signal?.aborted) release();
	else signal?.addEventListener("abort", release, { once: true });
	session.emitNotice("info", "preflight held");
	return aborted.promise;
};
const originalAbort = session.abort.bind(session);
session.abort = async (...args) => {
	const gate = holdRelease;
	holdRelease = undefined;
	gate?.resolve();
	try {
		await originalAbort(...args);
	} finally {
		if (resumeHoldRequested) {
			resumeHoldRequested = false;
			preflightHoldArmed = true;
		}
	}
};
const originalAbortBranchSummary = session.abortBranchSummary.bind(session);
session.abortBranchSummary = () => {
	const gate = goalHookRelease;
	goalHookRelease = undefined;
	gate?.resolve();
	originalAbortBranchSummary();
};
await runRpcMode(session);
