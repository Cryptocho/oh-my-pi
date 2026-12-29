import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const model = buildModel({
	id: "mock",
	name: "mock",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 2048,
});

function tool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: name }] };
		},
	};
}

async function createSession(
	tempDir: TempDir,
	settings: Settings,
	createMemoryTools: () => Promise<AgentTool[]>,
	memoryTaskDepth = 0,
) {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime(model.provider, "test-key");
	const read = tool("read");
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["initial"], tools: [read] },
		}),
		sessionManager: SessionManager.inMemory(tempDir.path()),
		settings,
		modelRegistry: new ModelRegistry(authStorage),
		memoryAgentDir: tempDir.path(),
		memoryTaskDepth,
		createMemoryTools,
		toolRegistry: new Map([[read.name, read]]),
		builtInToolNames: [read.name],
		rebuildSystemPrompt: async toolNames => ({
			systemPrompt: [`backend:${cfgMemoryBackend.get(settings)};tools:${toolNames.sort().join(",")}`],
		}),
	});
	return { session, authStorage };
}

describe("AgentSession local memory backend lifecycle", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("memory-backend-lifecycle-");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		tempDir.removeSync();
	});

	function create(createMemoryTools: () => Promise<AgentTool[]> = async () => []) {
		const settings = Settings.isolated({ "compaction.enabled": false, "memory.backend": "off" });
		return createSession(tempDir, settings, createMemoryTools).then(created => {
			session = created.session;
			authStorage = created.authStorage;
			return { ...created, settings };
		});
	}

	it("switches between local and off while refreshing the tool roster and prompt", async () => {
		const { session: current, settings } = await create(async () =>
			cfgMemoryBackend.get(settings) === "local" ? [tool("learn")] : [],
		);
		const stop = vi.spyOn(localBackend, "stop");

		cfgMemoryBackend.override(settings, "local");
		await current.applyMemoryBackend();
		expect(current.getActiveToolNames()).toEqual(["read", "learn"]);
		expect(current.systemPrompt).toEqual(["backend:local;tools:learn,read"]);

		cfgMemoryBackend.override(settings, "off");
		await current.applyMemoryBackend();
		expect(stop).toHaveBeenCalledWith(current);
		expect(current.getActiveToolNames()).toEqual(["read"]);
		expect(current.systemPrompt).toEqual(["backend:off;tools:read"]);
	});

	it("serializes concurrent backend applies", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let calls = 0;
		let running = 0;
		let maxRunning = 0;
		const { session: current, settings } = await create(async () => {
			calls++;
			maxRunning = Math.max(maxRunning, ++running);
			if (calls === 1) {
				firstStarted.resolve();
				await releaseFirst.promise;
			}
			running--;
			return [];
		});
		cfgMemoryBackend.override(settings, "local");

		const first = current.applyMemoryBackend();
		await firstStarted.promise;
		const second = current.applyMemoryBackend();
		await Promise.resolve();
		expect(calls).toBe(1);
		releaseFirst.resolve();
		await Promise.all([first, second]);
		expect({ calls, maxRunning }).toEqual({ calls: 2, maxRunning: 1 });
	});

	it("starts the backend for child sessions so a mismatched global queue can be serviced", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false, "memory.backend": "off" });
		const created = await createSession(tempDir, settings, async () => [], 1);
		session = created.session;
		authStorage = created.authStorage;
		const start = vi.spyOn(localBackend, "start").mockImplementation(() => {});
		try {
			cfgMemoryBackend.override(settings, "local");
			await created.session.applyMemoryBackend();

			expect(start).toHaveBeenCalledWith(expect.objectContaining({ session: created.session, taskDepth: 1 }));
		} finally {
			start.mockRestore();
		}
	});
});
