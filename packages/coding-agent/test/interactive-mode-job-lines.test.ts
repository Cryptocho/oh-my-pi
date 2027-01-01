import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { asyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/async-job-views";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { sonnet } from "./helpers/agent-session-8";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

describe("InteractiveMode background job lines", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let manager: AsyncJobManager;
	let term: ModeTerminal;
	const held: Array<() => void> = [];

	beforeAll(() => initTheme());

	beforeEach(async () => {
		resetSettingsForTest();

		tempDir = TempDir.createSync("pi-job-lines-");
		await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides: { "startup.quiet": true } });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		manager = new AsyncJobManager({});
		const models = new ModelRegistry(authStorage);
		const model = sonnet();
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({ "startup.quiet": true }),
			modelRegistry: models,
		});
		Object.defineProperty(session, "asyncJobManager", { get: () => manager, configurable: true });
		spyOn(session, "getAsyncJobSnapshot").mockImplementation(options =>
			asyncJobSnapshot(manager, undefined, options),
		);
		term = createModeTerminal({ columns: 120, rows: 40 });
		await term.start();
		mode = new InteractiveMode(session, "test", undefined, undefined, new EventBus(), term.frame);
		await mode.init({ suppressWelcomeIntro: true });
	});

	afterEach(async () => {
		for (const release of held.splice(0)) release();
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await manager.dispose();
		await session.dispose();
		authStorage.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	it("shows main-session background jobs, not agent jobs, until they settle", async () => {
		const background = Promise.withResolvers<string>();
		manager.register("bash", "loadtest", () => background.promise, { id: "bg_1" });
		manager.register(
			"task",
			"review",
			() => {
				const job = Promise.withResolvers<string>();
				held.push(() => job.resolve("done"));
				return job.promise;
			},
			{ id: "agent_job", agentId: "review" },
		);
		await term.waitFor(() => mode.hud.jobs.lines().some(line => line.id === "bg_1"));
		expect(mode.hud.jobs.lines().map(line => [line.id, line.name])).toEqual([["bg_1", "loadtest"]]);

		background.resolve("done");
		await manager.getJob("bg_1")?.promise;
		await term.waitFor(() => mode.hud.jobs.lines().length === 0);
		expect(mode.hud.jobs.lines()).toEqual([]);
	});
});
