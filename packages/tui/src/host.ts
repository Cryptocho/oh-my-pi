/**
 * Host: runs one {@link Surface} on the process terminal.
 *
 * Each host runs a {@link LoopWatchdog} from start to stop: it logs
 * `ui.loop-blocked` when the event loop stalls, and the input decoder asks it
 * whether a multi-line burst was typed during a stall.
 *
 * @example
 * ```ignore
 * const surface = createSurface(() => ({ main: transcript.nodes, dock: <Composer model={composer} /> }));
 * const host = await startHost({ surface, theme: currentTheme, title: "omp" });
 * // …
 * await host.stop();
 * ```
 */
import { createTerminalDriver, type ProcessTerminalDriver, type TerminalDriverOptions } from "./driver";
import { LoopWatchdog } from "./diag/loop-watchdog";
import type { KeyEvent } from "./events";
import { replaysPromptMarks } from "./driver/caps/identity";
import type { UiNode } from "./node";
import type { Surface } from "./surface";
import {
	driverImages,
	type ReplayOptions,
	type SelectionMotion,
	TermBackend,
	type TermBackendOptions,
	type TranscriptScroll,
} from "./term/backend";
import type { Theme } from "./theme/contract";
import { prepareHighlighting } from "./text/highlight";
import type { FramePlan, InputEvent, TerminalDriver } from "./driver/contract";
import type { MouseTracking } from "./driver/io";
import { markExpectedCleanupError } from "@oh-my-pi/pi-utils/postmortem";
import { type Accessor, type Reactive } from "./reactive";

/** Configuration of {@link startHost}. */
export interface HostOptions extends Pick<
	TermBackendOptions,
	| "screen"
	| "isPrompt"
	| "copySelection"
	| "copyOnSelect"
	| "wheelLines"
	| "scrollbar"
	| "exitTranscript"
	| "spinnerInterval"
	| "reduceMotion"
> {
	readonly surface: Surface;
	readonly theme: Accessor<Theme>;
	readonly title?: string;
	/** Keys nothing on the focus path consumed (global shortcuts). Return true when handled. */
	readonly onKey?: (key: KeyEvent) => boolean;
	/** Sees every decoded input event (keys, pastes, mouse, OSC replies) before routing; true consumes it. */
	readonly intercept?: (event: InputEvent) => boolean;
	/** Blank rows between two non-empty main blocks in the terminal renderer. Default 1. */
	readonly separator?: (above: UiNode, below: UiNode) => number;
	/** Frame-rate cap of the terminal renderer: shortest gap between frames in ms (may change). Default 16. */
	readonly frameInterval?: Reactive<number>;
	/** Force OSC 8 hyperlinks on or off in the terminal renderer; undefined follows the terminal. */
	readonly hyperlinks?: Accessor<boolean | undefined>;
	/**
	 * Allow OSC 66 sized text (Markdown H1 at double size) in the terminal renderer where the
	 * terminal draws it (Kitty, outside multiplexers). Default: never.
	 */
	readonly textSizing?: Accessor<boolean>;
	/**
	 * The terminal clock painters read, instead of the wall clock advanced on animation ticks
	 * (scripted replays move it themselves). Terminal renderer only.
	 */
	readonly clock?: Accessor<number>;
	/** Driver configuration (resize policy, image budget, test streams). */
	readonly driver?: TerminalDriverOptions;
	/** Start the terminal renderer on an erased display: its first frame clears the screen and scrollback in the same write. */
	readonly clear?: boolean;
	/** Called synchronously right before the in-process terminal renderer starts. */
	readonly beforeTerminalRenderer?: () => void;
}

/** A running surface. */
/** A frame the terminal renderer showed, as a screen observer (recorder, live stream) needs it. */
export interface PresentedFrame {
	/** Rows this frame wrote to terminal history (each batch reported once). */
	readonly history: readonly string[];
	/** The history was replaced (a display reset): drop earlier history before adding `history`. */
	readonly reset: boolean;
	/** The live rows: the inline viewport, or the fullscreen layer's. */
	readonly viewport: readonly string[];
	/** `viewport` is a fullscreen layer on the alternate screen (history untouched). */
	readonly alt: boolean;
	readonly cursor: { readonly row: number; readonly col: number } | null;
	readonly columns: number;
	readonly rows: number;
}

