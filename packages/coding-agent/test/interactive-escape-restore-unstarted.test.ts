/**
 * Double-Esc on a turn the model has not answered yet (no text, no reasoning, no tool call) withdraws
 * the turn instead of leaving an empty reply: the prompt goes back into the composer and the
 * branch no longer carries it, so resending cannot duplicate it.
 */
import { describe, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { pressKey, transcriptText } from "./helpers/mode-terminal";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeHarness } from "./helpers/tcodingagen19";

const PROMPT = "explain the build";
const HINT = "Press esc again to interrupt";

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for the escape restore");
		await Bun.sleep(5);
	}
}

describe("Esc before the model answers", () => {
	it("shows the hint before withdrawing a pending submission and returning its prompt to the editor", async () => {
		const h = await createModeHarness({ startTerminal: true });
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			h.mode.startPendingSubmission({ text: PROMPT });

			pressKey(h.mode.shell, "escape");
			expect(h.mode.composer.text()).toBe("");
			await h.term.waitFor(rows => rows.some(row => row.includes(HINT)));

			pressKey(h.mode.shell, "escape");
			expect(h.mode.composer.text()).toBe(PROMPT);
		} finally {
			await h.dispose();
		}
	});

	it("withdraws the turn and returns its prompt to the editor on the second press", async () => {
		// The first token never arrives: the request sits in the mock's delay until the abort.
		const model = createMockModel({ responses: [{ delayMs: 60_000, content: ["late"] }] });
		const h = await createModeHarness({
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
			startTerminal: true,
			terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
		});
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			h.mode.composer.setText(PROMPT);
			h.mode.composer.submit();
			await until(() => model.calls.length === 1);

			pressKey(h.mode.shell, "escape");
			expect(h.session.isStreaming).toBe(true);
			await h.term.waitFor(rows => rows.some(row => row.includes(HINT)));
			pressKey(h.mode.shell, "escape");
			await until(() => h.mode.composer.text() === PROMPT);
			await h.term.settle();

			expect(h.mode.composer.text()).toBe(PROMPT);
			const branch = h.session.sessionManager.getBranch();
			expect(branch.some(entry => entry.type === "message" && entry.message.role === "user")).toBe(false);
			expect(transcriptText(h.mode.shell)).not.toContain(PROMPT);
		} finally {
			await h.dispose();
		}
	});

	it("shows the hint on an in-flight retry and stops it on the second press", async () => {
		const model = createMockModel({
			responses: [{ throw: "503 service unavailable: overloaded_error" }, { delayMs: 60_000, content: ["late"] }],
		});
		const h = await createModeHarness({
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
			session: () => ({
				settings: Settings.isolated({
					"retry.enabled": true,
					"retry.baseDelayMs": 5,
					"retry.maxRetries": 1,
					"retry.modelFallback": false,
				}),
			}),
			startTerminal: true,
		});
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			h.mode.composer.setText(PROMPT);
			h.mode.composer.submit();
			await until(() => model.calls.length === 2 && h.session.isRetryRequestInFlight);

			pressKey(h.mode.shell, "escape");
			expect(h.session.isRetryRequestInFlight).toBe(true);
			await h.term.waitFor(rows => rows.some(row => row.includes(HINT)));

			pressKey(h.mode.shell, "escape");
			await until(() => !h.session.isStreaming);
			expect(model.calls).toHaveLength(2);
		} finally {
			await h.dispose();
		}
	});

	it("leaves a turn that already reasoned to the ordinary abort", async () => {
		const h = await createModeHarness({});
		try {
			h.session.agent.state.isStreaming = true;
			h.session.agent.state.messages.push({ role: "user", content: "keep going", timestamp: Date.now() });
			const assistant = createAssistantMessage("");
			assistant.content = [{ type: "thinking", thinking: "weighing the options" }];
			h.session.agent.state.messages.push(assistant);

			expect(h.mode.restoreUnstartedTurn()).toBe(false);
		} finally {
			await h.dispose();
		}
	});
});
