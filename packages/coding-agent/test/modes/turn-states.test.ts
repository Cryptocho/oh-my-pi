import { describe, expect, it, vi } from "bun:test";
import { type AssistantMessage, Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { TranscriptEvent } from "../../src/extensibility/extensions";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import {
	cfgCompactionIdleEnabled,
	cfgCompactionIdleMethodOrder,
	cfgCompactionIdleThresholdTokens,
	cfgCompactionSpotlightTargetTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgHideThinkingBlock } from "@oh-my-pi/pi-coding-agent/session/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { withTimeout } from "@oh-my-pi/pi-utils";

import { appendTrimmableTurn, sonnet, stubTool, toolCallResponse } from "../helpers/agent-session-8";
import { renderTranscript } from "../helpers/interactive-mode-context";
import { createModeHarness, useModeHarness } from "../helpers/tcodingagen19";
import { createModeTerminal } from "../helpers/mode-terminal";

const USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const message: AssistantMessage = {
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "Considering the request carefully." },
		{ type: "text", text: "Answer after thinking." },
	],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	stopReason: "stop",
	usage: USAGE,
	timestamp: 10,
};

const reminder: TranscriptEvent = {
	type: "todo_reminder",
	todos: [{ content: "Add tests", status: "in_progress" }],
	attempt: 1,
	maxAttempts: 3,
};

it("defers cold-resume preview updates until an active run settles", async () => {
	const mock = createMockModel({
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		responses: [
			toolCallResponse("pause", {}, "pause-1"),
			toolCallResponse("pause", {}, "pause-2"),
			{ content: ["done"] },
		],
	});
	const live = await createModeHarness({
		model: sonnet(),
		agent: { streamFn: mock.stream },
		startTerminal: true,
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
	});
	try {
		const { mode, session } = live;
		const preview = {
			method: "shake" as const,
			methods: ["shake" as const],
			reason: "idle-timeout" as const,
			targetTokens: 1_000,
			contextTokens: 12_000,
			thresholdTokens: 8_000,
		};
		const pending = vi.spyOn(session, "getPendingColdCompaction").mockReturnValue(preview);

		const steps = Array.from({ length: 2 }, () => ({
			started: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		}));
		let next = 0;
		session.agent.setTools([
			stubTool("pause", async () => {
				const step = steps[next++]!;
				step.started.resolve();
				await step.release.promise;
				return { content: [{ type: "text", text: "released" }], details: {} };
			}),
		]);
		mode.eventController.subscribeToAgent();
		mode.syncComposerState();
		const pendingPreview = { method: "shake", reason: "idle-timeout", targetTokens: 1_000 } as const;
		expect(mode.composer.pendingCompaction()).toEqual(pendingPreview);
		pending.mockClear();

		const run = session.prompt("continue the old task");
		try {
			for (const step of steps) {
				await withTimeout(step.started.promise, 2_000, "tool did not start");
				mode.syncComposerState();
				expect(pending).not.toHaveBeenCalled();
				expect(mode.composer.pendingCompaction()).toBeUndefined();
				step.release.resolve();
			}
		} finally {
			for (const step of steps) step.release.resolve();
			await run;
		}
		await session.waitForIdle();
		mode.syncComposerState();
		expect(pending).toHaveBeenCalled();
		expect(mode.composer.pendingCompaction()).toEqual(pendingPreview);
	} finally {
		await live.dispose();
	}
});

