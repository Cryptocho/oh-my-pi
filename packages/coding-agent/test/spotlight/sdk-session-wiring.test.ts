import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "../helpers/agent-session-8";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { SHAPE_PROBE } from "../../src/spotlight/shape/shape";

const MAIN_MODEL = buildModel({
	id: "claude-sonnet-4-6",
	name: "Test Session Model",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	api: "anthropic-messages",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
} as ModelSpec<"anthropic-messages">) as Model;
const JUDGE_MODEL = {
	id: "gpt-6-luna-decisions",
	requestModelId: "gpt-6-luna",
	name: "Test Decisions Judge",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	api: "openai-decisions",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
} as Model<Api>;

const LOG = Array.from({ length: 400 }, (_, index) =>
	index === 200
		? "ERROR: reconnect token rejected at worker.ts:42"
		: `worker ${index}: synced ${index * 13} records from shard ${index % 6}`,
).join("\n");
const INTENT = "Keep the reconnect failure and its surrounding context";

interface DecisionsRequest {
	input: string;
	questions: Array<{ name: string; instructions: string }>;
}

describe("SDK Spotlight judge session wiring", () => {
	afterEach(() => vi.restoreAllMocks());

	it("uses tool intent when shaping main and nested sessions and writes stats-readable usage", async () => {
		const tempDir = TempDir.createSync("spotlight-sdk-session-");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai", "fake-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([JUDGE_MODEL]);
		const requests: DecisionsRequest[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (url, init) => {
				if (String(url) !== "https://api.openai.com/v1/decisions") {
					throw new Error(`Unexpected fake-endpoint URL: ${String(url)}`);
				}
				const request = JSON.parse(String(init?.body)) as DecisionsRequest;
				requests.push(request);
				const state = JSON.parse(request.input) as { items?: Record<string, string> };
				return Response.json({
					model: "gpt-6-luna",
					answers: request.questions.map(({ name }) => ({
						name,
						type: "score",
						score: state.items?.[name]?.includes("ERROR") ? 4 : 0,
						confidence: 1,
						probabilities: [{ value: state.items?.[name]?.includes("ERROR") ? "4" : "0", probability: 1 }],
					})),
					usage: { input_tokens: 30, output_tokens: 4 },
				});
			}),
		);

		const sessions: AgentSession[] = [];
		try {
			await Bun.write(tempDir.join("notes.log"), LOG);
			for (const taskDepth of [0, 1, 2]) {
				const manager = SessionManager.create(tempDir.path(), tempDir.join(`depth-${taskDepth}`));
				const { session } = await createAgentSession({
					cwd: tempDir.path(),
					agentDir: tempDir.path(),
					sessionManager: manager,
					authStorage,
					modelRegistry,
					settings: Settings.isolated({
						"compaction.enabled": false,
						modelRoles: { judge: "openai/gpt-6-luna-decisions" },
					}),
					model: MAIN_MODEL,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					taskDepth,
					parentTaskPrefix: taskDepth ? `test-subagent-${taskDepth}` : undefined,
					enableMCP: false,
					skipPythonPreflight: true,
				});
				sessions.push(session);
				expect(session.agent.intentTracing).toBe(true);

				const callId = `read-${taskDepth}`;
				const intent = `${INTENT} (depth ${taskDepth})`;
				const assistant = assistantMessage([
					{ type: "toolCall", id: callId, name: "read", arguments: { path: "notes.log" }, intent },
				]);
				manager.appendMessage(assistant);
				session.agent.replaceMessages([assistant]);
				const before = requests.length;
				const result = await session.getToolByName("read")!.execute(callId, { path: "notes.log" });
				const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
				expect(text).toContain("ERROR: reconnect token rejected at worker.ts:42");
				expect(text.length).toBeLessThan(LOG.length);
				const scored = requests.slice(before);
				expect(scored.map(request => JSON.parse(request.input).intent)).toContain(intent);

				manager.appendMessage({
					role: "toolResult",
					toolCallId: callId,
					toolName: "read",
					content: result.content,
					details: result.details,
					isError: false,
					timestamp: Date.now(),
				});
				await manager.flush();
				const { spotlight, stats } = await parseSessionFile(manager.getSessionFile()!);
				expect(spotlight.shapes).toContainEqual(
					expect.objectContaining({
						toolCallId: callId,
						hasDetails: true,
						spotlight: expect.objectContaining({ tokens: 30 * scored.length, failures: 0 }),
					}),
				);
				expect(
					stats.filter(row => row.purpose === "spotlight").map(row => [row.usage.input, row.usage.output]),
				).toEqual(scored.map(() => [30, 4]));
			}
		} finally {
			await Promise.all(sessions.map(session => session.dispose()));
			authStorage.close();
			tempDir.removeSync();
		}
	});

	it("preserves explicit no-intent settings and uses the generic judge probe without intent", async () => {
		const tempDir = TempDir.createSync("spotlight-sdk-no-intent-");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai", "fake-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([JUDGE_MODEL]);
		const requests: DecisionsRequest[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (url, init) => {
				if (String(url) !== "https://api.openai.com/v1/decisions") {
					throw new Error(`Unexpected fake-endpoint URL: ${String(url)}`);
				}
				const request = JSON.parse(String(init?.body)) as DecisionsRequest;
				requests.push(request);
				return Response.json({
					model: "gpt-6-luna",
					answers: request.questions.map(({ name }) => ({
						name,
						type: "score",
						score: 2,
						confidence: 1,
						probabilities: [{ value: "2", probability: 1 }],
					})),
					usage: { input_tokens: 10, output_tokens: 2 },
				});
			}),
		);
		let session: AgentSession | undefined;
		try {
			await Bun.write(tempDir.join("notes.log"), LOG);
			({ session } = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				authStorage,
				modelRegistry,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"tools.intentTracing": false,
					modelRoles: { judge: "openai/gpt-6-luna-decisions" },
				}),
				model: MAIN_MODEL,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				skipPythonPreflight: true,
			}));
			expect(session.agent.intentTracing).toBe(false);
			session.agent.replaceMessages([
				assistantMessage([{ type: "toolCall", id: "plain-read", name: "read", arguments: { path: "notes.log" } }]),
			]);
			await session.getToolByName("read")!.execute("plain-read", { path: "notes.log" });

			expect(requests.length).toBeGreaterThan(0);
			expect(JSON.parse(requests[0]!.input)).toMatchObject({ intent: "" });
			expect(requests[0]!.questions.some(question => question.instructions.includes(SHAPE_PROBE))).toBe(true);
		} finally {
			await session?.dispose();
			authStorage.close();
			tempDir.removeSync();
		}
	});
});
