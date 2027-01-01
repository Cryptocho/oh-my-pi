/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The transcript: the main region's blocks, in order.
 *
 * Each block is one owned node (see {@link ViewList}). Settling a block
 * tells the renderer it may move its final rows into scrollback, where they
 * can no longer change. Changing or removing a block whose rows already reached
 * scrollback needs a history replay, which {@link Transcript.redraw} and
 * {@link Transcript.truncate} run once per batch.
 *
 * A settled block whose content still has work in flight that changes its
 * rows ({@link holdSettle}: a figure whose raster has not landed) stays
 * live until that work ends, so scrollback gets its final rows.
 *
 * Compact blocks (one-row notices, markers) pack against compact neighbours:
 * the terminal draws no blank row between them.
 */
import {
	type Accessor,
	batch,
	computed,
	createContext,
	effect,
	getOwner,
	type JSXNode,
	onCleanup,
	type Owner,
	provide,
	runWithOwner,
	type Signal,
	settle,
	signal,
	type UiHandlers,
	type UiNode,
	untrack,
	useContext,
} from "@oh-my-pi/pi-tui";
import { holdsImage } from "@oh-my-pi/pi-tui/driver/images/anchor";
import type { ReplayOptions } from "@oh-my-pi/pi-tui/term/backend";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { mountNode, type ViewEntry, ViewList } from "./views";

const replayIdentity = Symbol("transcript.replayIdentity");

/** A repair reorders borrowed rows into the authoritative replay; the park still owns them until commit. */
interface BlockRepair {
	readonly candidates: Map<string, Set<TranscriptBlock>>;
	readonly borrowed: Set<TranscriptBlock>;
	readonly finalizers: Map<TranscriptBlock, { finish: () => void; cancel?: () => void }>;
}

/** A block in the transcript. */
export interface TranscriptBlock extends ViewEntry {
	/** Candidate identities for an authoritative focus replay. Presenters validate content separately. */
	[replayIdentity]?: () => string | readonly string[] | undefined;
	/** A real user prompt for transcript navigation, not a synthetic message. */
	readonly prompt?: true;
	/** Whether the block currently draws as compact rows (reactive). */
	readonly compact: Accessor<boolean>;
	/** The block draws its own blank row below it: no separator follows it. */
	readonly spacedBelow: boolean;
	/** The block heads the transcript (see {@link BlockOptions.head}). */
	readonly head: boolean;
}

/**
 * Whether `node` draws something: a layout `col`/`row` only through a child that does. Selectors
 * over transcript turns (`/rewind`) step over a turn whose blocks draw nothing, such as the empty
 * reply a user interrupt leaves.
 */
export function showsAnything(node: UiNode): boolean {
	if (node.kind !== "col" && node.kind !== "row") return true;
	return node.children().some(showsAnything);
}

/** Options of {@link Transcript.append}. */
export interface BlockOptions {
	readonly prompt?: boolean;
	/** Pack against compact neighbours (may change over time). */
	readonly compact?: Accessor<boolean>;
	/**
	 * The block draws its own blank rows (the welcome card): they are kept, and the terminal adds no
	 * separator below it. Other blocks have blank edge rows trimmed.
	 */
	readonly spacedBelow?: boolean;
	/**
	 * The block heads the transcript and is not a session message (the welcome card, the header
	 * lines under it): a rebuild's {@link Transcript.commit} keeps it on top instead of dropping it.
	 */
	readonly head?: boolean;
}

/** What the transcript needs from the running host. */
export interface TranscriptHost {
	/** Whether `node` has rows in terminal scrollback. */
	retired(node: UiNode): boolean;
	/** Whether the terminal acknowledged rows of `node`'s own content in scrollback, not only its separator. */
	contentInHistory(node: UiNode): boolean;
	/** Rebuild terminal scrollback from the current main region. */
	replayHistory(options?: ReplayOptions): void;
}

const NOT_COMPACT: Accessor<boolean> = () => false;

/** Registers a settle hold with the block being built. */
const SettleHolds = createContext<((pending: Accessor<boolean>) => void) | undefined>(undefined, "omp.settleHolds");

/**
 * Keep the transcript block being built live while `pending` is true, even
 * once it is settled: work that still changes its rows (a figure's raster)
 * must land before the block's rows go to scrollback. The hold ends with
 * the calling scope; outside a transcript block it does nothing.
 */
