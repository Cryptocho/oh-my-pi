import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	PRINT_MODE_ADVISOR_DRAIN_TIMEOUT_MS,
	PRINT_MODE_ERROR_ADVISOR_DRAIN_TIMEOUT_MS,
	type PrintModeOptions,
	runPrintMode,
} from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { TextOutputSink } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { CREDENTIAL_DISABLED_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/session/credential-disabled-notice";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { assistantText, type CapturedStdio, captureStdio, fakePrintSession } from "./helpers/ucodingagen17";

/** A session whose prompt blocks until `resolvePrompt`, then replies with `finalText`. */
function createDelayedSession(finalText: string) {
	const promptStarted = Promise.withResolvers<void>();
	const promptReleased = Promise.withResolvers<void>();
	let advisorDrainPrepared = false;
	let enabledToolNames = ["read"];
	let imagineModeEnabled = false;
	const promptCalls: Array<{ text: string; options: unknown }> = [];
	let subscriber: ((event: AgentSessionEvent) => void) | undefined;
	let textOutput: TextOutputSink = "committed";
	const session = fakePrintSession({
		sessionManager: {
			getCwd: () => "/tmp/project",
			getHeader: () => undefined,
			buildSessionContext: () => ({ messages: [] }),
			getEntries: () => [],
			onPersistenceError: () => () => {},
			onPersistenceNotice: () => () => {},
		},
		settings: Settings.isolated(),
		model: undefined,
		get imagineModeEnabled() {
			return imagineModeEnabled;
		},
		setImagineMode: async (enabled: boolean) => {
			imagineModeEnabled = enabled;
		},
		getEnabledToolNames: () => enabledToolNames,
		hasBuiltInTool: (name: string) => name === "write",
		setActiveToolsByName: async (names: string[]) => {
			enabledToolNames = names;
		},
		resolveRoleModelWithThinking: () => ({
			model: undefined,
			thinkingLevel: undefined,
			explicitThinkingLevel: false,
		}),
		abort: async () => {},
		setTextOutput: (sink: TextOutputSink) => {
			textOutput = sink;
		},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			subscriber = listener;
			return () => {};
		},
		prompt: async (text: string, options: unknown) => {
			promptCalls.push({ text, options });
			if (advisorDrainPrepared) throw new Error("headless advisor delivery armed before prompt completion");
			promptStarted.resolve();
			await promptReleased.promise;
			session.state.messages.push(assistantText(finalText));
			return true;
		},
		prepareForHeadlessAdvisorDrain: () => {
			advisorDrainPrepared = true;
		},
		waitForAdvisorCatchup: async () => {
			if (!advisorDrainPrepared) throw new Error("advisor catch-up started before headless delivery was armed");
		},
	});
	return {
		session,
		imagineModeEnabled: () => imagineModeEnabled,
		promptCalls: () => promptCalls,
		promptStarted: promptStarted.promise,
		resolvePrompt: () => promptReleased.resolve(),
		textOutput: () => textOutput,
		emit: (event: AgentSessionEvent) => subscriber?.(event),
	};
}

/** A session whose advisor catch-up blocks until `release`, recording its timeout. */
function createCatchupSession(reply: AgentMessage, onCatchup?: () => void) {
	const catchup = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const state = { disposed: false, timeoutMs: undefined as number | undefined };
	const session = fakePrintSession(
		{
			waitForAdvisorCatchup: async (timeoutMs: number) => {
				state.timeoutMs = timeoutMs;
				started.resolve();
				await catchup.promise;
				onCatchup?.();
			},
			dispose: async () => {
				state.disposed = true;
			},
		},
		reply,
	);
	return { session, state, started: started.promise, release: () => catchup.resolve() };
}

const failure = () => assistantText("", { stopReason: "error", errorMessage: "primary request failed" });

