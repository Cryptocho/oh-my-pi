import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { TodoItem } from "../../tools/details/todo";
import type { BashExecutionMessage, CustomMessage, PythonExecutionMessage } from "../../session/transcript/messages";
import type { NotificationRule } from "../../session/transcript/ttsr-notification";

/**
 * The plain-rows escape hatch: anything that draws rows at a width. The host draws it as a
 * `canvas` node (a `rows` node in Tern). Rows wider than `width` are cut to it.
 */
export interface ExtensionRows {
	/** Rows at `width` (ANSI styling allowed). */
	render(width: number): readonly string[];
	/** In the transcript: pack against neighbouring compact blocks while this returns true. */
	isTranscriptBlockCompact?(): boolean;
	/** In a `ctx.ui.custom` view: raw terminal input of each key and paste the view receives. */
	handleInput?(data: string): void;
	/** Called once when the host drops the view (a closed overlay, a replaced widget). */
	dispose?(): void;
}

/**
 * What extension renderers and custom UI return: pi-tui nodes (JSX via `@oh-my-pi/pi-tui`, node
 * objects, strings, arrays, accessors) or an {@link ExtensionRows} object.
 */
export type ExtensionRender = JSXNode | ExtensionRows;

/**
 * The theme extensions receive: pi-tui's theme (`fg`, `bg`, `style`, `symbols`, …) plus the text
 * attribute helpers row renderers used with pi-tui's theme.
 */
export interface ExtensionTheme extends Theme {
	bold(text: string): string;
	italic(text: string): string;
	underline(text: string): string;
	strikethrough(text: string): string;
	inverse(text: string): string;
}

/** What UI factories receive in place of the old pi-tui `TUI`. */
export interface ExtensionUiHost {
	/**
	 * Draw the view's rows again. Nodes repaint on their own when the signals they read change;
	 * an {@link ExtensionRows} object repaints only when its host calls `render` again.
	 */
	requestRender(): void;
	/** The terminal's size in cells (reactive when read inside nodes). */
	size(): { readonly columns: number; readonly rows: number };
	/**
	 * Hand the terminal to `run` (an external editor, a pager) and take it back once it settles;
	 * resolves with what `run` resolves.
	 */
	suspend<R>(run: () => Promise<R>): Promise<R>;
}

/** Builds a widget, header or footer view. */
export type ExtensionUiFactory = (ui: ExtensionUiHost, theme: ExtensionTheme) => ExtensionRender;

/** Widget content: lines of text (ANSI allowed), a view factory, or `undefined` to remove the widget. */
export type ExtensionWidgetContent = readonly string[] | ExtensionUiFactory | undefined;

/**
 * One block in the session transcript. Later omp versions may add block types.
 *
 * - `toolCall`: a model tool call, `id` its `toolCallId`. `result` arrives with the call's first
 *   result frame; `isPartial` stays true while the call still streams progress, except on a plain
 *   terminal for a backgrounded `bash` job, whose card draws each frame as a final result.
 * - `message`: a session message drawn as its own block, `id` the decimal `message.timestamp`
 *   (shared by messages recorded in the same millisecond).
 *   `custom` messages with `customType` `"advisor"`, `"skill-prompt"`,
 *   `"async-result"`, `"async-notify"` or `"launch-completion"`, and `!`/`$` runs
 *   (`bashExecution`, `pythonExecution`). A `!`/`$` run still going has a provisional message and id;
 *   it is asked again with the recorded message once the session records the run.
 * - `event`: a TTSR rule hit or an incomplete-todo reminder. These exist only in the session that
 *   raised them; `id` is unique per process.
 *
 * Read-only, and not a copy: `args`, `result`'s `content` and `details`, `message` and `event`
 * are the live objects omp draws the block from, often the session's own message data. Never
 * mutate them: the change would reach the block and possibly the session.
 */
export type TranscriptBlock =
	| {
			readonly type: "toolCall";
			readonly id: string;
			readonly toolName: string;
			readonly args: unknown;
			readonly result?: { readonly content: readonly unknown[]; readonly details?: unknown };
			readonly isError: boolean;
			readonly isPartial: boolean;
	  }
	| {
			readonly type: "message";
			readonly id: string;
			readonly message: CustomMessage | BashExecutionMessage | PythonExecutionMessage;
	  }
	| {
			readonly type: "event";
			readonly id: string;
			readonly event: TranscriptEvent;
	  };

/** The session event represented by an `event` {@link TranscriptBlock}. */
export type TranscriptEvent =
	| { readonly type: "ttsr_triggered"; readonly rules: readonly NotificationRule[] }
	| {
			readonly type: "todo_reminder";
			readonly todos: readonly TodoItem[];
			readonly attempt: number;
			readonly maxAttempts: number;
	  };
