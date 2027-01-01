import { afterEach, beforeAll, describe, expect, it, type Mock, vi } from "bun:test";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BTW_INJECT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { BtwController } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { cfgBtwInject } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { BTW_INJECT_LABEL, BTW_INJECTED_LABEL } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/btw-inject";
import { BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { renderBtwSteerPrompt } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Shell, type TranscriptBlock } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { replaceTabs } from "@oh-my-pi/pi-coding-agent/utils/text-width";
import { isUiNode, jsx, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { KITTY_PLACEHOLDER } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "@oh-my-pi/pi-coding-agent/ui/styles/messages/index";
import { KITTY } from "../../ui/transcript/figures/harness";
import { btwShellMembers, historySheet, inlineText } from "../../helpers/btw-ui";
import { assistantMessage } from "../../helpers/tcodingagen17";

interface TurnArgs {
	promptText: string;
	promptImages?: ImageContent[];
	onTextDelta?: (delta: string) => void;
	signal?: AbortSignal;
}
interface TurnResult {
	replyText: string;
	assistantMessage: AssistantMessage;
	messages: Message[];
}
type Turn = Mock<(args: TurnArgs) => Promise<TurnResult>>;
type Session = InteractiveModeContext["session"];
type Ctx = InteractiveModeContext & {
	setTestLeafId(nextLeafId: string | null): void;
	setTestSessionId(nextSessionId: string): void;
	setShowImages(visible: boolean): void;
};

const reply = (text: string): TurnResult => {
	const message = assistantMessage(text);
	return { replyText: text, assistantMessage: message, messages: [message] };
};
const answering = (text = "Answer"): Turn => vi.fn(async () => reply(text));
const hanging = (): Turn => vi.fn(() => Promise.withResolvers<TurnResult>().promise);
const failing = (): Turn =>
	vi.fn(async () => {
		throw new Error("boom");
	});
/** A turn held open until the test resolves `pending`. */
function held() {
	const pending = Promise.withResolvers<TurnResult>();
	return { pending, turn: vi.fn((_args: TurnArgs) => pending.promise) as Turn };
}

function fakeSession(runEphemeralTurn: Turn, extra: object = {}): Session {
	return Object.assign(
		{
			model: { provider: "anthropic", id: "claude-sonnet-4-5" },
			isStreaming: false,
			messages: [],
			runEphemeralTurn,
			/** A `btw → main` message reaches the same `prompt` mock, its type in the options. */
			promptCustomMessage(
				this: { prompt?: (text: unknown, options?: object) => Promise<boolean>; isStreaming?: boolean },
				message: { customType: string; content: unknown; display: boolean },
				options?: { onPromptQueued?: (queued: readonly object[]) => void; onPromptAdmitted?: () => void },
			) {
				// As the session does: while main runs, the message object lands on its queue right before admission.
				const streaming = this.isStreaming === true;
				const onPromptAdmitted = () => {
					if (streaming) options?.onPromptQueued?.([message]);
					options?.onPromptAdmitted?.();
				};
				return (
					this.prompt?.(message.content, {
						...options,
						onPromptAdmitted,
						customType: message.customType,
						display: message.display,
					}) ?? Promise.resolve(true)
				);
			},
		},
		extra,
	) as unknown as Session;
}

/** A focused subagent's session; subagents adopt the parent's artifacts directory. */
function focusedSession(turn: Turn, artifacts?: string): Session {
	return fakeSession(turn, {
		sessionManager: {
			getLeafId: () => "worker-leaf",
			getSessionId: () => "worker-session",
			getArtifactsDir: () => artifacts,
			ensureOnDisk: async () => {},
		},
	});
}

const focus = (ctx: InteractiveModeContext, session: Session) =>
	Object.assign(ctx, { focusedAgentId: "Worker" as string | undefined, viewSession: session });

function makeCtx(session: Session, settings: Readonly<Record<string, unknown>> = {}): Ctx {
	let leafId: string | null = "leaf-1";
	let sessionId = "session-1";
	const showImages = signal(settings["terminal.showImages"] !== false);
	return {
		...btwShellMembers(new Shell()),
		keybindings: KeybindingsManager.inMemory(),
		session,
		settings: Settings.isolated(settings),
		get assistantImagesVisible() {
			return showImages();
		},
		setShowImages: showImages.set,
		sessionManager: {
			getLeafId: () => leafId,
			getSessionId: () => sessionId,
			getArtifactsDir: () => undefined,
			ensureOnDisk: async () => {},
		},
		showStatus: vi.fn(),
		showError: vi.fn(),
		handleBtwBranch: vi.fn(async () => {}),
		handleImagePaste: vi.fn(async () => false),
		handleImagePathPaste: vi.fn(async () => {}),
		// Speech-to-text off: the space bar types.
		dictationSpaceHold: () => ({ enabled: () => false, onStart: () => {}, onEnd: () => {} }),
		setTestLeafId(next: string | null) {
			leafId = next;
		},
		setTestSessionId(next: string) {
			sessionId = next;
		},
	} as unknown as Ctx;
}

async function drain(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

interface AskOptions {
	turn?: Turn;
	session?: Session;
	settings?: Record<string, unknown>;
	question?: string;
	images?: ImageContent[];
	title?: string;
}

/** Asks one side question on a fresh controller and lets its answer settle. */
async function ask(options: AskOptions = {}) {
	const turn = options.turn ?? answering();
	const session = options.session ?? fakeSession(turn);
	const ctx = makeCtx(session, options.settings);
	const controller = track(new BtwController(ctx));
	await controller.start(options.question ?? "Question?", options.images, options.title);
	await drain();
	return { ctx, controller, turn, session };
}

/** Runs `body` with a disk-backed session manager in a temp directory, cleaned up afterwards. */
async function withManager(body: (manager: SessionManager) => Promise<void>): Promise<void> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-btw-"));
	const manager = SessionManager.create(directory, directory);
	try {
		await body(manager);
	} finally {
		await manager.flush();
		await fs.rm(directory, { recursive: true, force: true });
	}
}

const screenshot: ImageContent = { type: "image", data: "c2NyZWVuc2hvdA==", mimeType: "image/png" };
const picture: ImageContent = {
	...screenshot,
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
};
const imageQuestion = 'Explain <IMG id="1" size="1x1" path="/private/paste.png"/> please';

/** Controllers a test created; each is disposed after it. */
const controllers: BtwController[] = [];
function track(controller: BtwController): BtwController {
	controllers.push(controller);
	return controller;
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const controller of controllers.splice(0)) await controller.dispose();
});