describe("turn states", () => {
	const harness = useModeHarness({
		eventBus: true,
		setToolUIContext: () => {},
		terminal: { columns: 120, rows: 32 },
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
	});

	it("hides and shows a finished reply’s thinking when thinking visibility changes", async () => {
		const { mode } = harness;
		await mode.init({ suppressWelcomeIntro: true });
		mode.noteDisplayableThinkingContent(message);
		mode.presentAssistant(message);
		const transcript = () => renderTranscript(mode).join("\n");
		expect(transcript()).toContain("Considering the request carefully.");
		expect(transcript()).toContain("Answer after thinking.");
		mode.hideThinkingBlock = true;
		expect(transcript()).not.toContain("Considering the request carefully.");
		expect(transcript()).toContain("Answer after thinking.");
		mode.hideThinkingBlock = false;
		expect(transcript()).toContain("Considering the request carefully.");
	});

	it("hides thinking from the first reply when the setting is on at startup", async () => {
		const { session, mode: original } = harness;
		original.stop();
		await original.shell.stop();
		harness.term.dispose();
		session.setThinkingLevel(Effort.High);
		cfgHideThinkingBlock.set(settings, true);
		const term = createModeTerminal({ columns: 120, rows: 32 });
		const mode = new InteractiveMode(session, "test", () => {}, undefined, new EventBus(), term.frame);
		try {
			await mode.init({ suppressWelcomeIntro: true });
			mode.presentAssistant(message);
			const transcript = renderTranscript(mode).join("\n");
			expect(transcript).not.toContain("Considering the request carefully.");
			expect(transcript).toContain("Answer after thinking.");
		} finally {
			mode.stop();
			await mode.shell.stop();
			term.dispose();
		}
	});

	it("keeps filling a returned background card with its job’s frames", async () => {
		const { mode } = harness;
		const card = mode.presentToolCall({
			name: "bash",
			args: { command: "sleep 30" },
			tool: undefined,
			id: "job1",
			cwd: "/tmp",
		});
		card.setArgsComplete("job1");
		card.setExecutionStarted("job1");
		card.updateResult({ content: [{ type: "text", text: "started" }] }, true, "job1");
		card.parkAsBackground();
		mode.shell.transcript.settle(card.block);
		expect(card.call?.status()).toBe("running");
		card.updateResult({ content: [{ type: "text", text: "late output" }] }, false, "job1");
		expect(card.call?.status()).toBe("done");
	});

	it("sends the todo reminder as a checklist of its own in main, hidden with tool activity", async () => {
		const { mode } = harness;
		mode.presentEvent(() => reminder);
		const transcript = () => renderTranscript(mode).join("\n");
		expect(transcript()).toContain("Add tests");
		mode.toolActivity = "hidden";
		expect(transcript()).not.toContain("Add tests");
	});

	it("keeps the todo reminder box’s filled padding rows in terminal rows", () => {
		const { mode } = harness;
		const block = mode.presentEvent(() => reminder);
		const rows = paintNode(staticEnvironment(loadThemeSync("dark"), { now: 0 }), block.node, 60).rows;
		// A filled row above the header and one below the list; the blank row above the box is the separator's.
		expect(rows.map(row => stripEscapes(row).trim())).toEqual([
			"",
			expect.stringContaining("1 incomplete todo - reminder 1/3"),
			"",
			expect.stringContaining("Add tests"),
			"",
		]);
		expect(rows.every(row => row.includes("\x1b[7m"))).toBe(true);
	});

	it("clears pending turn state once a stopped submission has returned", async () => {
		const { mode } = harness;
		const input = mode.startPendingSubmission({ text: "stop me" });
		expect(mode.working).toBe("turn");
		// The session returned without running the turn (Esc during setup): no `agent_end` follows.
		mode.finishPendingSubmission(input);
		expect(mode.working).toBeUndefined();
	});

	it("clears the optimistic loading animation when prompt returns without a model turn", async () => {
		const { mode, session } = harness;
		vi.spyOn(session, "prompt").mockResolvedValue(true);
		vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
		const input = mode.startPendingSubmission({ text: "/extension-no-turn" });
		expect(mode.working).toBe("turn");
		expect(mode.optimisticUserMessageSignature).toBe("/extension-no-turn\u00000");

		await submitInteractiveInput(mode, session, input);

		expect(mode.working).toBeUndefined();
		expect(mode.optimisticUserMessageSignature).toBeUndefined();
		expect(mode.locallySubmittedUserSignatures.has("/extension-no-turn\u00000")).toBe(false);
		expect(mode.hud.status.row()).toBeUndefined();
	});

	it("keeps a `?` draft as plain composer text", () => {
		const { mode } = harness;
		mode.composer.setText("? what is this");
		expect(mode.composer.text()).toBe("? what is this");
	});

	it("reports manual snapcompaction once, in the token divider", async () => {
		const { mode, session } = harness;
		const manager = session.sessionManager;
		manager.appendMessage({ role: "user", content: "Earlier work", timestamp: 1 });
		manager.appendMessage(message);
		const firstKeptEntryId = manager.appendMessage({ role: "user", content: "Continue", timestamp: 11 });
		vi.spyOn(session, "compact").mockImplementation(async () => {
			const summary = "Earlier work summarized";
			const tokensBefore = 692_000;
			manager.appendCompaction(summary, undefined, firstKeptEntryId, tokensBefore, {
				method: "snapcompact",
				tokensAfter: 98_000,
			});
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			return { summary, firstKeptEntryId, tokensBefore, details: { method: "snapcompact" } };
		});
		expect(await mode.handleCompactCommand()).toBe("ok");
		const transcript = renderTranscript(mode).join("\n");
		expect(transcript.match(/Snapcompacted[^\n]*692[^\n]*98/g)).toHaveLength(1);
	});

	it("marks a cancellable compaction in the composer state on cold resume and model switch, cancelled by Backspace at offset 0", async () => {
		const { mode, session } = harness;
		appendTrimmableTurn(session.sessionManager, 1);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		cfgCompactionIdleEnabled.set(session.settings, true);
		cfgCompactionIdleMethodOrder.set(session.settings, ["shake"]);
		cfgCompactionIdleThresholdTokens.set(session.settings, 1);
		cfgCompactionSpotlightTargetTokens.set(session.settings, 1_000);
		session.modelRegistry.authStorage.keys.setRuntime("openai", "test-key");
		mode.eventController.subscribeToAgent();
		new InputController(mode).setupKeyHandlers();
		mode.syncComposerState();

		// Old resumed session (timestamp: 10) is already marked before any model switch.
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "shake",
			reason: "idle-timeout",
			targetTokens: 1_000,
		});
		expect(mode.composer.pendingCompaction()).toEqual({
			method: "shake",
			reason: "idle-timeout",
			targetTokens: 1_000,
		});

		// Pressing Backspace at offset 0 cancels the pending cold-resume compaction.
		mode.composer.field.handlers.onKey?.({ id: "backspace", kind: "press", raw: "\x7f" });
		expect(session.getPendingColdCompaction()).toBeUndefined();
		expect(mode.composer.pendingCompaction()).toBeUndefined();

		// Switching models afterwards re-arms it as a model-switch compaction.
		const other = createMockModel({ provider: "openai", id: "gpt-test" }).model;
		await session.setModel(other);
		await Promise.resolve();
		mode.syncComposerState();
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "shake",
			reason: "model-switch",
			targetTokens: 1_000,
		});
		expect(mode.composer.pendingCompaction()).toEqual({
			method: "shake",
			reason: "model-switch",
			targetTokens: 1_000,
		});
	});
});