export interface Host {
	readonly driver: ProcessTerminalDriver;
	/** Whether `node` has rows in terminal history that the terminal cannot repaint. */
	retired(node: UiNode): boolean;
	/** Whether the terminal acknowledged rows of `node`'s own content in history, not only the separator above it. */
	contentInHistory(node: UiNode): boolean;
	/** Redraw terminal history from the current main region (its retired rows changed or went away). */
	replayHistory(options?: ReplayOptions): void;
	/** Route `event` to the focused node as if the terminal sent it (a paste the app recovered itself). */
	dispatch(event: InputEvent): void;
	/**
	 * Hand the terminal to `run` (an external editor, a job-control stop): rendering and input pause
	 * and the terminal is restored; once `run` settles the driver starts again and the display is
	 * redrawn whole.
	 */
	suspend<R>(run: () => Promise<R>): Promise<R>;
	/** Observe every frame the terminal renderer presents. Returns the removal. */
	onFrame(listener: (frame: PresentedFrame) => void): () => void;
	/** Schedule a terminal frame even when nothing it shows changed, so {@link Host.onFrame} listeners hear one. */
	requestFrame(): void;
	/**
	 * Present the frame pending changes scheduled now instead of at its timer, so they show before
	 * synchronous work that would hold the timer back. Nothing when no change is pending.
	 */
	presentNow(): void;
	/**
	 * Set the terminal's mouse reporting (the driver's `setMouse`). Turning it off also forgets
	 * the hovered hit, whose band no report would clear anymore.
	 */
	setMouse(tracking: MouseTracking): void;
	/**
	 * Scroll the fullscreen transcript window (a page, a line, its start or end, or a row count);
	 * the end follows the tail again. False when no such window is on screen (inline mode or a
	 * fullscreen page up), so the caller's key can go elsewhere.
	 */
	scroll(by: TranscriptScroll): boolean;
	/** Open find in the visible terminal transcript. False when unavailable. */
	openSearch(): boolean;
	/** Copy its active selection. False when there is none. */
	copySelection(): boolean;
	/** Move the active selection endpoint, declining when no transcript range owns the key. */
	extendSelection(motion: SelectionMotion): boolean;
	/** Stop rendering and restore the terminal. */
	stop(): Promise<void>;
}

/** `driver` presenting through `notify`: each history batch is reported once, when written. */
function tapFrames(driver: TerminalDriver, notify: (frame: PresentedFrame) => void): TerminalDriver {
	let reported: number | undefined;
	const present = (plan: FramePlan): number | undefined => {
		const written = driver.present(plan);
		const fresh = plan.history !== undefined && plan.history.id !== reported && written === plan.history.id;
		if (fresh) reported = plan.history!.id;
		notify({
			history: fresh ? plan.history!.rows : [],
			reset: fresh && plan.history!.kind === "replay",
			viewport: plan.fullscreen ?? plan.viewport,
			alt: plan.fullscreen !== undefined,
			cursor: plan.cursor,
			columns: driver.columns,
			rows: driver.rows,
		});
		return written;
	};
	return Object.create(driver, { present: { value: present } }) as TerminalDriver;
}

/** The terminal renderer methods managed by the host lifecycle. */
type Renderer = Pick<
	Host,
	| "retired"
	| "contentInHistory"
	| "replayHistory"
	| "dispatch"
	| "setMouse"
	| "scroll"
	| "openSearch"
	| "copySelection"
	| "extendSelection"
	| "suspend"
	| "requestFrame"
	| "presentNow"
> & {
	/** Stop rendering and release the renderer (not the driver). */
	stop(): void;
	/** Drop paint environments only after the driver has written any deferred frames. */
	releasePaintCaches(): void;
};

