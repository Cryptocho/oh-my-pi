/**
 * Contract: after a deliberate user interrupt the advisor must not auto-resume
 * the run, but its concerns must survive as visible, persisted transcript cards
 * so they re-enter context when the user resumes. Internal (non-user) aborts keep
 * the prior behavior — advisor advice stays in the auto-continue path.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { RestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";

const ADVISOR_TYPE = "advisor";
const BACKGROUND_TYPE = "test-background";
const MODEL = getBundledModel("openai", "gpt-4o-mini")!;
const SILENT: MockResponse = { content: [], stopReason: "stop" };

type Severity = "nit" | "concern" | "blocker";

interface SessionOptions {
	mock?: MockModelOptions;
	advisor?: MockModelOptions;
	tools?: AgentTool[];
	advisorTools?: AgentTool[];
	/** Hands the advisor's tools their loop call context. */
	advisorToolContext?: boolean;
	settings?: Record<string, unknown>;
	advisorContextFiles?: ReadonlyArray<{ path: string; content: string }>;
}

const yieldParameters = type({ data: "unknown" });
const yieldTool: AgentTool<typeof yieldParameters> = {
	name: "yield",
	label: "Yield",
	description: "Mock yield tool",
	parameters: yieldParameters,
	execute: async (_toolCallId, params) => ({
		content: [{ type: "text", text: "Result submitted." }],
		details: { status: "success", data: params.data },
	}),
};

function yieldResponse(data: unknown): MockResponse {
	return {
		content: [{ type: "toolCall", id: `call_yield_${Snowflake.next()}`, name: "yield", arguments: { data } }],
		stopReason: "toolUse",
	};
}

function adviseCall(note: string, severity: Severity) {
	return { type: "toolCall" as const, name: "advise", arguments: { note, severity } };
}

function advisorCard(content: string) {
	return {
		customType: ADVISOR_TYPE,
		content,
		display: true,
		attribution: "agent" as const,
		details: { notes: [{ note: content, severity: "concern" as const }] },
	};
}

function isAdvisorCard(message: AgentMessage): message is AgentMessage & { role: "custom"; content: string } {
	return message.role === "custom" && "customType" in message && message.customType === ADVISOR_TYPE;
}

function customMessages(session: AgentSession, customType: string): AgentMessage[] {
	return session.agent.state.messages.filter(
		m => m.role === "custom" && "customType" in m && m.customType === customType,
	);
}

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return message.content.flatMap(part => (part.type === "text" ? [part.text] : []));
	});
}

function ircPing(session: AgentSession, id: string, body = "ping") {
	return session.deliverIrcMessage({ id, from: "peer", to: "me", body, ts: Date.now() });
}

async function deliverBackground(session: AgentSession, text: string): Promise<void> {
	await session.yieldQueue.enqueueWithReceipt(BACKGROUND_TYPE, text);
	await session.waitForIdle();
}

