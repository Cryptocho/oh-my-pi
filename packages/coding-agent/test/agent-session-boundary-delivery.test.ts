import { afterEach, beforeEach, describe, expect, it, mock as bunMock, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	BOUNDARY_MESSAGE_DISCARD,
	type CommittableBoundaryMessage,
	type AgentMessage,
	type AgentTool,
} from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";

const slowCall: MockHandler = { content: [{ type: "toolCall", name: "slow", arguments: {} }] };

/** A model call that signals `started`, then streams until aborted. */
function stall(started: PromiseWithResolvers<void>, content = "working"): MockHandler {
	return () => {
		started.resolve();
		return { content: [content], delayMs: 60_000 };
	};
}

function testSettings(overrides: Readonly<Record<string, unknown>> = {}): Settings {
	const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false, ...overrides });
	settings.setModelRole("default", "openai/gpt-test");
	return settings;
}

function createSlowTool() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const state = { abortSeen: false };
	const tool: AgentTool = {
		name: "slow",
		label: "Slow",
		description: "Blocks until released",
		parameters: type({}),
		execute: async (_id, _params, signal) => {
			started.resolve();
			signal?.addEventListener("abort", () => {
				state.abortSeen = true;
			});
			await release.promise;
			return { content: [{ type: "text", text: "SLOW_DONE" }] };
		},
	};
	return { tool, started, release, state };
}

/** Holds image normalization until released. */
function holdNormalize() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
		started.resolve();
		await release.promise;
		return images;
	});
	return { started, release };
}

function extMessage(content: string, display = false) {
	return { customType: "ext-message", content, display, attribution: "agent" as const };
}

function sent(mock: MockModel, index: number): string {
	return JSON.stringify(mock.calls.at(index)?.context.messages);
}

function transcriptCount(session: AgentSession, text: string): number {
	return session.agent.state.messages.filter(message => JSON.stringify(message).includes(text)).length;
}

function ircMessage(id: string, from: string, to: string, body: string): IrcMessage {
	return { id, from, to, body, ts: Date.now() };
}

function bridgeHost(overrides: Partial<IrcBridgeHost> = {}): IrcBridgeHost {
	return {
		agent: {} as Agent,
		isDisposed: () => false,
		isStreaming: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: () => {},
		...overrides,
	};
}

const userMessage = (text: string): AgentMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	attribution: "user",
	timestamp: Date.now(),
});

const peerWake: AgentMessage = {
	role: "custom",
	customType: "irc:incoming",
	content: "peer ping",
	display: true,
	details: { id: "w1", from: "peer", message: "peer ping" },
	attribution: "agent",
	timestamp: Date.now(),
};

function llmText(message: Context["messages"][number]): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** The model call delivering `text` carries it with `m1` expanded, right after the only notice announcing `m1`. */
function expectAnnouncedMention(calls: readonly { context: Context }[], text: string): void {
	expect(calls.length).toBe(2);
	const texts = calls[1]!.context.messages.map(llmText);
	const messageIndex = texts.findIndex(candidate => candidate.startsWith(`${text} <MDL id="1" agent="m1"`));
	const noticeIndexes = texts.flatMap((candidate, index) => (candidate.includes("Now available:") ? [index] : []));
	expect(messageIndex).toBeGreaterThan(-1);
	expect(noticeIndexes).toEqual([messageIndex - 1]);
	expect(texts[messageIndex - 1]).toContain("`m1`");
	expect(texts.join("\n")).not.toContain("^openai/gpt-test");
}