/** Start the driver and render `surface` in the terminal. */
export async function startHost(options: HostOptions): Promise<Host> {
	// Grammar regexes compile lazily on first use: compile the common ones on the worker pool now,
	// not on this thread when the first blocks of a resumed transcript paint.
	void prepareHighlighting();
	const watchdog = new LoopWatchdog();
	let stopped = false;
	let haltRenderer: (() => void) | undefined;
	const driver = createTerminalDriver(
		{
			isLoopStalled: () => watchdog.isStalled(),
			deferShellLine: () => options.screen?.() === "fullscreen",
			...options.driver,
		},
		() => {
			if (stopped) return;
			stopped = true;
			watchdog.stop();
			haltRenderer?.();
		},
	);
	// Keys typed while the driver probes and the renderer is chosen would reach no listener: hold them for it.
	const early: InputEvent[] = [];
	const offEarly = driver.onInput(event => {
		if (event.type === "key" || event.type === "paste") early.push(event);
	});
	watchdog.start();
	try {
		await driver.start();
	} catch (error) {
		offEarly();
		watchdog.stop();
		throw error;
	}
	if (options.title) driver.setTitle(options.title);
	// The repository's `tui` debug tool names a socket here. Imported lazily: hosts without it load none of the server.
	const debugPath = Bun.env.OMP_TUI_DEBUG;
	const debug = debugPath ? new (await import("./debug/server")).DebugServer(debugPath) : undefined;

	// A signal can release the driver while startup is awaiting the probes.
	// Do not reopen a surface after that release (or report a second fatal error).
	if (stopped) {
		offEarly();
		throw markExpectedCleanupError(new Error("terminal stopped during startup"));
	}

	const frameListeners = new Set<(frame: PresentedFrame) => void>();
	if (options.clear) driver.resetDisplay();
	const termRenderer = (): Renderer => {
		let mouse: MouseTracking = "off";
		options.beforeTerminalRenderer?.();
		const presenting = tapFrames(driver, frame => {
			for (const listener of frameListeners) listener(frame);
		});
		const backend = new TermBackend({
			surface: options.surface,
			driver: debug ? debug.tap(presenting) : presenting,
			theme: options.theme,
			images: driverImages(driver.images, () => driver.capabilities),
			replayHistoryMarks: () => replaysPromptMarks(driver.identity),
			...(options.separator ? { separator: options.separator } : {}),
			...(options.frameInterval === undefined ? {} : { frameInterval: options.frameInterval }),
			...(options.hyperlinks ? { hyperlinks: options.hyperlinks } : {}),
			...(options.textSizing ? { textSizing: options.textSizing } : {}),
			...(options.clock ? { clock: options.clock } : {}),
			...(options.spinnerInterval === undefined ? {} : { spinnerInterval: options.spinnerInterval }),
			...(options.reduceMotion ? { reduceMotion: options.reduceMotion } : {}),
			...(options.screen ? { screen: options.screen } : {}),
			...(options.isPrompt ? { isPrompt: options.isPrompt } : {}),
			...(options.copySelection ? { copySelection: options.copySelection } : {}),
			...(options.copyOnSelect ? { copyOnSelect: options.copyOnSelect } : {}),
			...(options.wheelLines ? { wheelLines: options.wheelLines } : {}),
			...(options.scrollbar ? { scrollbar: options.scrollbar } : {}),
			...(options.exitTranscript ? { exitTranscript: options.exitTranscript } : {}),
			...(options.onKey ? { onKey: options.onKey } : {}),
			...(options.intercept ? { intercept: options.intercept } : {}),
		});
		debug?.start({
			surface: options.surface,
			driver,
			theme: options.theme,
			environment: backend.environment,
			stop: () => host.stop(),
		});
		haltRenderer = () => {
			debug?.stop();
			backend.stop();
		};
		backend.start();
		return {
			retired: node => backend.retired(node),
			contentInHistory: node => backend.contentInHistory(node),
			replayHistory: options => backend.replayHistory(options),
			dispatch: event => backend.dispatch(event),
			requestFrame: () => backend.requestRender(),
			presentNow: () => backend.presentPending(),
			setMouse(tracking) {
				mouse = tracking;
				driver.setMouse(tracking, options.screen?.() === "fullscreen");
				if (tracking === "off") backend.clearHover();
			},
			scroll: by => backend.scroll(by),
			openSearch: () => backend.openSearch(),
			copySelection: () => backend.copySelection(),
			extendSelection: motion => backend.extendSelection(motion),
			releasePaintCaches: () => backend.releasePaintCaches(),
			async suspend(run) {
				backend.renderNow();
				backend.stop();
				await driver.stop();
				backend.releasePaintCaches();
				try {
					return await run();
				} finally {
					await driver.start();
					// A fullscreen session that never wrote history has nothing to redraw on the normal
					// screen (a reset would clear it at exit): its next frame paints the alternate screen whole.
					const fullscreen = options.screen?.() === "fullscreen";
					if (fullscreen) driver.setMouse(mouse, true);
					if (!fullscreen || backend.wroteHistory) driver.resetDisplay();
					backend.start();
				}
			},
			stop() {
				// Graceful shutdown: the whole transcript goes into terminal history before the terminal is handed back.
				try {
					backend.flush();
				} finally {
					backend.stop();
				}
			},
		};
	};

	const renderer = termRenderer();
	const host: Host = {
		driver,
		retired: node => renderer.retired(node),
		contentInHistory: node => renderer.contentInHistory(node),
		replayHistory: options => renderer.replayHistory(options),
		dispatch: event => renderer.dispatch(event),
		suspend: run => renderer.suspend(run),
		requestFrame: () => renderer.requestFrame(),
		presentNow: () => renderer.presentNow(),
		onFrame(listener) {
			frameListeners.add(listener);
			return () => frameListeners.delete(listener);
		},
		setMouse: tracking => renderer.setMouse(tracking),
		scroll: by => renderer.scroll(by),
		openSearch: () => renderer.openSearch(),
		copySelection: () => renderer.copySelection(),
		extendSelection: motion => renderer.extendSelection(motion),
		async stop() {
			if (stopped) return driver.stop();
			stopped = true;
			watchdog.stop();
			debug?.stop();
			try {
				renderer.stop();
			} finally {
				await driver.stop();
				renderer.releasePaintCaches();
			}
		},
	};
	offEarly();
	for (const event of early) if (!options.intercept?.(event)) renderer.dispatch(event);
	return host;
}