describe("BtwController", () => {
	it("opens history without a model request, returning focus to whichever prompt holds it when it closes", async () => {
		const turn = answering();
		const ctx = makeCtx(fakeSession(turn));
		const mountAsk = (): UiNode => {
			ctx.shell.dock.slot("ask").set(() => jsx("col", { role: "omp.overlay.approval" }));
			return ctx.shell.dock.slot("ask").view() as UiNode;
		};
		const controller = track(new BtwController(ctx));

		// A prompt that held the keys before the sheet opened gets them back.
		const before = mountAsk();
		ctx.shell.focus(before);
		await controller.start("   ");
		expect(turn).not.toHaveBeenCalled();
		expect(controller.hasActiveRequest()).toBe(true);
		const first = historySheet(ctx.shell);
		expect(ctx.shell.focused()).toBe(first.overlay);
		first.press("escape");
		expect(first.closed).toBe(true);
		expect(controller.hasActiveRequest()).toBe(false);
		expect(ctx.shell.focused()).toBe(before);

		// A prompt that asks for the keys while the full-screen sheet hides it waits for the sheet
		// to close, then keeps them (#21573: keys went to the hidden prompt, stranding the sheet).
		await controller.start("");
		const second = historySheet(ctx.shell);
		const during = mountAsk();
		ctx.shell.focus(during);
		expect(ctx.shell.focused()).toBe(second.overlay);
		second.press("escape");
		expect(second.closed).toBe(true);
		expect(ctx.shell.focused()).toBe(during);
	});

	it("refuses a second question without cancelling a running request viewed in history", async () => {
		const { pending, turn } = held();
		const { controller } = await ask({ turn, question: "First?" });
		await controller.start("");
		await controller.start("Second?");

		expect(turn).toHaveBeenCalledTimes(1);
		expect(turn.mock.calls[0]?.[0].signal?.aborted).toBe(false);
		pending.resolve(reply("first"));
		await drain();
		await controller.start("Third?");
		expect(turn).toHaveBeenCalledTimes(2);
	});

	it("cancels a running answer on Escape and closes its retained panel on the next Escape", async () => {
		const { pending, turn } = held();
		const { ctx, controller } = await ask({ turn });
		const slot = ctx.shell.dock.slot("btw");
		expect(slot.occupied()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(turn.mock.calls[0]?.[0].signal?.aborted).toBe(true);
		expect(slot.occupied()).toBe(true);
		expect(controller.hasActiveRequest()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(slot.occupied()).toBe(false);
		expect(controller.hasActiveRequest()).toBe(false);
		pending.resolve(reply("Late answer"));
		await drain();
	});

	it("fits multiple terminal previews in the rows left below the answer", async () => {
		const data = await new Bun.Image(Buffer.from(picture.data, "base64")).resize(320, 320).png().toBase64();
		const large = { ...picture, data };
		const { ctx } = await ask({
			question: `${imageQuestion} [Image #2]`,
			images: [large, large],
		});
		const panel = ctx.shell.dock.slot("btw").view();
		if (!isUiNode(panel)) throw new Error("Expected a mounted /btw panel");
		const capabilities = () => KITTY;
		const placeholders = signal(false);
		const images = driverImages(new TerminalImages({ capabilities, placeholders }), capabilities);
		const env = staticEnvironment(currentTheme(), { images });
		const natural = paintNode(env, panel, 100);
		expect(natural.fittable).toBe(true);
		expect(natural.rows.at(-1)).toContain("\x1b_Ga=p");
		const plain = paintNode(staticEnvironment(currentTheme()), panel, 100).rows;
		expect(plain.join("\n").match(/#1/g)).toHaveLength(1);
		const height = plain.length + 6;
		const fitted = paintNode(env, panel, 100, height).rows;
		expect(fitted.length).toBeLessThanOrEqual(height);
		expect(fitted.slice(0, plain.length).join("\n")).toBe(plain.join("\n"));
		// Kitty places each row separately. Count the starts of the two pictures.
		expect(fitted.filter((row, i) => fitted[i - 1] === "" && row.includes("\x1b_Ga=p"))).toHaveLength(2);
		expect(paintNode(env, panel, 100, plain.length + 1).rows).toEqual(plain);
		placeholders.set(true);
		const grid = paintNode(env, panel, 100, height).rows;
		expect(grid.length).toBeLessThanOrEqual(height);
		expect(grid.slice(plain.length).join("")).toContain(KITTY_PLACEHOLDER);
	});

	it("keeps labels compact without graphics, with previews hidden and in terminal history", async () => {
		const { ctx, controller } = await ask({ question: `${imageQuestion} [Image #2]`, images: [picture] });
		const panel = ctx.shell.dock.slot("btw").view();
		if (!isUiNode(panel)) throw new Error("Expected a mounted /btw panel");
		const capabilities = signal<typeof KITTY>({ ...KITTY, images: null });
		const images = driverImages(new TerminalImages({ capabilities }), capabilities);
		const env = staticEnvironment(currentTheme(), { images });
		const plain = paintNode(staticEnvironment(currentTheme()), panel, 100).rows;
		expect(paintNode(env, panel, 100).rows).toEqual(plain);
		capabilities.set(KITTY);
		ctx.setShowImages(false);
		expect(paintNode(env, panel, 100).rows).toEqual(plain);
		ctx.setShowImages(true);
		expect(paintNode(env, panel, 100).rows.at(-1)).toContain("\x1b_Ga=p");
		const inline = inlineText(ctx.shell);
		await controller.start("");
		for (const text of [inline, historySheet(ctx.shell).text(120)]) {
			expect(text).toContain("[Image #2]");
			expect(text).not.toContain("paste.png");
		}
	});

	it("shows an error message when no model is configured", async () => {
		const turn = answering();
		const { ctx } = await ask({ session: { model: undefined, runEphemeralTurn: turn } as unknown as Session });
		expect(turn).not.toHaveBeenCalled();
		expect(ctx.showError).toHaveBeenCalled();
	});

	/** Answer states in which branch and copy are refused; each returns the asked fixture. */
	const refused = {
		running: () => ask({ turn: hanging() }),
		empty: () => ask({ turn: answering("   ") }),
		errored: () => ask({ turn: failing() }),
		cancelled: async () => {
			const fixture = await ask({ turn: hanging() });
			expect(fixture.controller.handleEscape()).toBe(true);
			return fixture;
		},
		"without an originating leaf": async () => {
			const ctx = makeCtx(fakeSession(answering()));
			ctx.setTestLeafId(null);
			const controller = track(new BtwController(ctx));
			await controller.start("Question?");
			await drain();
			return { ctx, controller };
		},
		"after the session leaf moved": async () => {
			const fixture = await ask();
			expect(fixture.controller.canBranch()).toBe(true);
			fixture.ctx.setTestLeafId("leaf-2");
			return fixture;
		},
		// A resumed/branched session keeps the entry id, so only the session id gates the promotion.
		"after the loaded session changed under the same leaf id": async () => {
			const fixture = await ask();
			expect(fixture.controller.canBranch()).toBe(true);
			fixture.ctx.setTestSessionId("session-2");
			return fixture;
		},
		"while the main turn streams": () => ask({ session: fakeSession(answering(), { isStreaming: true }) }),
	};

	it.each<[keyof typeof refused, boolean | undefined]>([
		["running", false],
		["empty", false],
		["errored", undefined],
		["cancelled", undefined],
		["without an originating leaf", true],
		["after the session leaf moved", undefined],
		["after the loaded session changed under the same leaf id", true],
		["while the main turn streams", true],
	])("refuses branch when %s", async (state, branchKey) => {
		const { ctx, controller } = await refused[state]();
		expect(controller.canBranch()).toBe(false);
		if (branchKey !== undefined) expect(controller.handlesBranchKey()).toBe(branchKey);
		expect(await controller.handleBranch()).toBe(false);
		expect(ctx.handleBtwBranch).not.toHaveBeenCalled();
	});

	it.each(["running", "empty", "errored"] as const)("does not copy a %s answer", async state => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const { controller } = await refused[state]();
		expect(controller.canCopy()).toBe(false);
		expect(await controller.handleCopy()).toBe(false);
		expect(copy).not.toHaveBeenCalled();
	});

	it("asks the focused subagent session and refuses to branch its answer into main", async () => {
		const mainTurn = answering("Main");
		const focusedTurn = answering("Worker answer");
		const ctx = focus(makeCtx(fakeSession(mainTurn)), focusedSession(focusedTurn));
		const controller = track(new BtwController(ctx));
		await controller.start("What is the worker doing?");
		await drain();

		expect(focusedTurn).toHaveBeenCalledTimes(1);
		expect(mainTurn).not.toHaveBeenCalled();
		expect(controller.canCopy()).toBe(true);
		expect(controller.canBranch()).toBe(false);
		expect(controller.handlesBranchKey()).toBe(false);
		expect(await controller.handleBranch()).toBe(false);
		expect(ctx.handleBtwBranch).not.toHaveBeenCalled();
	});

	it("keeps focused-agent side conversations apart from main history in the shared artifacts directory", async () => {
		await withManager(async manager => {
			const ctx = makeCtx(fakeSession(answering("Main answer")));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			await controller.start("Main question?");
			await drain();
			const artifacts = manager.getArtifactsDir()!;
			focus(ctx, focusedSession(answering("Worker answer"), artifacts));

			await controller.start("");
			expect(historySheet(ctx.shell).text(120)).not.toContain("Main question?");

			await controller.start("Worker question?");
			await drain();
			await controller.flush();
			const questions = async (scope?: string) =>
				(await BtwHistoryStore.open(artifacts, scope)).getRecords().map(record => record.question);
			expect(await questions()).toEqual(["Main question?"]);
			expect(await questions("worker-session")).toEqual(["Worker question?"]);
		});
	});

	it("heads a titled side question with its title while the model answers the full text", async () => {
		await withManager(async manager => {
			const turn = answering("Status answer");
			const ctx = makeCtx(fakeSession(turn));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			const template = "Sitrep template: list milestones and ETAs.";
			await controller.start(template, undefined, "/sitrep");
			await drain();
			await controller.flush();

			expect(turn.mock.calls[0]?.[0].promptText).toContain(template);
			const saved = (await BtwHistoryStore.open(manager.getArtifactsDir()!)).getRecords();
			expect(saved.map(record => [record.title, record.question])).toEqual([["/sitrep", template]]);
			const inline = inlineText(ctx.shell, 100);
			await controller.start("");
			for (const shown of [inline, historySheet(ctx.shell).text(120)]) {
				expect(shown).toContain("/sitrep");
				expect(shown).not.toContain("Sitrep template");
			}
		});
	});

	it("keeps rendering a focused answer after returning to main, parking follow-ups until re-focus", async () => {
		const { pending, turn } = held();
		const ctx = focus(makeCtx(fakeSession(answering())), focusedSession(turn));
		const controller = track(new BtwController(ctx));
		await controller.start("What is the worker doing?");
		ctx.focusedAgentId = undefined;
		turn.mock.calls[0]?.[0].onTextDelta?.("Streaming ");
		pending.resolve(reply("Streaming worker answer"));
		await drain();

		expect(inlineText(ctx.shell, 120)).toContain("Streaming worker answer");
		expect(controller.canCopy()).toBe(true);
		expect(controller.canFollowUp()).toBe(false);
		expect(controller.canBranch()).toBe(false);
		ctx.focusedAgentId = "Worker";
		expect(controller.canFollowUp()).toBe(true);
	});

	it("keeps a branch in flight visible, refusing to dismiss it or branch again", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { ctx, controller } = await ask();
		ctx.handleBtwBranch = vi.fn(async () => {
			started.resolve();
			await release.promise;
		});
		const first = controller.handleBranch();
		await started.promise;

		expect(controller.canBranch()).toBe(false);
		expect(controller.handlesBranchKey()).toBe(true);
		expect(await controller.handleBranch()).toBe(false);
		expect(inlineText(ctx.shell, 120)).toContain("Branching to chat");
		expect(controller.handleEscape()).toBe(true);
		expect(ctx.shell.dock.slot("btw").occupied()).toBe(true);

		release.resolve();
		expect(await first).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledTimes(1);
	});

	it("sends the question's images and branches the sanitized reply without native replay metadata", async () => {
		const message = assistantMessage(
			[
				{
					type: "thinking",
					thinking: "Keep this reasoning.",
					thinkingSignature: "native-signature",
					itemId: "rs_1",
				},
				{ type: "redactedThinking", data: "encrypted-ephemeral-thinking" },
				{ type: "text", text: "raw repeated repeated repeated" },
				{ type: "text", text: "raw duplicate tail" },
			],
			{
				api: "openai-codex-responses",
				provider: "openai-codex",
				model: "gpt-5-codex",
				providerPayload: {
					type: "openaiResponsesHistory",
					provider: "openai-codex",
					dt: true,
					items: [{ type: "reasoning", encrypted_content: "raw-ephemeral-output" }],
				},
			},
		);
		const turn: Turn = vi.fn(async () => ({
			replyText: "sanitized",
			assistantMessage: message,
			messages: [message],
		}));
		const { ctx, controller } = await ask({ turn, images: [screenshot] });
		expect(turn.mock.calls[0]?.[0].promptImages).toEqual([screenshot]);

		expect(controller.canBranch()).toBe(true);
		expect(await controller.handleBranch()).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledWith(
			"Question?",
			{
				...message,
				content: [
					{ type: "thinking", thinking: "Keep this reasoning." },
					{ type: "text", text: "sanitized" },
				],
				providerPayload: undefined,
			},
			"leaf-1",
			"session-1",
			[screenshot],
		);
	});

	it("copies the sanitized visible reply text after a complete non-empty reply", async () => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const turn: Turn = vi.fn(async args => {
			args.onTextDelta?.("duplicate streaming draft");
			return {
				replyText: "  Visible\tanswer\n\nfrom /btw  ",
				assistantMessage: assistantMessage("raw assistant payload"),
				messages: [],
			};
		});
		const { ctx, controller } = await ask({ turn });
		expect(controller.canCopy()).toBe(true);
		expect(await controller.handleCopy()).toBe(true);
		expect(copy).toHaveBeenCalledWith(replaceTabs("Visible\tanswer\n\nfrom /btw"));
		expect(inlineText(ctx.shell, 100)).toContain("Copied");
	});

	it("does not confirm a superseded panel when the clipboard settles late", async () => {
		const gate = Promise.withResolvers<void>();
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockImplementation(() => gate.promise);
		const { ctx, controller } = await ask({ question: "First?" });
		const copying = controller.handleCopy();
		await controller.start("Second?");
		await drain();
		gate.resolve();
		expect(await copying).toBe(true);
		expect(copy).toHaveBeenCalledTimes(1);
		expect(inlineText(ctx.shell, 100)).not.toContain("Copied");
	});

	it("clears stored branch state on escape and dispose", async () => {
		for (const clear of [
			(controller: BtwController) => expect(controller.handleEscape()).toBe(true),
			(controller: BtwController) => void controller.dispose(),
		]) {
			const { controller } = await ask();
			expect(controller.canBranch()).toBe(true);
			clear(controller);
			expect(controller.canBranch()).toBe(false);
		}
	});

	it("keeps closed answers across resume without changing the main journal or model context", async () => {
		await withManager(async manager => {
			const ctx = makeCtx(fakeSession(answering("Saved side answer")));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			manager.appendMessage({ role: "user", content: "Main task", timestamp: Date.now() });
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const before = await Bun.file(file).text();
			const leaf = manager.getLeafId();
			await controller.start("Side question");
			await drain();
			controller.handleEscape();
			await controller.flush();
			expect(await Bun.file(file).text()).toBe(before);
			expect(manager.getLeafId()).toBe(leaf);
			expect(JSON.stringify(manager.buildSessionContext().messages)).not.toContain("Saved side answer");
			await controller.dispose();

			const restored = track(new BtwController(ctx));
			await restored.start("");
			const panel = historySheet(ctx.shell);
			const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
			panel.press("c");
			await drain();
			expect(copy).toHaveBeenCalledWith("Saved side answer");
			expect(panel.text(120)).toContain("Copied");
		});
	});

	it("persists cancellation and ignores late output after switching sessions", async () => {
		await withManager(async manager => {
			const { pending, turn } = held();
			const ctx = makeCtx(fakeSession(turn));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			await controller.start("Cancel this");
			const artifacts = manager.getArtifactsDir()!;
			turn.mock.calls[0]?.[0].onTextDelta?.("Partial answer");
			await controller.dispose();
			ctx.sessionManager = SessionManager.inMemory();
			pending.resolve(reply("Late answer"));
			await drain();
			await controller.flush();
			const saved = (await BtwHistoryStore.open(artifacts)).getRecords();
			expect(saved.map(record => [record.answer, record.status])).toEqual([["Partial answer", "cancelled"]]);
			await controller.start("");
			expect(historySheet(ctx.shell).text(100)).not.toContain("Partial answer");
		});
	});
});

describe("BtwController inject", () => {
	const steeringReply =
		"It keeps retrying the flaky build.\n<inject>\n/stop retrying; run the unit tests first\n</inject>";
	const steeringPrompt = "/stop retrying; run the unit tests first";
	/** The default `app.btw.inject` key. */
	const altI = "alt+i";
	const question = "Write a steering prompt to stop it";
	type InjectPrompt = (
		text: string,
		options?: { expandPromptTemplates?: boolean; onPromptAdmitted?: () => void },
	) => Promise<boolean>;

	const admitted: InjectPrompt = async (_text, options) => {
		options?.onPromptAdmitted?.();
		return true;
	};
	const steeringTurn = () => answering(steeringReply);
	const injectSession = (turn: Turn, prompt = vi.fn(admitted), extra: object = {}) =>
		fakeSession(turn, { prompt, ...extra }) as Session & { prompt: Mock<InjectPrompt> };
	const shown = (ctx: InteractiveModeContext) => inlineText(ctx.shell, 100);

	/** Asks for a steering answer; `inject` defaults to on. */
	async function steer(options: { prompt?: Mock<InjectPrompt>; inject?: boolean; extra?: object } = {}) {
		const session = injectSession(steeringTurn(), options.prompt, options.extra);
		const settings = options.inject === false ? {} : { "btw.inject": true };
		const fixture = await ask({ session, settings, question });
		return { ...fixture, turn: session.runEphemeralTurn as unknown as Turn, session };
	}

	it("with btw.inject on, shows the block and sends it verbatim and unexpanded, exactly once", async () => {
		const { ctx, controller, turn, session } = await steer();
		expect(turn.mock.calls[0]?.[0].promptText).toContain("<inject>");
		expect(shown(ctx)).toContain(BTW_INJECT_LABEL);
		expect(shown(ctx)).not.toContain("<inject>");

		expect(controller.handleInject()).toBe(true);
		// A leading slash stays text: no slash-command or template expansion.
		expect(session.prompt).toHaveBeenCalledWith(
			steeringPrompt,
			// No side-answer block shows it: main's transcript does, as `btw → main`.
			expect.objectContaining({ customType: BTW_INJECT_MESSAGE_TYPE, display: true }),
		);
		expect(shown(ctx)).toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(false);
		expect(controller.handleInject()).toBe(false);
		expect(session.prompt).toHaveBeenCalledTimes(1);
	});

	it("ignores the key while a send is in flight and rolls a failed or dropped send back so it can retry", async () => {
		const dropped = Promise.withResolvers<boolean>();
		const refusedSend = Promise.withResolvers<boolean>();
		const prompt = vi
			.fn<InjectPrompt>()
			// Still being admitted when it is dropped.
			.mockImplementationOnce(() => dropped.promise)
			// Admitted, then refused before any turn runs (no model selected).
			.mockImplementationOnce((_text, options) => {
				options?.onPromptAdmitted?.();
				return refusedSend.promise;
			})
			// Dropped by an abort race that resolves without ever admitting the prompt.
			.mockImplementationOnce(async () => true);
		const { ctx, controller } = await steer({ prompt });

		expect(controller.handleInject()).toBe(true);
		expect(controller.handleInject()).toBe(false);
		dropped.reject(new Error("The prompt was dropped"));
		await drain();
		expect(controller.canInject()).toBe(true);

		expect(controller.handleInject()).toBe(true);
		expect(shown(ctx)).toContain(BTW_INJECTED_LABEL);
		refusedSend.reject(new Error("No model selected."));
		await drain();
		expect(shown(ctx)).not.toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(true);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("No model selected."));
		expect(controller.handleInject()).toBe(true);
		await drain();
		expect(shown(ctx)).not.toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(true);
		expect(ctx.showStatus).toHaveBeenLastCalledWith(expect.stringContaining("not sent"), expect.anything());
		expect(prompt).toHaveBeenCalledTimes(3);
	});

	it("refuses to inject while a branch of the same answer is in flight", async () => {
		const branch = Promise.withResolvers<void>();
		const { ctx, controller, session } = await steer();
		ctx.handleBtwBranch = vi.fn(() => branch.promise);
		const branching = controller.handleBranch();
		expect(controller.canInject()).toBe(false);
		expect(controller.handleInject()).toBe(false);
		branch.resolve();
		await branching;
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("with btw.inject off, does not ask for a block or send one", async () => {
		const off = await steer({ inject: false });
		expect(off.turn.mock.calls[0]?.[0].promptText).not.toContain("<inject>");
		expect(shown(off.ctx)).not.toContain(BTW_INJECT_LABEL);
		expect(off.controller.handleInject()).toBe(false);
		expect(off.session.prompt).not.toHaveBeenCalled();
	});

	it("never injects a focused subagent's side answer into main", async () => {
		const focusedTurn = steeringTurn();
		const main = injectSession(steeringTurn());
		const ctx = focus(makeCtx(main, { "btw.inject": true }), focusedSession(focusedTurn));
		const controller = track(new BtwController(ctx));
		await controller.start("What is the worker doing?");
		await drain();

		expect(focusedTurn.mock.calls[0]?.[0].promptText).not.toContain("<inject>");
		expect(controller.handleInject()).toBe(false);
		expect(main.prompt).not.toHaveBeenCalled();
	});

	it("offers no inject for answers saved by an earlier run; their blocks read as plain text", async () => {
		await withManager(async manager => {
			const session = injectSession(steeringTurn());
			const ctx = makeCtx(session, { "btw.inject": true });
			ctx.sessionManager = manager;
			const earlier = track(new BtwController(ctx));
			manager.appendMessage({ role: "user", content: "Main task", timestamp: Date.now() });
			await manager.ensureOnDisk();
			await earlier.start(question);
			await drain();
			earlier.handleEscape();
			await earlier.flush();
			await earlier.dispose();

			const restarted = track(new BtwController(ctx));
			await restarted.start("");
			const sheet = historySheet(ctx.shell);
			expect(sheet.text(120)).toContain("run the unit tests first");
			expect(sheet.text(120)).not.toContain(BTW_INJECT_LABEL);
			sheet.press(altI);
			expect(session.prompt).not.toHaveBeenCalled();
		});
	});

	it("never offers an answer asked while btw.inject was off, even after turning it on", async () => {
		const { ctx, controller, session } = await steer({ inject: false });
		cfgBtwInject.override(ctx.settings, true);
		await controller.start("");
		const sheet = historySheet(ctx.shell);
		expect(sheet.text(120)).not.toContain(BTW_INJECT_LABEL);
		sheet.press(altI);
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("takes back a send the session drops, so the key is the one way to retry", async () => {
		let reclaimed: boolean | undefined;
		const prompt = vi.fn<InjectPrompt>(async text => {
			// The session hands a dropped prompt to its drop handler, then rejects (`throwOnDrop`).
			reclaimed = controller.reclaimDroppedPrompt({ text, reason: "Session cost cap reached" });
			throw new Error("Prompt dropped before provider dispatch.");
		});
		const { ctx, controller } = await steer({ prompt });

		expect(controller.handleInject()).toBe(true);
		await drain();
		expect(reclaimed).toBe(true);
		expect(ctx.showError).toHaveBeenCalledTimes(1);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Session cost cap reached"));
		expect(shown(ctx)).not.toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(true);
		// Any other dropped prompt still goes back to the editor.
		expect(controller.reclaimDroppedPrompt({ text: "a typed prompt" })).toBe(false);
	});

	it("keeps the mark when the send fails after reaching the transcript, so it is never sent twice", async () => {
		const messages: { role: string }[] = [];
		const prompt = vi.fn<InjectPrompt>(async (_text, options) => {
			options?.onPromptAdmitted?.();
			messages.push({ role: "user" });
			throw new Error("Provider crashed mid-turn");
		});
		const { ctx, controller } = await steer({ prompt, extra: { messages } });

		expect(controller.handleInject()).toBe(true);
		await drain();
		expect(shown(ctx)).toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(false);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Provider crashed mid-turn"));
		expect(ctx.showError).not.toHaveBeenCalledWith(expect.stringContaining("Cannot inject"));
		expect(prompt).toHaveBeenCalledTimes(1);
	});
});