export function holdSettle(pending: Accessor<boolean>): void {
	useContext(SettleHolds)?.(pending);
}

/** A mounted block's settle holds and the scope that owns it. */
interface BlockHolds {
	readonly owner: Owner | null;
	readonly pending: Signal<readonly Accessor<boolean>[]>;
	/** {@link Transcript.settle} was asked. */
	requested: boolean;
}

/** See the module docs. */
export class Transcript {
	/** The blocks drawn. */
	readonly #shown = new ViewList<TranscriptBlock>();
	/** Where edits go: the shown list, or a staged one while a rebuild builds off-screen. */
	readonly #target = signal(this.#shown);
	readonly #byNode = new WeakMap<UiNode, TranscriptBlock>();
	readonly #holds = new WeakMap<UiNode, BlockHolds>();
	/** Blocks a {@link commit} put aside: mounted, off-screen until {@link unpark} or {@link dropParked}. */
	readonly #parked = new ViewList<TranscriptBlock>();
	readonly #cover = signal(false);
	#repair: BlockRepair | undefined;
	#host: TranscriptHost | undefined;
	#insertionPoint: TranscriptBlock | undefined;

	/**
	 * An action no node inside a block handled (`subagents.focus=<id>` from a task card's agent row,
	 * a fleet button's `tray.stop`), with its value (`act=value` arrives as both).
	 */
	onAction: ((act: string, value: string | undefined) => void) | undefined;

	/** Blocks in order (reactive); while {@link stage}d, the staged ones. */
	readonly blocks: Accessor<readonly TranscriptBlock[]> = () => this.#target().entries();

	/** The committed blocks (reactive); consumers acting on the visible view never index an off-screen replay. */
	readonly shownBlocks = this.#shown.entries;

	/** The blocks' nodes, as the terminal draws them (reactive). */
	readonly nodes: Accessor<readonly UiNode[]> = this.#shown.nodes;