describe("print mode working indicator", () => {
	let stdio: CapturedStdio;
	beforeEach(() => {
		stdio = captureStdio();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Runs print mode, calling `whilePending` once the prompt has started and before it resolves. */
	async function runDelayed(
		delayed: { session: AgentSession; promptStarted: Promise<void>; resolvePrompt(): void },
		options: Omit<PrintModeOptions, "initialMessage">,
		whilePending: () => void = () => {},
	) {
		const run = runPrintMode(delayed.session, { initialMessage: "hello", ...options });
		await delayed.promptStarted;
		try {
			whilePending();
		} finally {
			delayed.resolvePrompt();
			await run;
		}
	}

	it("dispatches a positional -p Imagine command as a mode switch plus one idea prompt", async () => {
		const delayed = createDelayedSession("final answer");
		const idea = "让这个工作流更有惊喜";
		const run = runPrintMode(delayed.session, { mode: "text", messages: [`/imagine ${idea}`] });
		await delayed.promptStarted;
		try {
			expect(delayed.imagineModeEnabled()).toBe(true);
			expect(delayed.promptCalls().map(call => call.text)).toEqual([idea]);
		} finally {
			delayed.resolvePrompt();
			await run;
		}
	});

	it("dispatches a standalone positional Imagine command and forwards its idea with attachments", async () => {
		const delayed = createDelayedSession("final answer");
		const idea = "设计一个能离线运行的温暖记账体验";
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const run = runPrintMode(delayed.session, {
			mode: "text",
			initialMessage: `/imagine ${idea}`,
			initialCommandStart: 0,
			initialImages: [image],
		});
		await delayed.promptStarted;
		try {
			expect(delayed.imagineModeEnabled()).toBe(true);
			expect(delayed.promptCalls()).toHaveLength(1);
			expect(delayed.promptCalls()[0]?.text).toBe(idea);
			expect(delayed.promptCalls()[0]?.options).toMatchObject({ images: [image] });
		} finally {
			delayed.resolvePrompt();
			await run;
		}
	});

	it("keeps a piped slash payload as ordinary prompt text", async () => {
		const delayed = createDelayedSession("final answer");
		const piped = "/imagine off";
		const run = runPrintMode(delayed.session, {
			mode: "text",
			initialMessage: piped,
			initialCommandStart: piped.length,
		});
		await delayed.promptStarted;
		try {
			expect(delayed.imagineModeEnabled()).toBe(false);
			expect(delayed.promptCalls()[0]?.text).toBe(piped);
		} finally {
			delayed.resolvePrompt();
			await run;
		}
	});

	it("writes the text-mode working indicator once, before the prompt resolves, then prints the final answer", async () => {
		const delayed = createDelayedSession("final answer");
		await runDelayed(delayed, { mode: "text", messages: ["follow-up"] }, () => {
			expect(stdio.err()).toBe("Working...\n");
			expect(stdio.out()).toBe("");
			expect(delayed.textOutput()).toBe("buffered");
		});
		expect(stdio.err()).toBe("Working...\n");
		expect(stdio.out()).toContain("final answer\n");
		expect(delayed.textOutput()).toBe("committed");
	});

	it("does not write the working indicator in JSON mode", async () => {
		const delayed = createDelayedSession("json answer");
		await runDelayed(delayed, { mode: "json" }, () => {
			expect(stdio.err()).toBe("");
			expect(delayed.textOutput()).toBe("discardable");
		});
	});

	it("writes an automatic sign-out notice to stderr in text mode and no other notice", async () => {
		const delayed = createDelayedSession("final answer");
		const signedOut = "A Test account was signed out automatically. Run /login to sign in again.";
		await runDelayed(delayed, { mode: "text" }, () => {
			delayed.emit({ type: "notice", level: "warning", message: "Advisor lagging", source: "advisor" });
			delayed.emit({
				type: "notice",
				level: "warning",
				message: signedOut,
				source: CREDENTIAL_DISABLED_NOTICE_SOURCE,
			});
		});
		expect(stdio.err()).toBe(`Working...\nWarning: ${signedOut}\n`);
		expect(stdio.out()).toBe("final answer\n");
	});

	it("flushes late JSON advisor events after catch-up before disposing", async () => {
		let subscriber: ((event: AgentSessionEvent) => void) | undefined;
		const fixture = createCatchupSession(assistantText("advisor-aware answer"), () =>
			subscriber?.({
				type: "message_end",
				message: {
					role: "custom",
					customType: "advisor",
					content: "late advisor review",
					display: true,
					attribution: "agent",
					timestamp: Date.now(),
				},
			}),
		);
		Object.assign(fixture.session, {
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				subscriber = listener;
				return () => {};
			},
		});

		const run = runPrintMode(fixture.session, { mode: "json", initialMessage: "hello" });
		await fixture.started;
		expect(fixture.state.disposed).toBe(false);
		fixture.release();
		await run;

		expect(fixture.state).toEqual({ disposed: true, timeoutMs: PRINT_MODE_ADVISOR_DRAIN_TIMEOUT_MS });
		expect(stdio.out()).toContain("late advisor review");
		expect(stdio.stdoutEvents.at(-1)).toBe("flush");
	});

	it("waits for the shorter advisor catch-up before returning a terminal failure", async () => {
		const fixture = createCatchupSession(failure());
		const run = runPrintMode(fixture.session, { mode: "text", initialMessage: "hello" });
		await fixture.started;
		expect(fixture.state.disposed).toBe(false);
		fixture.release();

		expect(await run).toBe(1);
		expect(fixture.state).toEqual({ disposed: true, timeoutMs: PRINT_MODE_ERROR_ADVISOR_DRAIN_TIMEOUT_MS });
		expect(stdio.err()).toContain("primary request failed");
	});

	it("returns exit code 1 for a terminal failure in JSON mode without writing to stderr (#11498)", async () => {
		let disposed = false;
		const session = fakePrintSession(
			{
				dispose: async () => {
					disposed = true;
				},
			},
			failure(),
		);
		expect(await runPrintMode(session, { mode: "json", initialMessage: "hello" })).toBe(1);
		expect(disposed).toBe(true);
		expect(stdio.err()).toBe("");
	});
});
