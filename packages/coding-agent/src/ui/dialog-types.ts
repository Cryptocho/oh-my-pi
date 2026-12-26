import type { HtmlFormResult } from "../tools/html-form/data";

/** A form dialog submission, with timeout state when the host supplies one. */
export interface FormDialogResult extends HtmlFormResult {
	timedOut?: boolean;
}

/** How a form dialog ended without submission. */
export type FormDialogDismissal = "decline" | "cancel";

/** Common options accepted by interactive, RPC, ACP, and MCP form dialogs. */
export interface UIDialogOptions {
	signal?: AbortSignal;
	timeout?: number;
	/** Invoked when the UI times out while waiting for a selection/input. */
	onTimeout?: () => void;
	/** Invoked when the UI-managed timeout countdown starts. */
	onTimeoutStart?: () => void;
	/** Invoked when user input resets a UI-managed timeout countdown. */
	onTimeoutReset?: () => void;
	/** Invoked when `signal` closes the form before a submit, with the changed answers. */
	onAbandon?: (given: FormDialogResult) => void;
	/** Host hint to mask entered characters in input dialogs. */
	secret?: boolean;
	/** Initial cursor position for select dialogs (0-indexed). */
	initialIndex?: number;
	/** Render an outlined list for select dialogs. */
	outline?: boolean;
	/** Invoked when user presses left arrow in select dialogs. */
	onLeft?: () => void;
	/** Invoked when user presses right arrow in select dialogs. */
	onRight?: () => void;
	/** Invoked when user presses the external editor shortcut in select dialogs. */
	onExternalEditor?: () => void;
	/** Optional footer hint text rendered by interactive selector. */
	helpText?: string;
	/** Render a leading radio/checkbox marker before each markable option. */
	selectionMarker?: "radio" | "checkbox";
	/** For checkbox selection: option indices currently checked. */
	checkedIndices?: readonly number[];
	/** Number of leading options that receive a selection marker. */
	markableCount?: number;
	/** Allow image pastes in rich ask-dialog custom-answer prompts and form answers. */
	acceptImages?: boolean;
	/** The prompt asks for permission rather than a plain answer. */
	approval?: boolean;
	/** The tool call the prompt gates. */
	toolCallId?: string;
	/** The eval or `bash` call that dispatched the gated call, when there is one. */
	parentToolCallId?: string;
}
