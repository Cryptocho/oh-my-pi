import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("AgentSession advisor effort (#4579)", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let primaryModel: Model;
	let devinModel: Model;
	let tempDir: TempDir | undefined;

	beforeAll(async () => {
		authStorage = createInMemoryAuthStorage();

		// A stable primary model with a medium effort default, independent of the catalog.
		tempDir = TempDir.createSync("advisor-devin-thinking-");
		const modelsPath = tempDir.join("models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"advisor-primary": {
						api: "openai-completions",
						apiKey: "test-key",
						baseUrl: "https://primary.example.com",
						models: [
							{
								id: "medium-default",
								name: "Primary Medium Default",
								reasoning: true,
								thinking: { mode: "effort", efforts: ["low", "medium", "high"], defaultLevel: "medium" },
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 200_000,
								maxTokens: 64_000,
							},
						],
					},
					"devin-advisor-test": {
						api: "devin-agent",
						apiKey: "test-key",
						baseUrl: "https://test.example.com",
						models: [
							{
								id: "no-thinking",
								name: "Test No-Thinking",
								api: "devin-agent",
								reasoning: true,
								input: ["text"],
								supportsTools: true,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 200_000,
								maxTokens: 64_000,
							},
						],
					},
				},
			}),
		);
		modelRegistry = new ModelRegistry(authStorage, modelsPath);
		const primary = modelRegistry.find("advisor-primary", "medium-default");
		if (!primary) throw new Error("Expected configured advisor-primary/medium-default");
		primaryModel = primary;
		const devin = modelRegistry.find("devin-advisor-test", "no-thinking");
		if (!devin) throw new Error("Expected configured devin-advisor-test/no-thinking");
		devinModel = devin;
	});

	afterAll(() => {
		authStorage.close();
		tempDir?.removeSync();
	});

	let session: AgentSession;
	let sessionManager: SessionManager;

	beforeEach(() => {
		sessionManager = SessionManager.inMemory("/tmp/advisor-devin-thinking");
		const agent = new Agent({
			initialState: {
				model: primaryModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false });
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});
	});

	afterEach(async () => {
		await session.dispose();
	});

	it.each([
		["Devin without a controllable effort", false, "", undefined, false],
		["configured primary with a medium default", true, "", Effort.Medium, false],
		["Devin with reasoning explicitly off", false, ":off", undefined, true],
	] as const)("starts the advisor with %s", (_name, primary, suffix, thinkingLevel, disableReasoning) => {
		const { provider, id } = primary ? primaryModel : devinModel;
		session.settings.setModelRole("advisor", `${provider}/${id}${suffix}`);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(session.isAdvisorActive()).toBe(true);
		expect(session.getAdvisorAgent()?.state).toMatchObject({
			model: { provider, id },
			thinkingLevel,
			disableReasoning,
		});
	});
});
