/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The interactive app's screen before and after a session exists: the
 * {@link Shell}, the {@link Composer} in the `composer` slot (with the status
 * line in its chrome once a session binds one), the welcome card at the top
 * of the transcript, and every dock HUD's view mounted in its slot over its
 * model.
 *
 * The CLI may build and start one early (prepaint), so the first frame shows
 * while the session loads; the interactive mode adopts it. Otherwise the mode
 * builds its own.
 */
import { type Accessor, computed, type JSXNode, type Signal, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { ResizeScrollback, TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import { setBlobFiles } from "@oh-my-pi/pi-tui/images/blobs";
import { DEFAULT_SPINNER_INTERVAL_MS, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import type { ScreenMode, SelectionMotion, TranscriptScroll } from "@oh-my-pi/pi-tui/term/backend";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getBlobsDir } from "@oh-my-pi/pi-utils";
import { BlobStore, terminalBlobFiles } from "../../session/blob-store";
import type { Keybinding } from "../../config/keybindings/app-keybindings";
import { getKeybindings } from "../../config/keybindings/keybindings";
import { Composer, ComposerChips } from "../../ui/composer";
import {
	DeferredCommand,
	DeferredCommandModel,
	EditorGap,
	HookWidgets,
	HookWidgetsModel,
	JobLines,
	JobLinesModel,
	ModelCycleModel,
	ModelCycleTrack,
	PendingShellRuns,
	ProgressHud,
	ProgressHudModel,
	QueuedMessages,
	QueueModel,
	StatusHud,
	StatusHudModel,
	SubagentHud,
	SubagentHudModel,
	TodoHud,
	TodoHudModel,
} from "../../ui/dock";
import { actionKey, activeKeyStyle } from "../../ui/keys/hints";
import { holdSettle, type Shell, Shell as ShellClass, type TranscriptBlock, ViewList } from "../../ui/shell";
import type { StatusContext } from "../../ui/status/facts";
import { createStatusLine, shapePlacement } from "../../ui/status/status-line";
import { composerShape, type StatusAttachment } from "../../ui/styles/composer/shapes";
import { welcomeTip } from "../../ui/welcome/tips";
import { Welcome, WelcomeModel } from "../../ui/welcome/welcome";
import type { DockModels, StatusLineView } from "../types";

/** Fullscreen transcript scroll actions and the scroll each asks for. */
const TRANSCRIPT_SCROLL_KEYS: readonly (readonly [Keybinding, TranscriptScroll])[] = [
	["app.transcript.pageUp", "page-up"],
	["app.transcript.pageDown", "page-down"],
	["app.transcript.halfPageUp", "half-up"],
	["app.transcript.halfPageDown", "half-down"],
	["app.transcript.previousPrompt", "previous-prompt"],
	["app.transcript.nextPrompt", "next-prompt"],
	["app.transcript.lineUp", "line-up"],
	["app.transcript.lineDown", "line-down"],
	["app.transcript.top", "start"],
	["app.transcript.bottom", "end"],
];

const TRANSCRIPT_SELECTION_KEYS: readonly (readonly [Keybinding, SelectionMotion])[] = [
	["app.transcript.selectLeft", "left"],
	["app.transcript.selectRight", "right"],
	["app.transcript.selectUp", "up"],
	["app.transcript.selectDown", "down"],
	["app.transcript.selectLineStart", "line-start"],
	["app.transcript.selectLineEnd", "line-end"],
	["app.transcript.clearSelection", "clear"],
];

/** How the frame starts. */
export interface AppFrameOptions {
	readonly version: string;
	/** Composer shape id (`composer.shape`). */
	readonly shape: string;
	/** `startup.quiet`: no welcome card. */
	readonly quiet?: boolean;
	/**
	 * The welcome intro is due: the interactive mode plays it ({@link AppFrame.playWelcomeIntro})
	 * or skips it, and the card stays live until then.
	 */
	readonly intro?: boolean;
	readonly vim?: boolean;
	readonly autocompleteMaxVisible?: number;
	/** `showHardwareCursor`: the terminal's cursor marks the caret (else the composer draws one). */
	readonly hardwareCursor?: boolean;
	/** `tui.imeSafeCursor`: move the box bottom border to its own row at the end of input. */
	readonly imeSafeCursor?: boolean;
	/**
	 * The terminal the frame starts on, whoever starts it (headless hosts and tests hand the
	 * interactive mode an unstarted frame on in-memory streams); {@link AppFrameStartOptions} add to it.
	 */
	readonly terminal?: {
		readonly driver?: TerminalDriverOptions;
		/** The terminal clock painters read (scripted replays); default the wall clock. */
		readonly clock?: Accessor<number>;
	};
}

/** How {@link AppFrame.start} starts the shell. */
export interface AppFrameStartOptions {
	readonly clearHistory?: boolean;
	/** `tui.resizeScrollback`. */
	readonly resizeScrollback: ResizeScrollback;
	/** Driver options (test streams). */
	readonly driver?: TerminalDriverOptions;
}

/** See the module docs. */
export class AppFrame {
	readonly shell: Shell = new ShellClass();
	readonly composer: Composer;
	readonly welcome: WelcomeModel;
	readonly hud: DockModels;
	/** `!`/`$` runs waiting for the turn to end (the `pendingShell` slot's stack). */
	readonly pendingShellRuns = new ViewList();
	/** The welcome card's block, while shown. */
	welcomeBlock: TranscriptBlock | undefined;
	/** A dialog shown in the composer's place (extension prompts, selectors); the composer while undefined. */
	readonly editorArea: Signal<UiNode | undefined> = signal(undefined);
	/** The line the frame draws; undefined before the session status line is available. */
	#barLine: Signal<StatusLineView> | undefined;
	/** Shortest gap between terminal frames, ms (`1000 / tui.maxFps`). */
	readonly frameInterval: Signal<number> = signal(16);
	/** Milliseconds per terminal spinner frame (`tui.motion` / `tui.spinnerInterval`); 0 draws them still. */
	readonly spinnerInterval: Signal<number> = signal(DEFAULT_SPINNER_INTERVAL_MS);
	/** Decorative motion off in the terminal renderer (`tui.motion` reduced or none). */
	readonly reduceMotion: Signal<boolean> = signal(false);
	/** `tui.hyperlinks` as an override of the terminal's capability (`undefined` under `auto`). */
	readonly hyperlinks: Signal<boolean | undefined> = signal(undefined);
	/** `tui.textSizing`: sized headings where the terminal supports them. */
	readonly textSizing: Signal<boolean> = signal(false);
	/** `tui.screen`: where the terminal renderer draws the session. */
	readonly screen: Signal<ScreenMode> = signal<ScreenMode>("inline");
	readonly copyOnSelect: Signal<boolean> = signal(true);
	readonly wheelLines: Signal<number> = signal(0);
	readonly scrollbar: Signal<boolean> = signal(true);
	readonly exitTranscript: Signal<boolean> = signal(true);
	readonly fullscreenMouse: Signal<boolean> = signal(true);
	readonly #shape: Signal<string>;
	readonly #quiet: Signal<boolean>;
	/** Tip rolls, latched when the frame is built so the tip stays put for the session. */
	readonly #rolls: { readonly nag: number; readonly tip: number };

	readonly #terminal: AppFrameOptions["terminal"];

	constructor(options: AppFrameOptions) {
		this.#terminal = options.terminal;
		this.#rolls = { nag: Math.random(), tip: Math.random() };
		this.#shape = signal(options.shape);
		this.#quiet = signal(options.quiet === true);
		this.composer = new Composer({
			shape: options.shape,
			vim: options.vim === true,
			caret: options.hardwareCursor === false ? "drawn" : "terminal",
			imeSafeCursor: options.imeSafeCursor === true,
			dictating: () => {
				const state = this.dictation();
				return state === "recording" || state === "transcribing";
			},
			...(options.autocompleteMaxVisible !== undefined
				? { autocompleteMaxVisible: options.autocompleteMaxVisible }
				: {}),
			symbol: key => currentTheme().symbols.symbol(key),
		});
		// The fullscreen transcript's scroll keys go ahead of the editor's page keys (the completion
		// popup keeps its paging; inline no transcript window takes them), and a submitted prompt
		// brings the transcript back to its live end.
		this.composer.addKeyHandler(key => {
			if (key.kind === "release" || this.composer.completing()) return false;
			if (this.screen.peek() !== "fullscreen" || !this.shell.host) return false;
			const bindings = getKeybindings();
			if (bindings.matches(key, "tui.input.submit")) {
				this.shell.scrollTranscript("end");
				return false;
			}
			if (bindings.matches(key, "app.transcript.search")) return this.shell.host?.openSearch() ?? false;
			if (bindings.matches(key, "app.transcript.copySelection")) return this.shell.host?.copySelection() ?? false;
			const by = TRANSCRIPT_SCROLL_KEYS.find(([action]) => bindings.matches(key, action))?.[1];
			if (by !== undefined) return this.shell.scrollTranscript(by);
			const motion = TRANSCRIPT_SELECTION_KEYS.find(([action]) => bindings.matches(key, action))?.[1];
			return motion !== undefined && (this.shell.host?.extendSelection(motion) ?? false);
		});
		this.welcome = new WelcomeModel(options.version, { intro: options.intro === true });
		const todo = new TodoHudModel();
		const status = new StatusHudModel(todo);
		this.hud = {
			status,
			jobs: new JobLinesModel(() =>
				status.current()?.kind === "working" ? "working" : status.occupied() ? "other" : "none",
			),
			todo,
			subagents: new SubagentHudModel(),
			queue: new QueueModel(),
			modelCycle: new ModelCycleModel(),
			widgets: new HookWidgetsModel(),
			progress: new ProgressHudModel(status.background, () => status.row() !== undefined),
			deferred: new DeferredCommandModel(),
		};
		this.#mountDock();
		if (!options.quiet) this.showWelcome();
	}

	/**
	 * Start rendering on the process terminal, focus resting on the composer; `clearHistory`
	 * erases the terminal's screen and scrollback with the first frame (a fresh screen for an
	 * inline session).
	 */
	async start(options: AppFrameStartOptions): Promise<void> {
		// Before the host starts: keys typed while it probes the terminal are delivered to the focused node.
		this.shell.setHome(this.editorArea.peek() ?? this.composer.field);
		// Terminals that read our files (kitty `t=f`) get images as paths into the blob store.
		setBlobFiles(terminalBlobFiles(new BlobStore(getBlobsDir())));
		await this.shell.start({
			theme: currentTheme,
			driver: { resizeScrollback: options.resizeScrollback, ...this.#terminal?.driver, ...options.driver },
			frameInterval: this.frameInterval,
			spinnerInterval: this.spinnerInterval,
			reduceMotion: this.reduceMotion,
			hyperlinks: this.hyperlinks,
			textSizing: this.textSizing,
			screen: this.screen,
			copyOnSelect: this.copyOnSelect,
			wheelLines: this.wheelLines,
			scrollbar: this.scrollbar,
			exitTranscript: this.exitTranscript,
			fullscreenMouse: this.fullscreenMouse,
			...(this.#terminal?.clock ? { clock: this.#terminal.clock } : {}),
			// A fresh screen is an inline concern: the fullscreen session leaves the shell's scrollback alone.
			...(options.clearHistory && this.screen.peek() === "inline" ? { clear: true } : {}),
		});
	}

	/** The composer shape (`composer.shape`, or an extension's). */
	setShape(id: string): void {
		this.#shape.set(id);
		this.composer.setShape(id);
	}

	/** `tui.imeSafeCursor`: move the box bottom border to its own row at the end of input. */
	setImeSafeCursor(enabled: boolean): void {
		this.composer.setImeSafeCursor(enabled);
	}

	/** `tui.resizeScrollback` changed: resizes that settle from now on follow `mode` (start takes the initial one). */
	setResizeScrollback(mode: ResizeScrollback): void {
		this.shell.host?.driver.setResizeScrollback(mode);
	}

	/** Set the status line shown in the terminal frame. */
	setStatusLine(statusLine: StatusLineView | undefined): void {
		if (!statusLine) {
			this.#barLine = undefined;
			this.composer.setStatus(undefined);
			this.#statusPreview = undefined;
			this.#statusPanel.set(undefined);
			return;
		}
		if (this.#barLine) {
			this.#barLine.set(statusLine);
			return;
		}
		const shown = (this.#barLine = signal(statusLine));
		const view: StatusLineView = {
			settings: () => shown().settings(),
			facts: computed(() => {
				const facts = shown().facts();
				const pendingCompaction = this.composer.pendingCompaction();
				const draft = this.composer.draftMode();
				if (!pendingCompaction && !draft) return facts;
				return { ...facts, ...(pendingCompaction ? { pendingCompaction } : {}), ...(draft ? { draft } : {}) };
			}),
		};
		const placement = computed(() => shapePlacement(composerShape(this.#shape()), this.composer.completing()));
		const line = createStatusLine({ settings: view.settings, facts: view.facts, placement });
		this.composer.setStatus(line.chrome.composerStatus);
		this.#statusPreview = line.preview;
		this.#statusPanel.set(line.panel);
	}
	readonly #statusPanel = signal<JSXNode>(undefined);
	/**
	 * The composer's dictation control while speech-to-text is on; undefined when it is off (no
	 * control). The interactive mode follows its speech-to-text state here.
	 */
	readonly dictation: Signal<DictationState | undefined> = signal(undefined);
	/** The context the startup status line predicted before the session loaded. */
	get predictedContext(): StatusContext | undefined {
		return this.#barLine?.peek().facts().context;
	}

	/** The prepaint's emergency key handler, held from adoption until the mode's own keys exist. */
	#startupKeys: ((replay?: boolean) => void) | undefined;

	/** Keep the prepaint's emergency keys (Ctrl+C / Ctrl+D exit) until {@link releaseStartupInput}. */
	holdStartupKeys(release: (replay?: boolean) => void): void {
		this.#startupKeys = release;
	}

	/**
	 * Drop the prepaint key handler. With `replay` (only an initialized input pipeline asks), its buffered
	 * paste and keys go to the composer.
	 */
	releaseStartupInput(options?: { replay: boolean }): void {
		const release = this.#startupKeys;
		this.#startupKeys = undefined;
		release?.(options?.replay);
	}
	#statusPreview: ((attachment: StatusAttachment | undefined) => UiNode) | undefined;

	/**
	 * The status line as the composer's shape draws it on a `columns`-wide terminal (its top chrome's
	 * status at the cells inside the side chrome, or the standalone bar): the settings screen's preview row.
	 */
	statusPreviewRow(columns: number): string | undefined {
		const preview = this.#statusPreview;
		if (!preview) return undefined;
		const shape = composerShape(this.#shape.peek());
		const width = shape.statusAttachment ? Math.max(0, columns - 2 * shape.sideWidth(shape.paddingX)) : columns;
		return renderBlock(preview(shape.statusAttachment), width, { env: staticEnvironment(currentTheme()) }).rows[0];
	}

	/** The welcome card at the top of the transcript (no-op when shown or quiet). */
	showWelcome(): void {
		if (this.welcomeBlock || this.#quiet()) return;
		// The card sits between blank rows, apart from the screen's top and from what follows.
		this.welcomeBlock = this.shell.transcript.append(
			() => {
				// The intro repaints the card on the terminal clock: it settles once the intro is over.
				holdSettle(this.welcome.live);
				return (
					<col role="omp.welcome.block">
						<spacer size="sm" />
						<Welcome
							version={this.welcome.version}
							update={this.welcome.update}
							tip={() => {
								return welcomeTip({
									nagRoll: this.#rolls.nag,
									tipRoll: this.#rolls.tip,
									preset: currentTheme().symbols.preset,
								});
							}}
							keys={() => ({
								...activeKeyStyle(),
								action: (action: string) => actionKey(action as Keybinding) || undefined,
							})}
							introStart={this.welcome.introStart}
						/>
						<spacer size="sm" />
					</col>
				);
			},
			{ spacedBelow: true, head: true },
		);
		// Final once its intro is over: it may retire into scrollback once the transcript outgrows the screen.
		this.shell.transcript.settle(this.welcomeBlock);
	}

	/** Play the welcome card's terminal intro. */
	playWelcomeIntro(): void {
		this.welcome.playIntro();
	}

	/** `startup.quiet` resolved: the welcome card goes, or comes back when it was never shown. */
	setQuiet(quiet: boolean): void {
		this.#quiet.set(quiet);
		if (quiet) this.hideWelcome();
		else this.showWelcome();
	}

	/** Remove the welcome card (a `/clear`, a session switch with a quiet startup). */
	hideWelcome(): void {
		if (!this.welcomeBlock) return;
		this.shell.transcript.remove(this.welcomeBlock);
		this.welcomeBlock = undefined;
	}

	#mountDock(): void {
		const { dock } = this.shell;
		const hud = this.hud;
		dock.held = () => hud.status.current()?.kind === "working";
		dock.slot("pendingShell").set(() => <PendingShellRuns runs={this.pendingShellRuns} />);
		dock.slot("pendingMessages").set(() => <QueuedMessages model={hud.queue} />);
		dock.slot("todo").set(() => <TodoHud model={hud.todo} />);
		dock.slot("subagents").set(() => <SubagentHud model={hud.subagents} />);
		dock.slot("modelCycle").set(() => <ModelCycleTrack model={hud.modelCycle} />);
		dock.slot("deferredCommand").set(() => <DeferredCommand model={hud.deferred} />);
		dock.slot("progress").set(() => <ProgressHud model={hud.progress} />);
		dock.slot("status").set(() => <StatusHud model={hud.status} />);
		dock.slot("jobs").set(() => <JobLines model={hud.jobs} />);
		dock.slot("attachments").set(() => <ComposerChips composer={this.composer} />);
		dock
			.slot("editorGap")
			.set(() => (
				<EditorGap
					widgets={hud.widgets}
					statusOccupied={() => hud.status.occupied() || hud.jobs.occupied()}
					band={() => composerShape(this.#shape()).id === "band"}
				/>
			));
		dock.slot("widgetsAbove").set(() => <HookWidgets model={hud.widgets} placement="aboveEditor" />);
		dock.slot("widgetsBelow").set(() => <HookWidgets model={hud.widgets} placement="belowEditor" />);
		dock.slot("composer").set(() => (
			<col key="composer" transition="layout">
				{() => this.#approvalView()}
				{() => this.editorArea() ?? this.composer.node}
				{() => this.#statusPanel()}
			</col>
		));
	}

	/** A waiting tool approval occupies the composer's editor area. */
	#approvalView(): JSXNode {
		return this.shell.dock.slot("approval").view();
	}
}

/** Where speech-to-text dictation into the composer stands. */
export type DictationState = "idle" | "recording" | "transcribing";