describe("AgentSession boundary and queued delivery", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-boundary-delivery-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
		AsyncJobManager.resetForTests();
		bunMock.restore();
	});

	interface SessionSetup {
		responses?: MockHandler[];
		tools?: AgentTool[];
		settings?: Settings;
		config?: Partial<AgentSessionConfig>;
	}

	/** Model calls follow `responses`, then answer "ok". */
	function createSession({ responses = [], tools = [], settings = testSettings(), config }: SessionSetup = {}) {
		const mock = createMockModel({ provider: "openai", id: "gpt-test", responses, handler: { content: ["ok"] } });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			...config,
		});
		session = created;
		return { session: created, mock, agent };
	}

	async function createTargetSessionFile(sessionDir: string): Promise<string> {
		const target = SessionManager.create(tempDir.path(), sessionDir);
		target.appendMessage({ role: "user", content: "target", timestamp: Date.now() });
		await target.ensureOnDisk();
		const file = target.getSessionFile();
		if (!file) throw new Error("Expected target session file");
		await target.close();
		return file;
	}

	it.each([false, true])(
		"a user steer ends an owned-job wait without consuming the later job result (agent registry: %s)",
		async withRegistry => {
			const nextCall = Promise.withResolvers<void>();
			const waitStarted = Promise.withResolvers<void>();
			const job = Promise.withResolvers<string>();
			const manager: AsyncJobManagerApi = new AsyncJobManager({});
			const settings = testSettings({ "launch.enabled": false });
			const wait = new WaitTool({
				cwd: tempDir.path(),
				settings,
				asyncJobManager: manager,
				getAgentId: () => "Main",
				...(withRegistry ? { agentRegistry: AgentRegistry.global() } : {}),
			} as ToolSession);
			const { session, mock } = createSession({
				responses: [
					{ content: [{ type: "toolCall", id: "wait-1", name: "wait", arguments: {} }] },
					() => {
						nextCall.resolve();
						return { content: ["Acknowledged."] };
					},
				],
				tools: [wait as unknown as AgentTool],
				settings,
				config: { agentId: "Main", asyncJobManager: manager },
			});
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			await session.deliverIrcMessage(ircMessage("parked-peer", "Peer", "Main", "deferred wake"));
			await setImmediate();
			session.subscribe(event => {
				if (event.type === "tool_execution_start" && event.toolName === "wait") waitStarted.resolve();
			});
			manager.register("bash", "pending", () => job.promise, { ownerId: "Main" });
			const run = session.prompt("go");
			try {
				await waitStarted.promise;
				await Bun.sleep(450);
				expect(mock.calls).toHaveLength(1);
				expect(manager.getRunningJobs({ ownerId: "Main" })).toHaveLength(1);
				await session.sendUserMessage("STEER_DURING_WAIT", { deliverAs: "steer" });
				const timer = setTimeout(() => nextCall.reject(new Error("Steer remained behind the pending wait")), 1_500);
				try {
					await nextCall.promise;
				} finally {
					clearTimeout(timer);
				}
				expect(sent(mock, 1)).toContain("STEER_DURING_WAIT");
				expect(sent(mock, 1)).toContain("Wait interrupted by message.");
				expect(sent(mock, 1)).not.toContain("deferred wake");
				expect(manager.getRunningJobs({ ownerId: "Main" })).toHaveLength(1);
			} finally {
				job.resolve("JOB_RESULT_AFTER_STEER");
				await run;
				await session.waitForRunEnd();
			}
			expect(
				session.agent.state.messages.filter(
					message => message.role === "user" && JSON.stringify(message.content).includes("STEER_DURING_WAIT"),
				),
			).toHaveLength(1);
			expect(sent(mock, -1)).toContain("JOB_RESULT_AFTER_STEER");
			expect(transcriptCount(session, "JOB_RESULT_AFTER_STEER")).toBe(1);
			await session.setWorkPoolYieldItems([]);
			await session.waitForIdle();
			expect(sent(mock, -1)).toContain("deferred wake");
		},
	);

	it("runs a prompt sent during an IRC wake turn as the next turn instead of failing busy", async () => {
		const wakeStarted = Promise.withResolvers<void>();
		const wakeReply = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [
				async () => {
					wakeStarted.resolve();
					await wakeReply.promise;
					return { content: ["wake reply"] };
				},
				{ content: ["prompt reply"] },
			],
			config: { agentId: "Main" },
		});
		await session.deliverIrcMessage(ircMessage("wake-1", "Peer", "Main", "PING_FROM_PEER"));
		await wakeStarted.promise;
		expect(session.isStreaming).toBe(true);
		// No streaming behavior: the caller asked for a turn of its own, which the agent-started run must not refuse.
		const prompted = session.prompt("CLIENT_PROMPT");
		wakeReply.resolve();
		expect(await prompted).toBe(true);
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 0)).toContain("PING_FROM_PEER");
		expect(sent(mock, 0)).not.toContain("CLIENT_PROMPT");
		expect(sent(mock, 1)).toContain("CLIENT_PROMPT");
	});

	it("a queued steer survives a non-user abort and is delivered on resume", async () => {
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({ responses: [stall(started), { content: ["peer reply"] }] });

		const run = session.prompt("go");
		await started.promise;
		await session.sendUserMessage("STRANDED_USER_STEER", { deliverAs: "steer" });
		// A non-user abort does not suppress auto-resume like Esc does; it skips the loop's final
		// boundary poll, leaving the queued steer to resume through the normal message drain.
		await session.abort({ reason: "internal" });
		await session.waitForIdle();
		await run.catch(() => {});

		expect(sent(mock, 1)).toContain("STRANDED_USER_STEER");
		expect(
			session.agent.state.messages.some(
				message => message.role === "user" && JSON.stringify(message.content).includes("STRANDED_USER_STEER"),
			),
		).toBe(true);
		expect(mock.calls.length).toBe(2);
	});

	it("an idle custom message starts a turn when explicitly requested", async () => {
		const { session, mock } = createSession();
		const startedTurn = await session.sendCustomMessage(extMessage("IDLE_STEER_BODY"), {
			deliverAs: "steer",
			triggerTurn: true,
		});
		await session.waitForIdle();

		expect(startedTurn).toBe(true);
		expect(mock.calls).toHaveLength(1);
		expect(sent(mock, 0)).toContain("IDLE_STEER_BODY");
	});

	// #21768: a kept-alive subagent's agent-initiated turn ran unobserved, so its result never reached the parent.
	it("an agent-initiated turn on an idle session is observed until it ends", async () => {
		const { session } = createSession();
		const events: string[] = [];
		session.setIrcWakeTurnObserver(records => {
			events.push(`start:${JSON.stringify(records).includes("ADVISOR_NOTE")}`);
			return async () => {
				events.push("finish");
			};
		});
		await session.sendCustomMessage(extMessage("ADVISOR_NOTE"), { triggerTurn: true });
		await session.waitForIdle();
		await session.waitForTurnObservations();

		expect(events).toEqual(["start:true", "finish"]);
	});

	it("two custom steers sent back to back to an idle session both reach the model, in order", async () => {
		const { session, mock } = createSession();
		await Promise.all([
			session.sendCustomMessage(extMessage("FIRST_STEER", true), { deliverAs: "steer", triggerTurn: true }),
			session.sendCustomMessage(extMessage("SECOND_STEER", true), { deliverAs: "steer", triggerTurn: true }),
		]);
		await session.waitForIdle();

		const last = sent(mock, -1);
		expect(last).toContain("SECOND_STEER");
		expect(last.indexOf("FIRST_STEER")).toBeGreaterThan(-1);
		expect(last.indexOf("FIRST_STEER")).toBeLessThan(last.indexOf("SECOND_STEER"));
		const persisted = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message")
			.map(entry => entry.content);
		expect(persisted).toEqual(["FIRST_STEER", "SECOND_STEER"]);
	});

	it.each([
		["newSession", (s: AgentSession, _target: string) => s.newSession()],
		["switchSession", (s: AgentSession, target: string) => s.switchSession(target)],
	] as const)("a queued steer during an aborted turn does not leak across %s", async (_name, transition) => {
		const sessionDir = path.join(tempDir.path(), "sessions");
		const targetFile = await createTargetSessionFile(sessionDir);
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [stall(started)],
			config: { sessionManager: SessionManager.create(tempDir.path(), sessionDir) },
		});
		const run = session.prompt("go");
		await started.promise;
		await session.sendUserMessage("LEAK_CANDIDATE_STEER", { deliverAs: "steer" });

		// The transition aborts the run, skipping the loop's final boundary poll; uncleared, the steer
		// would flush into the new transcript at the next prompt.
		expect(await transition(session, targetFile)).toBe(true);
		await run.catch(() => {});
		await session.waitForIdle();
		expect(transcriptCount(session, "LEAK_CANDIDATE_STEER")).toBe(0);

		await session.prompt("ping");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).not.toContain("LEAK_CANDIDATE_STEER");
	});

	it("#queueCustomMessage schedules an idle steer without leaving it queued", async () => {
		// The run can settle while #queueCustomMessage awaits normalization; promptCustomMessage's
		// queueOnly path on an idle session hits the same code and must start its queued turn.
		const { session, mock } = createSession();

		await session.promptCustomMessage(extMessage("SETTLED_RACE_STEER"), {
			streamingBehavior: "steer",
			queueOnly: true,
		});
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(sent(mock, 0)).toContain("SETTLED_RACE_STEER");
	});

	it("sendCustomMessage(deliverAs: 'steer') folds into context instead of starting a turn after a user interrupt", async () => {
		// A user Esc that settled the run (possibly while normalization ran) must not be undone by
		// a fresh autonomous turn.
		const slow = createSlowTool();
		const { session, mock } = createSession({ responses: [slowCall], tools: [slow.tool] });
		const run = session.prompt("go");
		await slow.started.promise;
		slow.release.resolve();
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await run.catch(() => {});
		await session.waitForIdle();
		const callsBefore = mock.calls.length;

		const dispatched = await session.sendCustomMessage(extMessage("SUPPRESSED_STEER"), { deliverAs: "steer" });

		expect(dispatched).toBe(false);
		expect(mock.calls).toHaveLength(callsBefore);
		expect(transcriptCount(session, "SUPPRESSED_STEER")).toBe(1);
	});

	it("a steer dropped after user stop does not enable a background wake to restart the run", async () => {
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({ responses: [stall(started)] });
		const run = session.prompt("go");
		await started.promise;

		const normalize = holdNormalize();
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const dropped = session.prompt("discard this steer", {
			images: [image],
			streamingBehavior: "steer",
			throwOnDrop: true,
		});
		await normalize.started.promise;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await run.catch(() => {});
		normalize.release.resolve();
		await expect(dropped).rejects.toBeInstanceOf(PromptDroppedError);

		session.yieldQueue.register<string>("stop-latch-probe", {
			build: entries => ({
				role: "custom",
				customType: "stop-latch-probe",
				content: entries.join("\n"),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		await session.yieldQueue.enqueueWithReceipt("stop-latch-probe", "PROBE");
		expect(mock.calls).toHaveLength(1);
		expect(transcriptCount(session, "PROBE")).toBe(1);
	});

	it("keeps late TTSR warnings queued until an explicit turn instead of waking an idle session", async () => {
		const { session, mock } = createSession();
		session.yieldQueue.enqueue("ttsr-injection", { content: "LATE_TTSR_WARNING", ruleNames: ["test-rule"] });

		expect(mock.calls).toHaveLength(0);
		expect(session.yieldQueue.has("ttsr-injection")).toBe(true);
		await session.prompt("continue");
		await session.waitForIdle();

		expect(mock.calls.length).toBeGreaterThan(0);
		expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes("LATE_TTSR_WARNING"))).toBe(true);
		expect(session.yieldQueue.has("ttsr-injection")).toBe(false);
	});

	it("a triggered custom steer reports false when its agent-initiated turn never dispatches", async () => {
		// An abort racing the usage-aware preflight returns before agent.prompt; callers treating the
		// boolean as proof of dispatched work (RPC's hasAgentMessageTask gate) must see false.
		const { session, mock } = createSession();
		const dispatched = session.sendCustomMessage(extMessage("PREFLIGHT_RACE_STEER"), {
			deliverAs: "steer",
			triggerTurn: true,
		});
		// isStreaming flips synchronously with the preflight's abort-controller registration; abort
		// lands inside the preflight's first await.
		while (!session.isStreaming) await Promise.resolve();
		await session.abort({ reason: "internal" });

		expect(await dispatched).toBe(false);
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
	});

	it("marks parent IRC but not peer IRC across idle wakes", async () => {
		const wakeRecords: AgentMessage[] = [];
		const irc = new IrcBridge(
			bridgeHost({
				wakeForIrc: records => wakeRecords.push(...records),
			}),
		);
		const registry = AgentRegistry.global();
		const recipient = "ParentMarkerRecipient";
		registry.register({
			id: recipient,
			displayName: "task",
			kind: "sub",
			parentId: "ParentMarkerSender",
			session: null,
		});
		try {
			await irc.deliver(ircMessage("parent-wake", "ParentMarkerSender", recipient, "parent assignment"));
			await irc.deliver(ircMessage("peer-wake", "PeerMarkerSender", recipient, "peer note"));
			expect(wakeRecords[0]).toMatchObject({
				customType: "irc:incoming",
				details: { from: "ParentMarkerSender", fromParent: true },
			});
			const peer = wakeRecords[1];
			if (peer?.role !== "custom") throw new Error("Expected peer IRC wake record");
			expect(peer).toMatchObject({ customType: "irc:incoming", details: { from: "PeerMarkerSender" } });
			expect(peer.details).not.toHaveProperty("fromParent");
		} finally {
			registry.unregister(recipient);
		}
	});

	it("IrcBridge.restorePending merges a rolled-back snapshot ahead of records queued during the rollback", () => {
		// e.g. an IRC auto-reply appended while a rolled-back switchSession's async work ran.
		const irc = new IrcBridge(bridgeHost());
		const original = userMessage("ORIGINAL");
		irc.queueBoundary([original]);
		const snapshot = irc.clearPending();
		expect(irc.hasPending()).toBe(false);
		const duringRollback = userMessage("DURING_ROLLBACK");
		irc.queueBoundary([duringRollback]);

		irc.restorePending(snapshot);
		expect(irc.drainPending()).toEqual([original, duringRollback]);
	});

	it("IrcBridge boundary snapshots carry deferred wakes with the other queues", () => {
		// A parked wake surviving a session switch would wake the new transcript with the old peer message.
		const irc = new IrcBridge(bridgeHost());
		irc.queueDeferredWake([peerWake]);
		const snapshot = irc.clearPending();
		expect(irc.hasPending()).toBe(false);
		expect(irc.drainDeferredWakes()).toEqual([]);
		irc.restorePending(snapshot);
		expect(irc.drainDeferredWakes()).toEqual([peerWake]);
		expect(irc.hasPending()).toBe(false);
	});

	it("restores an IRC record when a later stop-boundary cancellation discards it", async () => {
		const original = Agent.prototype.setBoundaryMessageProvider;
		let getBoundaryMessages: Parameters<Agent["setBoundaryMessageProvider"]>[0];
		spyOn(Agent.prototype, "setBoundaryMessageProvider").mockImplementation(function (this: Agent, provider) {
			if (provider) getBoundaryMessages = provider;
			original.call(this, provider);
		});
		const started = Promise.withResolvers<void>();
		const { session } = createSession({ responses: [stall(started)], config: { agentId: "Main" } });
		const run = session.prompt("go");
		await started.promise;
		await session.deliverIrcMessage(ircMessage("cancelled-boundary", "Peer", "Main", "still pending"));

		if (!getBoundaryMessages) throw new Error("Session did not register its boundary provider");
		const boundary = await getBoundaryMessages("stop");
		const first = boundary[0];
		if (typeof first !== "function") throw new Error("Expected a pending IRC boundary message");
		const message = first() as CommittableBoundaryMessage;
		message[BOUNDARY_MESSAGE_DISCARD]?.(new Error("follow-up queue cancelled"));
		await setImmediate();

		expect(session.hasQueuedIrcFrom("Peer")).toBe(true);
		await session.dispose();
		await run.catch(() => {});
	});

	it("IrcBridge parks deferred wakes where turn injection cannot flush them", () => {
		// Flushing a pooled deferred wake as a regular boundary message, with no observer, would never answer the sender.
		const emitted: AgentMessage[] = [];
		const irc = new IrcBridge(
			bridgeHost({
				agent: {
					emitExternalEvent: (event: { message: AgentMessage }) => emitted.push(event.message),
				} as unknown as Agent,
			}),
		);
		const boundaryNote = userMessage("NOTE");
		irc.queueDeferredWake([peerWake]);
		irc.queueBoundary([boundaryNote]);
		expect(irc.hasPending()).toBe(true);
		irc.flushPending();
		expect(emitted).toEqual([boundaryNote, boundaryNote]);
		expect(irc.drainPending()).toEqual([]);
		expect(irc.drainDeferredWakes()).toEqual([peerWake]);
		expect(irc.hasPending()).toBe(false);
	});

	it("validates the session generation before an idle sendCustomMessage steer", async () => {
		// Normalization outliving a concurrent newSession() must not prompt or fold the stale message.
		const { session } = createSession();
		const normalize = holdNormalize();
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const dispatched = session.sendCustomMessage(
			{
				customType: "ext-message",
				content: [{ type: "text", text: "IDLE_GENERATION_STEER" }, image],
				display: true,
				attribution: "agent",
			},
			{ deliverAs: "steer", triggerTurn: true },
		);
		await normalize.started.promise;
		await session.newSession();
		normalize.release.resolve();

		expect(await dispatched).toBe(false);
		expect(transcriptCount(session, "IDLE_GENERATION_STEER")).toBe(0);
	});

	it("rejects a queued custom steer with throwOnDrop when newSession replaces its transcript", async () => {
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		const { session } = createSession({ config: { sessionManager } });
		await session.prompt("original session");
		await session.waitForIdle();
		await sessionManager.ensureOnDisk();
		const originalFile = sessionManager.getSessionFile();
		if (!originalFile) throw new Error("Expected original session file");

		const marker = "DROPPED_CUSTOM_STEER";
		const normalize = holdNormalize();
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const queued = session.promptCustomMessage(
			{ ...extMessage(marker, true), content: [{ type: "text", text: marker }, image] },
			{ streamingBehavior: "steer", queueOnly: true, throwOnDrop: true },
		);
		try {
			await normalize.started.promise;
			expect(await session.newSession()).toBe(true);
		} finally {
			normalize.release.resolve();
		}

		await expect(queued).rejects.toBeInstanceOf(PromptDroppedError);
		await session.waitForIdle();
		expect(await Bun.file(originalFile).text()).not.toContain(marker);
		expect(JSON.stringify(sessionManager.getEntries())).not.toContain(marker);
		expect(transcriptCount(session, marker)).toBe(0);
	});

	it("drops a steer that finishes preprocessing while newSession() has disconnected the agent", async () => {
		// newSession() disconnects before it bumps the generation; late admission must not queue on that gap.
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({ responses: [stall(started)] });
		const run = session.prompt("go");
		await started.promise;

		const advisorsGateReached = Promise.withResolvers<void>();
		const releaseAdvisorsGate = Promise.withResolvers<void>();
		const drainAndDetach = SessionAdvisors.prototype.drainAndDetachRecorders;
		spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementation(async function (
			this: SessionAdvisors,
		) {
			advisorsGateReached.resolve();
			await releaseAdvisorsGate.promise;
			return drainAndDetach.call(this);
		});
		const normalize = holdNormalize();

		const queued = session.sendUserMessage("DISCONNECTED_STEER", { deliverAs: "steer" });
		await normalize.started.promise;
		const created = session.newSession();
		// Disconnect/abort have run; agent.reset() and the generation bump have not.
		await advisorsGateReached.promise;
		normalize.release.resolve();
		await expect(queued).rejects.toBeInstanceOf(PromptDroppedError);

		releaseAdvisorsGate.resolve();
		expect(await created).toBe(true);
		await run.catch(() => {});
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(transcriptCount(session, "DISCONNECTED_STEER")).toBe(0);
	});

	it("preserves a normalized steer across a rolled-back switchSession()", async () => {
		// switchSession() bumps the generation, then restores it on failure; a steer normalized in
		// that window belongs to the still-live original session.
		const sessionDir = path.join(tempDir.path(), "sessions");
		const targetFile = await createTargetSessionFile(sessionDir);
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [stall(started)],
			config: { sessionManager: SessionManager.create(tempDir.path(), sessionDir) },
		});
		const run = session.prompt("go");
		await started.promise;

		const normalize = holdNormalize();
		const setSessionFileReached = Promise.withResolvers<void>();
		const failSetSessionFile = Promise.withResolvers<void>();
		spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			setSessionFileReached.resolve();
			await failSetSessionFile.promise;
			throw new Error("forced switchSession failure");
		});
		const rollbackReached = Promise.withResolvers<void>();
		const releaseRollback = Promise.withResolvers<void>();
		session.setSessionSwitchReconciler(async () => {
			rollbackReached.resolve();
			await releaseRollback.promise;
		});
		let steerSettled = false;
		const queued = session.sendUserMessage("ROLLBACK_STEER", { deliverAs: "steer" }).then(() => {
			steerSettled = true;
		});

		await normalize.started.promise;
		const switched = session.switchSession(targetFile);
		await setSessionFileReached.promise;
		let ready = false;
		const waiting = session.waitForSessionTransition().then(() => {
			ready = true;
		});
		normalize.release.resolve();
		await setImmediate();
		expect(steerSettled).toBe(false);

		failSetSessionFile.resolve();
		await rollbackReached.promise;
		await setImmediate();
		// The restored generation owns the steer again while readiness still awaits reconciliation.
		expect(steerSettled).toBe(true);
		expect(session.isSessionTransitioning).toBe(true);
		expect(ready).toBe(false);

		releaseRollback.resolve();
		await expect(switched).rejects.toThrow("forced switchSession failure");
		await waiting;
		await session.waitForIdle();
		expect(session.isSessionTransitioning).toBe(false);
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).toContain("ROLLBACK_STEER");
		await queued;
		await run.catch(() => {});
	});

	/**
	 * A "SubAgent" session whose wake turn backgrounds a job gated on `gate`; the job's continuation
	 * is the model call after the wake reply.
	 */
	function createBackgroundJobSession(before: MockHandler[]) {
		const events: string[] = [];
		const wakeCalled = Promise.withResolvers<void>();
		const observerFinished = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<string>();
		const manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
		const { session, mock } = createSession({
			responses: [
				...before,
				() => {
					wakeCalled.resolve();
					return { content: ["started the rebuild"] };
				},
				() => {
					events.push("continuation-ran");
					return { content: ["rebuild finished"] };
				},
			],
			config: { agentId: "SubAgent", ownedAsyncJobManager: manager },
		});
		session.setIrcWakeTurnObserver(() => {
			events.push("observer-start");
			manager.register(
				"bash",
				"wake rebuild",
				({ signal }) => untilAborted(signal, gate.promise).then(() => "build ok"),
				{ id: "wake-job", ownerId: "SubAgent" },
			);
			return async () => {
				events.push("observer-finish");
				observerFinished.resolve();
			};
		});
		return { session, mock, events, wakeCalled, observerFinished, gate };
	}

	it("holds the wake observer across the async-result continuation so a late yield still registers (#11564)", async () => {
		const started = Promise.withResolvers<void>();
		const { session, mock, events, wakeCalled, observerFinished, gate } = createBackgroundJobSession([
			stall(started, "go turn"),
		]);
		// The agent-attributed run opens no observation; only the IRC wake turn does.
		const run = session.prompt("go", { attribution: "agent" });
		await started.promise;
		await session.sendUserMessage("WAKE_BG_STEER", { deliverAs: "steer" });
		await session.abort({ reason: "internal" });
		await session.waitForIdle();
		await run.catch(() => {});
		await wakeCalled.promise;

		gate.resolve("BUILD GREEN");
		await observerFinished.promise;
		await session.waitForIdle();

		expect(events).toEqual(["observer-start", "continuation-ran", "observer-finish"]);
		expect(mock.calls.length).toBe(3);
		expect(sent(mock, 2)).toContain("build ok");
	});

	it("a plain idle IRC wake holds its observer through a background job's continuation (#11564)", async () => {
		const { session, mock, events, wakeCalled, observerFinished, gate } = createBackgroundJobSession([]);
		await session.deliverIrcMessage(ircMessage("m1", "peer", "SubAgent", "status?"));
		await wakeCalled.promise;

		// Must wait for the continuation without deadlocking the delivery on the in-flight bracket.
		gate.resolve("BUILD GREEN");
		await observerFinished.promise;
		await session.waitForIdle();

		expect(events).toEqual(["observer-start", "continuation-ran", "observer-finish"]);
		expect(mock.calls.length).toBe(2);
		expect(sent(mock, 1)).toContain("build ok");
	});

	it("waits for a wake turn's observer to report after the session has gone idle", async () => {
		const { session } = createSession({ config: { agentId: "SubAgent" } });
		const events: string[] = [];
		const reporting = Promise.withResolvers<void>();
		const artifactWritten = Promise.withResolvers<void>();
		session.setIrcWakeTurnObserver(() => async () => {
			reporting.resolve();
			// The task executor's observer writes the turn's artifact before it settles the agent.
			await artifactWritten.promise;
			events.push("reported");
		});

		await session.deliverIrcMessage(ircMessage("m1", "peer", "SubAgent", "status?"));
		await reporting.promise;
		await session.waitForIdle();
		events.push("idle");

		// A follow-up that lost the prompt race to this wake waits here before announcing its own turn.
		const observed = session.waitForTurnObservations().then(() => events.push("observed"));
		artifactWritten.resolve();
		await observed;
		expect(events).toEqual(["idle", "reported", "observed"]);
	});

	/** A session whose first model call blocks until `release`, with `^openai/gpt-test` taggable. */
	function createMentionSession() {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const created = createSession({
			responses: [
				async () => {
					started.resolve();
					await release.promise;
					return { content: ["done"] };
				},
			],
		});
		spyOn(modelRegistry, "getAvailable").mockReturnValue([created.mock]);
		return { ...created, started, release };
	}

	/** Runs `queue` while the first turn is busy, then returns the texts of the last model call. */
	async function queueWhileBusy(queue: (session: AgentSession) => Promise<unknown>) {
		const { session, mock, started, release } = createMentionSession();
		const run = session.prompt("go");
		try {
			await started.promise;
			await queue(session);
		} finally {
			release.resolve();
		}
		await run;
		await session.waitForIdle();
		return { session, mock, texts: mock.calls.at(-1)!.context.messages.map(llmText) };
	}

	// The TUI's `->` queue shorthand while busy, messages held during compaction, RPC
	// steer/follow_up, ACP steering, and extensions' queued sendUserMessage reach the
	// session through these; a mid-stream prompt steer must match an idle prompt (#14093).
	const queueMentionVia = {
		steer: (session: AgentSession, text: string) => session.steer(text),
		followUp: (session: AgentSession, text: string) => session.followUp(text),
		joinActiveTurn: (session: AgentSession, text: string) => session.joinActiveTurn(text),
		"prompt({ streamingBehavior: 'steer' })": (session: AgentSession, text: string) =>
			session.prompt(text, { streamingBehavior: "steer" }),
		"sendUserMessage({ deliverAs: 'steer' })": (session: AgentSession, text: string) =>
			session.sendUserMessage(text, { deliverAs: "steer" }),
		"sendUserMessage({ deliverAs: 'followUp' })": (session: AgentSession, text: string) =>
			session.sendUserMessage(text, { deliverAs: "followUp" }),
	};
	it.each(Object.keys(queueMentionVia) as (keyof typeof queueMentionVia)[])(
		"a mention queued mid-run through session.%s mints its alias and rides the session-agent notice",
		async method => {
			const { mock } = await queueWhileBusy(async session => {
				await queueMentionVia[method](session, "delegate to ^openai/gpt-test");
				expect(session.getSessionAgents().map(agentDef => agentDef.name)).toContain("m1");
			});
			expectAnnouncedMention(mock.calls, "delegate to");
		},
	);

	// Plain-first separates the two into batches: the earlier batch must not announce
	// the mention still queued behind it with its own notice. Cross-queue rows deliver
	// the plain steer ahead of a mention whose notice waits in another queue.
	const mention = "delegate to ^openai/gpt-test";
	const plain = "plain other";
	it.each([
		[
			["steer", mention],
			["steer", plain],
		],
		[
			["followUp", mention],
			["followUp", plain],
		],
		[
			["steer", plain],
			["steer", mention],
		],
		[
			["followUp", plain],
			["followUp", mention],
		],
		[
			["followUp", mention],
			["steer", plain],
		],
		[
			["sendUserMessage({ deliverAs: 'steer' })", mention],
			["steer", plain],
		],
	] as const)("messages queued as %j then %j announce the mention once", async (first, second) => {
		const { texts } = await queueWhileBusy(async session => {
			for (const [method, text] of [first, second]) await queueMentionVia[method](session, text);
		});
		const notices = texts.flatMap((text, index) => (text.includes("Now available:") ? [index] : []));
		expect(notices).toEqual([texts.findIndex(text => text.startsWith('delegate to <MDL id="1" agent="m1"')) - 1]);
		expect(texts).toContain(plain);
	});

	it("a reused alias is announced on delivery when the message carrying its notice was withdrawn", async () => {
		const { texts } = await queueWhileBusy(async session => {
			await session.followUp("delegate to ^openai/gpt-test");
			// Reuses `m1`, whose notice rides on the message ahead.
			await session.followUp("again ^openai/gpt-test");
			expect(session.removeQueuedMessage("delegate to ^openai/gpt-test", "followUp")).toBe(true);
		});
		expect(texts.some(text => text.startsWith("delegate to"))).toBe(false);
		expect(texts.some(text => text.startsWith('again <MDL id="1" agent="m1"'))).toBe(true);
		const notices = texts.filter(text => text.includes("Now available:"));
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("`m1`");
	});

	it("a mention withdrawn from the queue is announced again when its alias is reused", async () => {
		const { mock } = await queueWhileBusy(async session => {
			await session.followUp("delegate to ^openai/gpt-test");
			// Alt+Up takes the message back to the editor; its notice leaves the queue with it.
			expect(session.clearQueue().followUp).toHaveLength(1);
			await session.followUp("again ^openai/gpt-test");
		});
		expectAnnouncedMention(mock.calls, "again");
	});

	it("an agent-attributed steer keeps its `^` text literal and mints no alias", async () => {
		const { session, texts } = await queueWhileBusy(session =>
			session.steer("relay ^openai/gpt-test", undefined, { attribution: "agent" }),
		);
		expect(session.getSessionAgents().map(agentDef => agentDef.name)).not.toContain("m1");
		expect(texts).toContain("relay ^openai/gpt-test");
		expect(texts.some(text => text.includes("Now available:"))).toBe(false);
	});

	it("a mention in a later item of a queued list mints its alias and rides the session-agent notice", async () => {
		const { session, mock, started, release } = createMentionSession();
		// `=>` with a numbered list on an idle session: the first item starts the turn, the rest queue as follow-ups.
		const run = session.prompt("go", { streamingBehavior: "followUp", followUps: ["delegate to ^openai/gpt-test"] });
		try {
			await started.promise;
			expect(session.getSessionAgents().map(agentDef => agentDef.name)).toContain("m1");
		} finally {
			release.resolve();
		}
		await run;
		await session.waitForIdle();
		expectAnnouncedMention(mock.calls, "delegate to");
	});
});
