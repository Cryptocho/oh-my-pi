import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { type FetchImpl, streamSimple } from "@oh-my-pi/pi-ai";
import {
	createMockModel,
	type MockContent,
	type MockHandler,
	type MockModelOptions,
	type MockResponse,
} from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";

const ADVISE_CALL = {
	type: "toolCall",
	name: "advise",
	arguments: { note: "Check the null path before the retry.", severity: "concern" },
} as const;

function heldResponse(response: MockResponse) {
	const reached = Promise.withResolvers<AbortSignal | undefined>();
	const release = Promise.withResolvers<void>();
	const handler: MockHandler = async (_context, options) => {
		reached.resolve(options?.signal);
		const signal = options?.signal;
		if (signal?.aborted) return { content: [], stopReason: "aborted" };
		if (signal) {
			await Promise.race([
				release.promise,
				new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })),
			]);
		} else {
			await release.promise;
		}
		return signal?.aborted ? { content: [], stopReason: "aborted" } : response;
	};
	return { handler, reached: reached.promise, release: () => release.resolve() };
}

describe("advisor advise-only turn terminates the review", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-advisor-advise-terminal-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai", "test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	function createAdvisor(
		advisorResponses: MockResponse[],
		primaryResponses: MockModelOptions["responses"] = [
			{ content: ["primary draft"] },
			{ content: ["corrected primary complete"] },
		],
	) {
		const primaryMock = createMockModel({
			provider: "openai",
			responses: primaryResponses,
			handler: { content: ["corrected primary complete"] },
		});
		const advisorMock = createMockModel({
			provider: "openai",
			responses: advisorResponses,
			handler: { content: ["advisor quiet"] },
		});
		let readCalls = 0;
		const readTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Mock read tool",
			parameters: type({ "path?": "string" }),
			execute: async () => {
				readCalls++;
				return { content: [{ type: "text", text: "file contents" }], details: {} };
			},
		};
		const settings = Settings.isolated({
			"advisor.syncBacklog": "1",
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primaryMock, systemPrompt: [], tools: [] },
				convertToLlm,
				streamFn: primaryMock.stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorTools: fixedAdvisorTools(readTool),
			advisorStreamFn: advisorMock.stream,
		});
		settings.setModelRole("advisor", "openai/gpt-4o-mini");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to be active");
		return { session, advisor, advisorMock, primaryMock, readCalls: () => readCalls };
	}

	function advisorCards(live: AgentSession): string[] {
		const cards: string[] = [];
		for (const message of live.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== "advisor") continue;
			if (typeof message.content === "string") cards.push(message.content);
		}
		return cards;
	}

	const notes = [ADVISE_CALL.arguments.note, "The retry budget is never decremented."];
	it.each([
		["single advice", 1, false],
		["multiple notes", 2, false],
		["advice alongside investigation", 1, true],
	] as const)("finishes a review with %s", async (_name, noteCount, investigate) => {
		const content: MockContent[] = notes.slice(0, noteCount).map(note => ({
			...ADVISE_CALL,
			arguments: { ...ADVISE_CALL.arguments, note },
		}));
		if (investigate) content.push({ type: "toolCall", name: "read", arguments: { path: "src/retry.ts" } });
		const responses: MockResponse[] = [{ content }];
		if (investigate) responses.push({ content: ["Confirmed after reading."] });
		const { session: live, advisor, advisorMock, primaryMock, readCalls } = createAdvisor(responses);
		await live.prompt("review the current update");
		expect(await live.waitForAdvisorCatchup(2_000)).toBe(true);
		expect(advisorMock.calls).toHaveLength(investigate ? 3 : 2);
		expect(readCalls()).toBe(investigate ? 1 : 0);
		expect(advisor.state.error).toBeUndefined();
		const results = advisor.state.messages.filter(m => m.role === "toolResult" && m.toolName === "advise");
		expect(results).toHaveLength(noteCount);
		expect(results.every(m => m.role === "toolResult" && !m.isError)).toBe(true);
		if (!investigate) expect(results.at(-1)).toMatchObject({ role: "toolResult", toolName: "advise" });
		for (const note of notes.slice(0, noteCount)) expect(advisorCards(live).join("\n")).toContain(note);
		const published = live.agent.state.messages.findIndex(message => message.role === "assistant");
		const card = live.agent.state.messages.findIndex(
			message => message.role === "custom" && message.customType === "advisor",
		);
		expect(card).toBeGreaterThanOrEqual(0);
		expect(card).toBeLessThan(published);
		expect(primaryMock.calls).toHaveLength(2);
		for (const note of notes.slice(0, noteCount)) {
			const correctionContext = primaryMock.calls[1]?.context.messages ?? [];
			expect(JSON.stringify(correctionContext)).toContain(note);
			expect(
				correctionContext.some(
					message =>
						message.role === "user" &&
						message.attribution === "agent" &&
						JSON.stringify(message.content).includes(note),
				),
			).toBe(true);
		}
	});

	it("bounds consecutive Advisor-only final corrections at three and preserves later advice", async () => {
		const correctionNotes = ["first terminal correction", "second terminal correction", "third terminal correction"];
		const primaryResponses = correctionNotes.map((_, index) => ({
			content: [`primary candidate ${index + 1}`],
		}));
		const advisorResponses = [
			...correctionNotes.map(note => ({
				content: [{ ...ADVISE_CALL, arguments: { note, severity: "nit" } }],
			})),
			{ content: [{ ...ADVISE_CALL, arguments: { note: "fourth terminal correction", severity: "nit" } }] },
		];
		const { session: live, primaryMock, advisorMock } = createAdvisor(advisorResponses, primaryResponses);

		await live.prompt("finish the bounded correction task");
		expect(await live.waitForAdvisorCatchup(2_000)).toBe(true);
		await live.waitForIdle();

		expect(primaryMock.calls).toHaveLength(4);
		expect(advisorMock.calls).toHaveLength(4);
		for (const note of correctionNotes) {
			expect(JSON.stringify(primaryMock.calls[3]?.context.messages)).toContain(note);
		}
		expect(JSON.stringify(live.agent.state.messages)).toContain("fourth terminal correction");
		expect(live.agent.state.messages.filter(message => message.role === "assistant")).toHaveLength(1);
	});

	it("interrupts an in-flight correction request with a blocker after a final-nit steer", async () => {
		const correctionRequest = heldResponse({ content: ["stale correction candidate"] });
		const {
			session: live,
			primaryMock,
			advisorMock,
		} = createAdvisor(
			[
				{
					content: [{ ...ADVISE_CALL, arguments: { note: "first final nit", severity: "nit" } }],
				},
			],
			[{ content: ["first final candidate"] }, correctionRequest.handler, { content: ["corrected after blocker"] }],
		);
		const run = live.prompt("review the correction").catch(() => {});
		const activeSignal = await correctionRequest.reached;
		expect(primaryMock.calls).toHaveLength(2);

		advisorMock.push({
			content: [{ ...ADVISE_CALL, arguments: { note: "blocker after final steer", severity: "blocker" } }],
		});
		await live.getAdvisorAgent()!.prompt("review the active correction request");
		expect(activeSignal?.aborted).toBe(true);
		await run;
		await live.waitForIdle();

		expect(primaryMock.calls).toHaveLength(3);
		const correctionContext = JSON.stringify(primaryMock.calls[2]?.context.messages);
		expect(correctionContext).toContain("first final nit");
		expect(correctionContext).toContain("blocker after final steer");
	});
});