	get #blocks(): ViewList<TranscriptBlock> {
		return this.#target.peek();
	}

	/** Whether a rebuild is staged ({@link stage}). */
	get staged(): boolean {
		return this.#target.peek() !== this.#shown;
	}

	/**
	 * Build the next transcript off-screen: until {@link commit} or {@link abort}, every edit goes
	 * to an empty staged list while the shown blocks keep drawing.
	 */
	stage(): void {
		if (!this.staged) this.#target.set(new ViewList<TranscriptBlock>(this.#releaseStaged));
	}

	/** A removed/aborted stage entry that was borrowed remains owned by the parked document. */
	readonly #releaseStaged = (block: TranscriptBlock): void => {
		const repair = this.#repair;
		repair?.finalizers.get(block)?.cancel?.();
		repair?.finalizers.delete(block);
		if (!repair?.borrowed.delete(block)) block.dispose();
	};

	/** Stage an authoritative replay, allowing its presenters to borrow unchanged rows from the parked document. */
	stageRepair(): void {
		this.stage();
		const candidates = new Map<string, Set<TranscriptBlock>>();
		for (const block of this.#parked.peek()) {
			const keys = block[replayIdentity]?.();
			if (keys === undefined || block.node.disposed) continue;
			for (const key of typeof keys === "string" ? [keys] : keys) {
				let bucket = candidates.get(key);
				if (!bucket) candidates.set(key, (bucket = new Set()));
				bucket.add(block);
			}
		}
		this.#repair = { candidates, borrowed: new Set(), finalizers: new Map() };
	}

	/** Whether the current replay may reuse parked blocks rather than remounting them. */
	get repairing(): boolean {
		return this.#repair !== undefined;
	}

	/** Register a presenter's stable candidate key(s); the late read follows call ID rewrites and streamed completions. */
	remember(block: TranscriptBlock, keys: () => string | readonly string[] | undefined): void {
		block[replayIdentity] = keys;
	}

	/** Append the first unclaimed parked block whose identity and presentation match this replayed row. */
	reuse(key: string, accepts: (block: TranscriptBlock) => boolean): TranscriptBlock | undefined {
		const repair = this.#repair;
		const candidates = repair?.candidates.get(key);
		if (!repair || !candidates) return undefined;
		for (const block of candidates) {
			if (repair.borrowed.has(block) || block.node.disposed || !accepts(block)) continue;
			candidates.delete(block);
			repair.borrowed.add(block);
			this.#blocks.push(block);
			return block;
		}
		return undefined;
	}

	/** Apply derived state gathered across a repair only if the staged block actually commits. */
	onRepairCommit(block: TranscriptBlock, finish: () => void, cancel?: () => void): void {
		this.#repair?.finalizers.set(block, { finish, cancel });
	}

	/**
	 * Show the staged blocks in place of the shown ones, which are disposed (`preserve`: kept,
	 * after the staged ones; `parkExcept`: keep all but the supplied transient blocks for {@link unpark}, in place of any parked
	 * before). Head blocks ({@link BlockOptions.head}) stay above the staged ones. Scrollback is
	 * rebuilt when `history` asks or a removed block had rows there.
	 */
	commit(options?: { preserve?: boolean; parkExcept?: ReadonlySet<TranscriptBlock>; history?: boolean }): void {
		const staged = this.#target.peek();
		if (staged === this.#shown) return;
		batch(() => {
			const built = staged.take();
			this.#target.set(this.#shown);
			if (this.#repair) {
				const { borrowed, finalizers } = this.#repair;
				this.#repair = undefined;
				this.#cover.set(false);
				for (const block of this.#parked.take()) {
					if (!borrowed.has(block)) block.dispose();
				}

				for (const { finish } of finalizers.values()) finish();
			}
			const retired = this.#swap(built, options?.preserve ? "keep" : (options?.parkExcept ?? "dispose"));
			if (options?.history || retired) this.#host?.replayHistory();
		});
	}

	/**
	 * Show the parked blocks and any staged suffix in place of the shown ones (head blocks stay
	 * on top), which are disposed. `history` as for {@link commit}.
	 */
	unpark(options?: { history?: boolean }): void {
		batch(() => {
			const parked = this.#parked.take();
			this.#cover.set(false);
			// A focus catch-up stages only the new suffix. Keep the inline document covered until both are ready.
			const tail = this.staged ? this.#blocks.take() : [];
			this.#target.set(this.#shown);

			const retired = this.#swap(parked, "dispose", tail);
			if (options?.history || retired) this.#host?.replayHistory();
		});
	}

	/** Dispose the parked blocks. */
	dropParked(): void {
		this.#cover.set(false);
		if (this.#repair) {
			// A settings/session reset during a yielded repair: its staged rows now belong only to that stage.
			for (const block of this.#parked.take()) if (!this.#repair.borrowed.has(block)) block.dispose();
			this.#repair.borrowed.clear();
			this.#repair.candidates.clear();
		} else this.#parked.clear();
	}

	/**
	 * Show `blocks` under the head blocks in one write, in place of the shown non-head blocks,
	 * which are disposed, kept below `blocks`, or parked. Returns whether a block that left had
	 * rows in scrollback.
	 */
	#swap(
		blocks: readonly TranscriptBlock[],
		previousGo: "dispose" | "keep" | ReadonlySet<TranscriptBlock>,
		tail: readonly TranscriptBlock[] = [],
	): boolean {
		const shown = this.#shown.take();
		const head = shown.filter(block => block.head);
		const previous = shown.filter(block => !block.head);
		// Asked before the blocks that leave are disposed.
		const retired = previousGo !== "keep" && previous.some(block => this.retired(block));
		this.#shown.push(...head, ...blocks, ...tail, ...(previousGo === "keep" ? previous : []));
		if (previousGo === "dispose") for (const block of previous) block.dispose();
		else if (previousGo !== "keep") {
			this.dropParked();
			this.#cover.set(true);
			for (const block of previous) {
				if (previousGo.has(block)) block.dispose();
				else this.#parked.push(block);
			}
		}
		return retired;
	}

	/** Drop the staged blocks; the shown ones stay. */
	abort(): void {
		const staged = this.#target.peek();
		if (staged === this.#shown) return;
		this.#target.set(this.#shown);
		staged.clear();
		this.#repair = undefined;
	}

	/** Attach the running host (scrollback queries and replays). */
	attach(host: TranscriptHost | undefined): void {
		this.#host = host;
	}

	get length(): number {
		return this.#blocks.length;
	}

	/** Look up one block without retaining a snapshot (for prompt reactions during replay). */
	at(index: number): TranscriptBlock | undefined {
		return this.#blocks.at(index);
	}

	/** Mount a block at the end (before the insertion point while one is set); `factory` must build exactly one node. */
	append(factory: () => JSXNode, options?: BlockOptions): TranscriptBlock {
		if (this.#insertionPoint) return this.insertBefore(this.#insertionPoint, factory, options);
		const block = this.#mount(factory, options);
		this.#blocks.push(block);
		return block;
	}

	/**
	 * Make {@link append} insert before `anchor` until cleared (`undefined`): a rebuild replays
	 * history above blocks that stay live under it.
	 */
	setInsertionPoint(anchor: TranscriptBlock | undefined): void {
		this.#insertionPoint = anchor;
	}

	/**
	 * Remove every block but `keep`, in one pass; scrollback is rebuilt once when any removed
	 * block had rows there.
	 */
	retain(keep: ReadonlySet<TranscriptBlock>): void {
		// Asked before the removed blocks are disposed.
		const retired = this.#blocks.peek().some(block => !keep.has(block) && this.retired(block));

		this.#blocks.retain(block => keep.has(block));
		if (retired) this.#host?.replayHistory({ preserveDock: true });
	}

	/** Mount a block before `anchor` (at the end when it is gone). */
	insertBefore(anchor: TranscriptBlock, factory: () => JSXNode, options?: BlockOptions): TranscriptBlock {
		const block = this.#mount(factory, options);

		this.#blocks.insertBefore(anchor, block);
		return block;
	}

	/** The block owning `node`, if any. */
	blockOf(node: UiNode): TranscriptBlock | undefined {
		return this.#byNode.get(node);
	}

	/** Mark `block` final, once no {@link holdSettle} of its content is pending. */
	settle(block: TranscriptBlock): void {
		const holds = this.#holds.get(block.node);
		if (!holds || block.node.disposed) {
			settle(block.node);
			return;
		}
		if (holds.requested) return;
		holds.requested = true;
		// Content built on demand (a reply's figures once it stops streaming) registers its holds now,
		// not when the next frame paints the block.
		untrack(() => buildTree(block.node));
		runWithOwner(holds.owner, () =>
			effect(() => {
				if (!holds.pending().some(pending => pending())) untrack(() => settle(block.node));
			}),
		);
	}

	/** Whether `block` has rows in terminal scrollback. */
	retired(block: TranscriptBlock): boolean {
		return this.#host?.retired(block.node) ?? false;
	}

	/** Whether the terminal acknowledged rows of `block`'s own content in scrollback, not only its separator. */
	contentInHistory(block: TranscriptBlock): boolean {
		return this.#host?.contentInHistory(block.node) ?? false;
	}

	/** Remove `block`; scrollback is rebuilt when it had rows there. */
	remove(block: TranscriptBlock): void {
		if (this.staged && this.#blocks.remove(block)) return;
		const retired = this.retired(block);
		// A shown block may go while a rebuild is staged (a notice, a displaced card).

		const removed = (this.staged && this.#parked.remove(block)) || this.#shown.remove(block);
		if (removed && retired) this.#host?.replayHistory();
	}

	/**
	 * Remove `block` and every block after it. Scrollback is rebuilt when any
	 * of them had rows there; `replay: false` reports that instead (returns
	 * false) so the caller can choose a full rebuild.
	 */
	truncate(block: TranscriptBlock, options?: { replay?: boolean }): boolean {
		const index = this.#blocks.peek().indexOf(block);
		if (index < 0) return true;
		const retired = this.#blocks
			.peek()
			.slice(index)
			.some(entry => this.retired(entry));
		if (retired && options?.replay === false) return false;

		this.#blocks.truncate(index);
		if (retired) this.#host?.replayHistory();
		return true;
	}

	/**
	 * Run `redraw` over `blocks` (it returns whether the block's display
	 * changed). Live blocks repaint by themselves; changed blocks with rows in
	 * scrollback rebuild it once for the batch.
	 */
	redraw(blocks: Iterable<TranscriptBlock>, redraw: (block: TranscriptBlock) => boolean): void {
		let replay = false;
		for (const block of blocks) if (redraw(block) && this.retired(block)) replay = true;
		if (replay) this.#host?.replayHistory();
	}

	/** Remove every block; `history` also clears terminal scrollback (session switch, `/clear`). */
	clear(options?: { history?: boolean }): void {
		this.abort();

		this.#blocks.clear();

		if (options?.history) this.#host?.replayHistory();
	}

	/** Blank rows the terminal draws between two non-empty blocks: none inside a compact run or under a self-spaced block. */
	readonly separator = (above: UiNode, below: UiNode): number => {
		// A self-spaced block's own blank row stands in for the separator while it is on screen; once
		// it went into scrollback the next block takes its separator too (the old header's retirement).
		if (this.#byNode.get(above)?.spacedBelow) return this.#host?.retired(above) ? 1 : 0;
		return this.#compact(above) && this.#compact(below) ? 0 : 1;
	};

	/** Whether the inline document is parked underneath another transcript (reactive). */
	readonly parked: Accessor<boolean> = this.#cover;

	/** Route `select`s and actions nothing under `node` handled to the transcript's handlers. */
	#fallback(node: UiNode): void {
		const handlers = node.handlers as UiHandlers;
		handlers.onAction ??= (act, event) => this.onAction?.(act, event.value);
	}

	#compact(node: UiNode): boolean {
		return this.#byNode.get(node)?.compact() ?? false;
	}

	#mount(factory: () => JSXNode, options: BlockOptions | undefined): TranscriptBlock {
		let holds: BlockHolds | undefined;
		const hold = (pending: Accessor<boolean>): void => {
			holds!.pending.update(list => [...list, pending]);
			onCleanup(() => holds!.pending.update(list => list.filter(other => other !== pending)));
		};
		const build = (): JSXNode => {
			holds = { owner: getOwner(), pending: signal<readonly Accessor<boolean>[]>([]), requested: false };
			return provide(SettleHolds, hold, factory);
		};
		// A self-spaced block keeps its blank rows; any other has them trimmed (the separator spaces it).
		const entry = options?.spacedBelow
			? mountNode(build, "A transcript block")
			: mountNode(() => <col role="omp.block">{build()}</col>, "A transcript block");
		this.#holds.set(entry.node, holds!);
		this.#fallback(entry.node);
		const compact = options?.compact;
		const block: TranscriptBlock = {
			...entry,
			compact: compact ? runWithOwner(holds!.owner, () => computed(() => compact())) : NOT_COMPACT,
			spacedBelow: options?.spacedBelow === true,
			head: options?.head === true,
			...(options?.prompt ? { prompt: true } : {}),
		};
		this.#byNode.set(entry.node, block);
		return block;
	}
}

/** Resolve every child list under `node` (disposed nodes have none). */
function buildTree(node: UiNode): void {
	if (node.disposed) return;
	for (const child of node.children()) buildTree(child);
}

/** SGR that fills a cell without text: a background color, or inverse video. */
const FILLED_ROW = /\x1b\[(?:[0-9:]*;)*(?:48[;:]|7[;m])/;

/**
 * A row with nothing on it: no text, no fill (the padding rows of a bubble or an inverse notice box
 * are not blank) and no image.
 */
function blankRow(row: string): boolean {
	return stripEscapes(row).trim() === "" && !FILLED_ROW.test(row) && !holdsImage(row);
}

/**
 * A block as the terminal transcript draws it: its blank edge rows dropped (the separator stands
 * between blocks) and bare `text`/`md` set one cell in, like the transcript's prose.
 */
function paintBlock(node: UiNode, cx: PaintContext): Block {
	const child = node.children()[0];
	if (!child) return { rows: [] };
	const bare =
		(child.kind === "text" || child.kind === "md") && (child.props() as { role?: string }).role === undefined;
	const painted = bare
		? (() => {
				const inner = cx.paint(child, Math.max(1, cx.width - 2), cx.height);
				return { ...inner, rows: inner.rows.map(row => ` ${row}`) };
			})()
		: cx.paint(child, cx.width, cx.height);
	const rows = painted.rows;
	let start = 0;
	let end = rows.length;
	while (start < end && blankRow(rows[start]!)) start++;
	while (end > start && blankRow(rows[end - 1]!)) end--;
	if (start === 0 && end === rows.length && !bare) return painted;
	const shift = bare ? 1 : 0;
	return {
		rows: rows.slice(start, end),
		...(painted.cursor ? { cursor: { row: painted.cursor.row - start, col: painted.cursor.col + shift } } : {}),
		...(painted.hits
			? { hits: painted.hits.map(hit => ({ ...hit, row: hit.row - start, col: hit.col + shift })) }
			: {}),
		...(painted.stable !== undefined ? { stable: Math.max(0, painted.stable - start) } : {}),
	};
}

defineRolePainter("col", "omp.block", paintBlock);