describe("AgentSession advisor auto-resume suppression", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	const authStorages: AuthStorage[] = [];

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-advisor-suppress-");
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			for (const authStorage of authStorages.splice(0)) authStorage.close();
		}
	});

	afterAll(async () => {
		await tempDir?.remove();
	});

	async function createSession(opts: SessionOptions = {}) {
		const mock = createMockModel(opts.mock);
		const advisorMock = opts.advisor ? createMockModel(opts.advisor) : undefined;
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, ...opts.settings });
		if (advisorMock) settings.setModelRole("advisor", "openai/gpt-4o-mini");
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("openai", "test-key");
		const sessionManager = SessionManager.inMemory();
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: MODEL, systemPrompt: ["Test"], tools: opts.tools ?? [] },
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorStreamFn: advisorMock?.stream,
			advisorContextFiles: opts.advisorContextFiles,
			advisorTools: opts.advisorTools ? fixedAdvisorTools(...opts.advisorTools) : undefined,
			advisorGetToolContext: opts.advisorToolContext ? toolCall => ({ toolCall }) as AgentToolContext : undefined,
		});
		// Stands in for a background job result delivered by the yield queue's idle flush.
		session.yieldQueue.register<string>(BACKGROUND_TYPE, {
			build: entries => ({
				role: "custom",
				customType: BACKGROUND_TYPE,
				content: entries.join("\n"),
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		const persisted = () =>
			sessionManager
				.getEntries()
				.flatMap(entry =>
					entry.type === "custom_message" && entry.customType === ADVISOR_TYPE
						? [typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content)]
						: [],
				);
		return { session, sessionManager, mock, advisorMock, persisted };
	}

	/** First turn parks open (a 60s delay abort cancels); resolves once it is genuinely streaming. */
	async function startParked(...tail: MockResponse[]) {
		const started = Promise.withResolvers<void>();
		const harness = await createSession({
			mock: {
				responses: [
					() => {
						started.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
					...tail,
				],
			},
		});
		const running = harness.session.prompt("do the thing").catch(() => {});
		await started.promise;
		return { ...harness, running };
	}

	async function userInterrupt({ session, running }: { session: AgentSession; running: Promise<unknown> }) {
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();
		await running;
	}

	/** Completed one-answer session whose advisor raises one `severity` note. */
	function completedAdvisorSession(severity: Severity = "nit", settings: Record<string, unknown> = {}) {
		return createSession({
			mock: {
				responses: [
					{ content: ["EXACT VERDICT"], stopReason: "stop" },
					{ content: ["CHANGED VERDICT"], stopReason: "stop" },
				],
			},
			advisor: {
				responses: [{ content: [adviseCall("Fixture verdict confirmed", severity)] }],
				handler: () => SILENT,
			},
			settings,
		});
	}

	it("lazily renders isolated advisor context snapshots and refreshes them across toggles", async () => {
		const initialContext = [{ path: "/repo/AGENTS.md", content: "Initial project context." }];
		const { session } = await createSession({
			advisor: { responses: [SILENT] },
			advisorContextFiles: initialContext,
		});
		initialContext[0]!.content = "Mutated caller context.";
		expect(session.getAdvisorAgent()).toBeUndefined();
		expect(session.setAdvisorEnabled(true)).toBe(true);
		let promptText = session.getAdvisorAgent()?.state.systemPrompt.join("\n") ?? "";
		expect(promptText).toContain("Initial project context.");
		expect(promptText).not.toContain("Mutated caller context.");

		const refreshedContext = [{ path: "/repo/AGENTS.md", content: "Refreshed project context." }];
		session.setAdvisorContextFiles(refreshedContext);
		refreshedContext[0]!.content = "Mutated refreshed context.";
		promptText = session.getAdvisorAgent()?.state.systemPrompt.join("\n") ?? "";
		expect(promptText).toContain("Refreshed project context.");
		expect(promptText).not.toContain("Initial project context.");
		expect(promptText).not.toContain("Mutated refreshed context.");

		session.setAdvisorEnabled(false);
		const latestContext = [{ path: "/repo/AGENTS.md", content: "Latest project context." }];
		session.setAdvisorContextFiles(latestContext);
		latestContext[0]!.content = "Mutated latest context.";
		expect(session.setAdvisorEnabled(true)).toBe(true);
		promptText = session.getAdvisorAgent()?.state.systemPrompt.join("\n") ?? "";
		expect(promptText).toContain("Latest project context.");
		expect(promptText).not.toContain("Mutated latest context.");
		expect(promptText).not.toContain("Refreshed project context.");
	});

	it("steers a final-yield blocker through the real next request", async () => {
		const { session, mock, advisorMock } = await createSession({
			mock: { responses: [yieldResponse("FINAL RESULT"), { content: ["must not run"], stopReason: "stop" }] },
			advisor: {
				responses: [{ content: [adviseCall("Final yield needs correction", "blocker")] }],
				handler: () => SILENT,
			},
			tools: [yieldTool],
			settings: { "advisor.syncBacklog": "1" },
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		await session.prompt("yield the final result");
		expect(await session.waitForAdvisorCatchup(1000)).toBe(true);
		await session.waitForIdle();

		expect(advisorMock?.calls).toHaveLength(2);
		expect(mock.calls).toHaveLength(2);
		const cards = session.agent.state.messages.filter(isAdvisorCard);
		expect(cards).toHaveLength(1);
		expect(cards[0].content).toContain("Final yield needs correction");
		const correctionContext = mock.calls[1]?.context.messages ?? [];
		expect(JSON.stringify(correctionContext)).toContain("Final yield needs correction");
		expect(
			correctionContext.some(
				message =>
					message.role === "user" &&
					message.attribution === "agent" &&
					JSON.stringify(message.content).includes("Final yield needs correction"),
			),
		).toBe(true);
	});

	const lateAdviceCases: Array<{
		name: string;
		severity?: Severity;
		prepare?: (session: AgentSession) => void;
		calls: number;
		cards: number;
	}> = [
		{ name: "steers a nit after a terminal answer", severity: "nit", calls: 2, cards: 1 },
		{ name: "steers a concern after a terminal answer", severity: "concern", calls: 2, cards: 1 },
		{ name: "interrupts a blocker after a terminal answer", severity: "blocker", calls: 2, cards: 1 },
		{
			name: "steers another note when an advisor card is already present",
			prepare: session => {
				session.agent.state.messages.push({
					role: "custom",
					...advisorCard("first late concern"),
					timestamp: Date.now(),
				});
			},
			calls: 2,
			cards: 2,
		},
		{
			name: "steers after terminal text with provider metadata blocks",
			prepare: session => {
				const answer = session.agent.state.messages.at(-1);
				if (answer?.role !== "assistant") throw new Error("Expected terminal assistant answer");
				answer.content.push(
					{ type: "redactedThinking", data: "opaque provider reasoning" },
					{ type: "fallback", from: { model: "first" }, to: { model: "second" } },
				);
			},
			calls: 2,
			cards: 1,
		},
	];

	it.each(lateAdviceCases)("advice after a terminal answer: $name", async ({ severity, prepare, calls, cards }) => {
		const { session, mock, persisted } = await completedAdvisorSession(severity);
		await session.prompt("answer with exactly one line");
		await session.waitForIdle();
		prepare?.(session);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		await session.getAdvisorAgent()!.prompt("inspect the completed turn");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(calls);
		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(cards);
		expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("Fixture verdict confirmed");
		expect(persisted().at(-1)).toContain("Fixture verdict confirmed");
	});

	it("preserves an advisor concern steered before the user interrupt, without auto-resuming", async () => {
		const parked = await startParked();
		const { session, mock, persisted } = parked;
		await session.sendCustomMessage(advisorCard("breaks the build"), { deliverAs: "steer", triggerTurn: true });
		expect(session.agent.peekSteeringQueue().some(isAdvisorCard)).toBe(true);

		await userInterrupt(parked);

		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted()).toEqual(["breaks the build"]);
		expect(mock.calls).toHaveLength(1);
	});

	it("reclaims an advisor concern parked hidden during abort cleanup so it is not lost", async () => {
		const parked = await startParked();
		const { session, mock, persisted } = parked;
		await session.sendCustomMessage(advisorCard("parked mid-abort"), { deliverAs: "nextTurn", triggerTurn: false });
		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(0);
		expect(persisted()).toEqual([]);

		await userInterrupt(parked);

		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted()).toEqual(["parked mid-abort"]);
		expect(mock.calls).toHaveLength(1);
	});

	it("keeps advisor auto-resume for a non-user (internal) abort", async () => {
		const { session, mock, running } = await startParked({ content: ["resumed after advice"] });
		await session.sendCustomMessage(advisorCard("keep going"), { deliverAs: "steer", triggerTurn: true });

		await session.abort();
		await session.waitForIdle();
		await running;

		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(mock.calls).toHaveLength(2);
	});

	it("preserves real late Advisor advice after a user stop without starting another primary request", async () => {
		const started = Promise.withResolvers<void>();
		const { session, mock, persisted } = await createSession({
			mock: {
				responses: [
					() => {
						started.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
					{ content: ["must not auto-resume"] },
				],
			},
			advisor: {
				responses: [{ content: [adviseCall("late advice after stop", "nit")] }],
				handler: SILENT,
			},
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const running = session.prompt("do the thing").catch(() => {});
		await started.promise;
		await userInterrupt({ session, running });

		await session.getAdvisorAgent()!.prompt("review after the user stopped");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted().join("\n")).toContain("late advice after stop");
	});

	it("reclaims a stranded advisor steer on settle while suppressed, instead of auto-resuming the stopped run", async () => {
		// A concern can land in the steer queue past the loop's final boundary poll; the
		// steer queue bypasses the suppression latch, so the settle drain must reclaim it.
		// (A non-user abort is just a deterministic settle trigger: it does not clear the latch.)
		const parked = await startParked({ content: ["must not auto-resume"] });
		const { session, mock, persisted } = parked;
		await userInterrupt(parked);

		session.agent.steer({ role: "custom", ...advisorCard("stranded tail concern"), timestamp: Date.now() });
		await session.abort();
		await session.waitForIdle();

		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted()).toEqual(["stranded tail concern"]);
		expect(mock.calls).toHaveLength(1);
	});

	it("resumes a queued user steer stranded behind a preserved advisor card", async () => {
		const parked = await startParked({ content: ["resumed on the steer"] });
		const { session, mock, persisted } = parked;
		await session.sendCustomMessage(advisorCard("breaks the build"), { deliverAs: "steer", triggerTurn: true });
		await session.prompt("also rename the helper", { streamingBehavior: "steer" });

		await userInterrupt(parked);

		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted()).toEqual(["breaks the build"]);
		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(mock.calls).toHaveLength(2);
		expect(userTexts(session.agent.state.messages)).toContain("also rename the helper");
	});

	it("keeps a queued user follow-up on hold after a deliberate user interrupt", async () => {
		// Continuing from the preserved card (which converts to `developer`) would send an invalid tail.
		const parked = await startParked({ content: ["must not run"] });
		const { session, mock, persisted } = parked;
		await session.sendCustomMessage(advisorCard("missing a guard"), { deliverAs: "steer", triggerTurn: true });
		await session.prompt("then add the test", { streamingBehavior: "followUp" });

		await userInterrupt(parked);

		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted()).toEqual(["missing a guard"]);
		expect(userTexts(session.agent.peekFollowUpQueue())).toContain("then add the test");
		expect(userTexts(session.agent.state.messages)).not.toContain("then add the test");
		expect(mock.calls).toHaveLength(1);
	});

	it("discards an unpublished answer and buffered advice on user stop without restarting the run", async () => {
		const reviewParked = Promise.withResolvers<void>();
		const releaseReview = Promise.withResolvers<void>();
		// The advise-only turn would end the review, so a sibling tool that waits for the advise
		// call holds it open after the blocker is already buffered at the open boundary.
		const parkTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Parks until released",
			parameters: type({ "path?": "string" }),
			execute: async (_id, _params, _signal, _onUpdate, context) => {
				await context!.toolCall!.earlierSettled!(() => true);
				reviewParked.resolve();
				await releaseReview.promise;
				return { content: [{ type: "text" as const, text: "audit.sql" }] };
			},
		};
		const { session, mock } = await createSession({
			mock: {
				responses: [
					{ content: ["FINAL ANSWER"], stopReason: "stop" },
					{ content: ["must not run"], stopReason: "stop" },
				],
			},
			advisor: {
				responses: [
					{
						content: [
							adviseCall("shipped code deletes the audit table", "blocker"),
							{ type: "toolCall", name: "read", arguments: { path: "audit.sql" } },
						],
					},
					SILENT,
				],
			},
			advisorTools: [parkTool],
			advisorToolContext: true,
			settings: { "advisor.syncBacklog": "strict" },
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const running = session.prompt("finish the task").catch(() => {});
		await reviewParked.promise;

		await userInterrupt({ session, running });

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain("FINAL ANSWER");
		expect(JSON.stringify(session.agent.state.messages)).not.toContain("deletes the audit table");
		releaseReview.resolve();
		expect(await session.waitForAdvisorCatchup(1000)).toBe(true);
		expect(mock.calls).toHaveLength(1);
	});

	/** A final answer whose advisor review parks on a tool until `release`; records the run's event order. */
	async function finalAnswerWithParkedReview(syncBacklog: string) {
		const reviewParked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const parkTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Parks until released",
			parameters: type({ "path?": "string" }),
			execute: async () => {
				reviewParked.resolve();
				await release.promise;
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		};
		const harness = await createSession({
			mock: { responses: [{ content: ["FINAL ANSWER"], stopReason: "stop" }] },
			advisor: {
				responses: [{ content: [{ type: "toolCall", name: "read", arguments: { path: "a.ts" } }] }],
				handler: () => SILENT,
			},
			advisorTools: [parkTool],
			settings: { "advisor.syncBacklog": syncBacklog },
		});
		const events: string[] = [];
		const catchupStarted = Promise.withResolvers<void>();
		harness.session.subscribe(event => {
			if (event.type === "advisor_catchup_start") catchupStarted.resolve();
			if (
				event.type === "advisor_catchup_start" ||
				event.type === "advisor_catchup_end" ||
				event.type === "agent_end" ||
				(event.type === "message_end" && event.message.role === "assistant")
			)
				events.push(event.type);
		});
		expect(harness.session.setAdvisorEnabled(true)).toBe(true);
		const running = harness.session.prompt("finish the task").catch(() => {});
		await reviewParked.promise;
		return { ...harness, running, release, events, catchupStarted: catchupStarted.promise };
	}

	it.each(["strict", "off"])("withholds the final answer until the review ends with syncBacklog=%s", async policy => {
		const { session, running, release, events, catchupStarted } = await finalAnswerWithParkedReview(policy);
		await catchupStarted;
		expect(events).toEqual(["advisor_catchup_start"]);
		// A view returning mid-wait reads the parked wait from here; the default advisor has no name.
		expect(session.advisorCatchup).toEqual([]);

		release.resolve();
		await session.waitForIdle();
		await running;
		expect(events).toEqual(["advisor_catchup_start", "advisor_catchup_end", "message_end", "agent_end"]);
		expect(session.advisorCatchup).toBeUndefined();
	});

	it("ends the announced review wait when the user stops the run", async () => {
		const harness = await finalAnswerWithParkedReview("strict");
		await harness.catchupStarted;

		await userInterrupt(harness);
		harness.release.resolve();
		expect(harness.events.slice(0, 2)).toEqual(["advisor_catchup_start", "advisor_catchup_end"]);
		expect(harness.events.at(-1)).toBe("agent_end");
		expect(JSON.stringify(harness.session.agent.state.messages)).not.toContain("FINAL ANSWER");
	});

	it("wakes a turn for an IRC message stranded across a user interrupt", async () => {
		const parked = await startParked({ content: ["replying to peer"] });
		await ircPing(parked.session, "m1");

		await userInterrupt(parked);

		expect(customMessages(parked.session, "irc:incoming")).not.toHaveLength(0);
		expect(parked.mock.calls).toHaveLength(2);
	});

	it("stops an idle IRC wake after a terminal yield", async () => {
		let providerCalls = 0;
		const { session } = await createSession({
			mock: {
				handler: () => {
					if (++providerCalls > 1) throw new Error("terminal yield must not start a second provider call");
					return yieldResponse({ ok: true });
				},
			},
			tools: [yieldTool],
		});

		expect(await ircPing(session, "m-yield", "status?")).toBe("woken");
		await session.waitForIdle();
		expect(providerCalls).toBe(1);
	});

	it("flushes an accepted IRC message on dispose instead of dropping it", async () => {
		const { session } = await startParked();
		await ircPing(session, "m1");
		session.beginDispose();
		expect(customMessages(session, "irc:incoming")).not.toHaveLength(0);
	});

	it("responds to a stranded IRC message while keeping a blocked follow-up queued", async () => {
		const parked = await startParked({ content: ["replying to peer"] });
		const { session, mock } = parked;
		await session.prompt("then add the test", { streamingBehavior: "followUp" });
		await ircPing(session, "m2");

		await userInterrupt(parked);

		expect(customMessages(session, "irc:incoming")).not.toHaveLength(0);
		expect(userTexts(session.agent.peekFollowUpQueue())).toContain("then add the test");
		expect(userTexts(session.agent.state.messages)).not.toContain("then add the test");
		expect(mock.calls).toHaveLength(2);
	});

	it("keeps a follow-up the editor took back while parked behind an IRC wake turn out of the queue", async () => {
		const parked = await startParked({ content: ["replying to peer"] });
		const { session } = parked;
		await session.prompt("then add the test", { streamingBehavior: "followUp" });
		const followUp = session.agent.peekFollowUpQueue().at(-1);
		if (!followUp) throw new Error("follow-up not queued");
		await ircPing(session, "m3");
		// The wake turn starts with the blocked follow-up held out of delivery; the editor takes it back then.
		const withdrawn: boolean[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "agent_start" && withdrawn.length === 0 && session.agent.peekFollowUpQueue().length === 0) {
				withdrawn.push(session.withdrawQueuedMessage(followUp));
			}
		});
		await userInterrupt(parked);
		unsubscribe();

		expect(withdrawn).toEqual([true]);
		expect(session.agent.peekFollowUpQueue()).not.toContain(followUp);
		expect(userTexts(session.agent.state.messages)).not.toContain("then add the test");
		expect(session.withdrawQueuedMessage(followUp)).toBe(false);
	});

	it("withdraws user follow-ups held behind an IRC wake when Stop drains queued input", async () => {
		const parked = await startParked({ content: ["replying to peer"] });
		const { session } = parked;
		await session.prompt("first follow-up", { streamingBehavior: "followUp" });
		await session.prompt("second follow-up", { streamingBehavior: "followUp" });
		await ircPing(session, "m4");
		let withdrawal: Promise<RestoredQueuedMessage[]> | undefined;
		const unsubscribe = session.subscribe(event => {
			if (event.type === "agent_start" && !withdrawal && session.agent.peekFollowUpQueue().length === 0) {
				withdrawal = session.withdrawQueuedInput();
			}
		});
		await userInterrupt(parked);
		unsubscribe();

		if (!withdrawal) throw new Error("IRC wake did not start with its follow-ups held out of delivery");
		expect((await withdrawal).map(message => message.text)).toEqual(["first follow-up", "second follow-up"]);
		expect(userTexts(session.agent.peekFollowUpQueue())).not.toContain("first follow-up");
		expect(userTexts(session.agent.peekFollowUpQueue())).not.toContain("second follow-up");
		expect(userTexts(session.agent.state.messages)).not.toContain("first follow-up");
		expect(userTexts(session.agent.state.messages)).not.toContain("second follow-up");
	});

	it("folds a background completion into context after a user interrupt instead of restarting the run", async () => {
		const parked = await startParked({ content: ["must not auto-resume"] });
		const { session, sessionManager, mock } = parked;
		await userInterrupt(parked);

		await deliverBackground(session, "subagent finished");

		expect(mock.calls).toHaveLength(1);
		expect(customMessages(session, BACKGROUND_TYPE)).toHaveLength(1);
		expect(
			sessionManager
				.getEntries()
				.filter(entry => entry.type === "custom_message" && entry.customType === BACKGROUND_TYPE),
		).toHaveLength(1);
	});

	it("wakes on a background completion when the user interrupt stopped nothing", async () => {
		const { session, mock } = await createSession({
			mock: { responses: [{ content: ["reading the background result"] }] },
		});
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();

		await deliverBackground(session, "hourly job finished");

		expect(mock.calls).toHaveLength(1);
		expect(session.agent.state.messages.map(m => ("customType" in m ? m.customType : m.role))).toEqual([
			BACKGROUND_TYPE,
			"assistant",
		]);
	});

	it("resumes background wakes once a turn has run and ended since the user interrupt", async () => {
		const parked = await startParked(
			{ content: ["replying to peer"] },
			{ content: ["reading the background result"] },
		);
		const { session, mock } = parked;
		await userInterrupt(parked);

		await deliverBackground(session, "first job finished");
		expect(mock.calls).toHaveLength(1);
		await ircPing(session, "m1");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		await deliverBackground(session, "second job finished");
		expect(mock.calls).toHaveLength(3);
		expect(session.agent.state.messages.at(-1)?.role).toBe("assistant");
		expect(customMessages(session, BACKGROUND_TYPE)).toHaveLength(2);
	});
});