describe("advisor silent review on Gemini", () => {
	it("keeps Gemini 3.6 advisor context and accepts a silent review", async () => {
		const temp = TempDir.createSync("pi-advisor-gemini-silent-review-");
		const auth = await AuthStorage.create(path.join(temp.path(), "auth.db"));
		auth.keys.setRuntime("google", "test-key");
		const registry = new ModelRegistry(auth);
		const model = getBundledModel("google", "gemini-3.6-flash");
		if (!model) throw new Error("missing bundled model");
		const bodies: unknown[] = [];
		const fetchMock: FetchImpl = async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body)));
			const chunk = {
				candidates: [
					{
						content: { role: "model", parts: [{ thought: true, text: "Analyzing only" }] },
						finishReason: "STOP",
					},
				],
				usageMetadata: {
					promptTokenCount: 10,
					candidatesTokenCount: 5,
					thoughtsTokenCount: 5,
					totalTokenCount: 15,
				},
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		const advisorStreamFn: StreamFn = (requestModel, context, options) =>
			streamSimple(requestModel, context, { ...options, fetch: fetchMock });
		const agent = new Agent({ initialState: { model, systemPrompt: ["Primary"], tools: [] } });
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.create(temp.path(), temp.path()),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: registry,
			advisorStreamFn,
		});
		try {
			session.settings.setModelRole("advisor", "google/gemini-3.6-flash");
			expect(session.setAdvisorEnabled(true)).toBe(true);
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("advisor did not start");
			await advisor.prompt("### Session update [in progress — more steps follow]\nImplement an order book.");
			expect(advisor.state.error).toBeUndefined();
			expect(bodies).toHaveLength(1);
			expect(bodies[0]).toMatchObject({
				systemInstruction: {
					parts: [{ text: expect.any(String) }],
				},
				tools: [
					{
						functionDeclarations: [{ name: "advise" }, { name: "advisor_working_note" }],
					},
				],
			});
		} finally {
			await session.dispose();
			auth.close();
			await temp.remove();
		}
	});
});
