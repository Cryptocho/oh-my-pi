import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { signal } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { cfgTuiMouse } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

describe("inline click-to-focus geometry", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let eventBus: EventBus;
	/** Whether the shell renders natively (Tern took the screen). */
	const native = signal(false);
	let modelRegistry: ModelRegistry;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-click-focus-e2e-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("openai", "gpt-5.5");
		if (!model) throw new Error("Expected gpt-5.5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		term = createModeTerminal({ columns: 120, rows: 32 });
		eventBus = new EventBus();
		native.set(false);
		mode = new InteractiveMode(session, "test", () => {}, undefined, eventBus, term.frame);
		vi.spyOn(mode.shell, "native").mockImplementation(() => native());
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	/** A live `task` card whose one running agent is `id`; resolves once its row is on screen. */
	async function showLiveTask(id: string): Promise<void> {
		// The built-in `task` card (the fixture session registers no tools).
		vi.spyOn(session, "hasBuiltInTool").mockImplementation(name => name === "task");
		const card = mode.presentToolCall({ name: "task", args: {}, tool: undefined, id: "task-1", cwd: tempDir.path() });
		const progress: AgentProgress = {
			index: 0,
			id,
			agent: "task",
			agentSource: "bundled",
			status: "running",
			task: "do clickable work",
			recentTools: [],
			recentOutput: [],
			toolCount: 1,
			requests: 1,
			tokens: 0,
			cost: 0,
			durationMs: 0,
		};
		card.updateResult(
			{
				content: [{ type: "text", text: "Running 1 agent..." }],
				details: { projectAgentsDir: null, results: [], totalDurationMs: 1, progress: [progress] },
			},
			true,
			"task-1",
		);
		await term.waitFor(() => term.screen().some(row => row.includes(id)));
	}

	it("focuses the agent whose live task row is clicked in the transcript", async () => {
		cfgTuiMouse.set(mode.settings, true);
		await start();
		const focus = vi.spyOn(mode, "focusAgentSession").mockResolvedValue();
		await showLiveTask("ClickWorker");

		const row = screenRow("ClickWorker");
		term.mouse({ x: 5, y: row });
		await term.waitFor(() => focus.mock.calls.length > 0);
		expect(focus.mock.calls).toEqual([["ClickWorker"]]);

		// The status line names no agent.
		focus.mockClear();
		term.mouse({ x: 5, y: term.screen().length - 1 });
		await term.settle();
		expect(focus).not.toHaveBeenCalled();
	});

	it("bands the hovered live task row and clears it off-target", async () => {
		cfgTuiMouse.set(mode.settings, true);
		await start();
		await showLiveTask("HoverWorker");
		const workerRow = () => screenRow("HoverWorker");
		const workerBg = (): string => {
			const row = workerRow();
			return JSON.stringify(Array.from({ length: 20 }, (_, x) => term.engine.cell(x, row)?.bg));
		};
		const before = workerBg();

		term.mouse({ x: 5, y: workerRow(), button: "none", action: "move" });
		await term.waitFor(() => workerBg() !== before);

		// Moving onto the status line restores the row's colors.
		term.mouse({ x: 5, y: term.screen().length - 1, button: "none", action: "move" });
		await term.waitFor(() => workerBg() === before);

		// Turning mouse capture off mid-hover drops the band; back on, motion bands the row again.
		term.mouse({ x: 5, y: workerRow(), button: "none", action: "move" });
		await term.waitFor(() => workerBg() !== before);
		cfgTuiMouse.set(mode.settings, false);
		await term.waitFor(() => workerBg() === before);
		cfgTuiMouse.set(mode.settings, true);
		await term.settle();
		term.mouse({ x: 5, y: workerRow(), button: "none", action: "move" });
		await term.waitFor(() => workerBg() !== before);
	});

	it("expands and collapses the pinned jump list through SGR clicks", async () => {
		cfgTuiMouse.set(mode.settings, true);
		await start();

		for (let index = 0; index < 5; index++) {
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: `ToggleAgent${index}`,
				index,
				agent: "task",
				agentSource: "bundled",
				description: `toggle job ${index}`,
				status: "started",
				parentToolCallId: "tool-call",
				detached: true,
			});
		}
		// Collapsed by default: three rows plus the expander.
		await term.waitFor(() => term.screen().some(row => row.includes("more — expand")));
		expect(term.screen().some(row => row.includes("ToggleAgent3"))).toBe(false);

		// Clicking the expander paints the slotted window with a collapse row.
		clickLabel("more — expand", 4);
		await term.waitFor(() => term.screen().some(row => row.includes("show less")));
		expect(term.screen().some(row => row.includes("ToggleAgent4"))).toBe(true);
		// Clicking it again collapses back to a few rows.
		clickLabel("show less", 4);
		await term.waitFor(() => term.screen().some(row => row.includes("more — expand")));
		expect(term.screen().some(row => row.includes("ToggleAgent3"))).toBe(false);
	});

	async function start() {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
	}

	const screenRow = (label: string) => term.screen().findIndex(row => row.includes(label));
	function clickLabel(label: string, column?: number) {
		const row = screenRow(label);
		const x = column ?? term.screen()[row].indexOf(label) + 1;
		term.feed(`\x1b[<0;${x + 1};${row + 1}M`);
	}
});
