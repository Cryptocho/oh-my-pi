/**
 * The dock: live chrome under the transcript, as named slots.
 *
 * Transient rows stack above the composer, with draft attachments above the
 * status row so the working row stays in place as cards come and go.
 */
import { type Accessor, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { Slot } from "./views";

/** Every dock position. */
export type DockSlot =
	/** `!`/`$` runs started while the agent streams, until they move into the transcript. */
	| "pendingShell"
	| "pendingMessages"
	| "todo"
	| "subagents"
	/** A /btw question or its BTW history report. */
	| "btw"
	/** A docked command report; Esc clears it. */
	| "report"
	| "omfg"
	| "cleanse"
	| "errorBanner"
	| "modelCycle"
	| "deferredCommand"
	/** Judge batches and downloads, above the working row. */
	| "progress"
	/** The ask waiting for answers, over the working row and the composer. */
	| "ask"
	/** Working loader / transient status row. */
	| "status"
	/** The main session's background jobs, one live line each, under the working row. */
	| "jobs"
	| "attachments"
	| "editorGap"
	| "widgetsAbove"
	/** The tool-approval prompt: no dock position of its own, the composer's column leads with it. */
	| "approval"
	/** The composer: editor, its chrome and the status line. */
	| "composer"
	| "widgetsBelow";

/** Terminal order, top to bottom. */
export const TERMINAL_DOCK: readonly DockSlot[] = [
	"pendingShell",
	"pendingMessages",
	"todo",
	"subagents",
	"btw",
	"report",
	"omfg",
	"cleanse",
	"errorBanner",
	"modelCycle",
	"deferredCommand",
	"progress",
	"ask",
	"attachments",
	"status",
	"jobs",
	"editorGap",
	"widgetsAbove",
	"composer",
	"widgetsBelow",
];

/**
 * Slots drawn over the live transcript in a plain terminal. The live rows they
 * push off the top are neither on screen nor in history until the slot
 * empties, so only blocks the user opens and dismisses belong here, not an ask
 * answered by reading the transcript above it.
 */
export const COVERING: readonly DockSlot[] = ["report"];

/** The dock's slots. */
export class Dock {
	readonly #slots = new Map<DockSlot, Slot>();
	/**
	 * Whether a plain terminal's dock, once at the screen bottom, keeps its rows while the content
	 * above it shrinks (`SurfaceTemplate.holdDock`). The frame holds it while work runs, so the composer
	 * stays put under streaming output; idle, it rises under the transcript instead of leaving a gap.
	 */
	held: Accessor<boolean> = () => true;

	/** The slot at `name`. */
	slot(name: DockSlot): Slot {
		let slot = this.#slots.get(name);
		if (!slot) {
			slot = new Slot();
			this.#slots.set(name, slot);
		}
		return slot;
	}

	/** The terminal dock as a region template: {@link TERMINAL_DOCK}, the {@link COVERING} slots drawn over the transcript. */
	terminalViews(): JSXNode {
		return TERMINAL_DOCK.map(name =>
			COVERING.includes(name)
				? jsx("col", { role: "omp.dock.covering", children: this.slot(name).view }, name)
				: this.slot(name).view,
		);
	}
}
