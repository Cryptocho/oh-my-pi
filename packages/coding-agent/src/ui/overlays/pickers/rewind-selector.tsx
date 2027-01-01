/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Rewind (`/rewind`): pick the turn of the current branch to continue from.
 *
 * Every user prompt and assistant reply of the branch is a rewind point; the
 * outline rests on one (↑/↓ step, ←/→ jump between user turns, ⏎ rewinds).
 * A turn with sibling branches lets ←/→ slide between those branches' columns
 * only (↑ off a column's top returns to the current path above the fork).
 * `f` opens a word filter (whole Latin words, substrings in other scripts);
 * stepping then visits only matching turns.
 *
 * A long branch starts on its tail: `a`, a filter query, or stepping above
 * the oldest turn held loads the rest.
 *
 * The node is the bar (`omp.rewind.bar`): the counter, the filter field, the
 * key hints and the Cancel / Rewind buttons. A terminal fills the screen
 * with the branch above it, drawn by the transcript's own blocks (prompt
 * bubbles, replies, tool cards; ^O expands them) with the outlined turn boxed.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type Accessor, batch, computed, effect, type JSXNode, type KeyEvent, signal, untrack } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

import type { BranchVariantPath, RewindOpen } from "../../../modes/view-model/overlays/rewind-selector";
import {
	recentTranscriptEntries,
	type SessionMessageEntryLike,
	type TranscriptEntryLike,
} from "../../../session/transcript/transcript-entry";
import type { JobResultData } from "../../../session/transcript/tool-execution";
import "../../styles/pickers/rewind";
import type { RewindLookTerm } from "../../styles/pickers/rewind";
import type { LaneItem } from "../../styles/pickers/transcript-view";
import type { LineState } from "../settings/line-edit";
import type { Keybinding } from "../../../config/keybindings/app-keybindings";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import {
	appToolsExpandKeys,
	matchesAnyKey,
	matchesSelectCancel,
	selectKeyId,
} from "../../../config/keybindings/matchers";
import { actionKbd, kbdOf } from "../../keys/hints";
import { showsAnything } from "../../shell";
import { applyEdit } from "../panels/common";
import { keyTitle } from "../../styles/panels/common";
import { TurnViews } from "./transcript-turns";
import { filterPatterns, handleTurnFilterKey, restOnMatch, stepShown, type TurnFilterHandlers } from "./turn-filter";
import { ActionButton } from "../panels/common";

export interface RewindSelectorProps extends RewindOpen {
	readonly entries: readonly TranscriptEntryLike[];
	/** The last frames of jobs that settled after their calls returned, by call id (`jobResults`). */
	readonly jobResults?: ReadonlyMap<string, JobResultData>;
	/** Alternate branches diverging at a turn (by the id of the entry that opened it). */
	siblingPaths?(turnId: string): readonly BranchVariantPath[];
	/** How many branches end under entry `entryId` (its subtree's leaves): fork column heads count them. */
	branchCount?(entryId: string): number;
	/** Screen rows, for a terminal layer that allots the screen no height. */
	readonly terminalRows?: Accessor<number>;
	/** Rewind to `entryId`. */
	onSelect(entryId: string): void;
	onCancel(): void;
}

/** A rewind point: a user prompt or an assistant reply (with its tool results). */
export interface RewindTarget {
	readonly entryId: string;
	/** The entry that opened the turn: sibling branches diverge there. */
	readonly turnId: string;
	readonly isUserTurn: boolean;
	/** The turn's text, as the filter searches it. */
	readonly text: string;
	/** What the turn draws: its prompt, or its reply and the reply's tool results. */
	readonly messages: readonly AgentMessage[];
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object" || !("type" in block)) continue;
		if (block.type === "text" && "text" in block && typeof block.text === "string") parts.push(block.text);
		else if (block.type === "toolCall" && "name" in block && "arguments" in block)
			parts.push(`${String(block.name)} ${Object.values(block.arguments as object).join(" ")}`);
	}
	return parts.join("\n");
}

/** An entry that is a rewind point of its own: a prompt or a reply (a tool result joins the reply before it). */
type RewindPointEntry = SessionMessageEntryLike & {
	readonly message: Extract<AgentMessage, { role: "user" | "assistant" }>;
};

function isRewindPoint(entry: TranscriptEntryLike): entry is RewindPointEntry {
	return entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant");
}

/** Whether `entries` hold a rewind point, without building the targets (a long branch has thousands). */
export function hasRewindPoint(entries: readonly TranscriptEntryLike[]): boolean {
	return entries.some(isRewindPoint);
}

/** The rewind points of `entries`: one per user prompt and per assistant reply (tool results join the reply, which rewinds onto its last result). */
function rewindTargets(entries: readonly TranscriptEntryLike[]): RewindTarget[] {
	const targets: RewindTarget[] = [];
	for (const entry of entries) {
		if (isRewindPoint(entry)) {
			const message = entry.message;
			targets.push({
				entryId: entry.id,
				turnId: entry.id,
				isUserTurn: message.role === "user",
				text: textOf(message.content),
				messages: [message],
			});
		} else if (entry.type === "message" && entry.message.role === "toolResult" && targets.length > 0) {
			// The reply's rewind point moves onto its trailing result: rewinding keeps the tool output.
			const message = entry.message;
			const last = targets.pop()!;
			targets.push({
				...last,
				entryId: entry.id,
				text: `${last.text}\n${textOf(message.content)}`,
				messages: [...last.messages, message],
			});
		}
	}
	return targets;
}

/**
 * The entries the terminal look opens on: the branch's recent tail, reaching back to the newest
 * prompt or reply when the tail holds none (a long run of `!` commands), so it opens on a point
 * to rewind to. The look draws only prompts and replies: the entries it reaches over draw nothing.
 */
function termTail(entries: readonly TranscriptEntryLike[]): readonly TranscriptEntryLike[] {
	const tail = recentTranscriptEntries(entries);
	if (tail.some(isRewindPoint)) return tail;
	const newest = entries.findLastIndex(isRewindPoint);
	return newest < 0 ? tail : entries.slice(newest);
}

/** A rewind point of a lane. */
type LaneTurn = Pick<RewindTarget, "entryId" | "turnId" | "isUserTurn">;

/** One column of rewind points: the current path or a sibling branch. */
interface TurnLane {
	readonly turns: readonly LaneTurn[];
	/** The turns as the terminal look draws them. */
	readonly targets: readonly RewindTarget[];
	/** Whether turn `index` shows anything (reactive); one that does not is stepped over. */
	shows(index: number): boolean;
	/** Lowercased text of turn `index`, as the filter searches it. */
	text(index: number): string;
	/** Whether turn `index` spans entry `entryId`. */
	holds(index: number, entryId: string): boolean;
}

/** The terminal look's lane: a turn whose blocks draw nothing (the empty reply an interrupt leaves) is stepped over. */
function termLane(targets: readonly RewindTarget[], views: TurnViews): TurnLane {
	const texts = targets.map(target => target.text.toLowerCase());
	return {
		turns: targets,
		targets,
		shows: index => {
			const target = targets[index];
			return target !== undefined && views.blocks(target.entryId, target.messages).some(showsAnything);
		},
		text: index => texts[index] ?? "",
		holds: (index, entryId) => targets[index]?.entryId === entryId || targets[index]?.turnId === entryId,
	};
}

/** A sibling branch at a fork. */
interface BranchColumn {
	readonly rootId: string;
	/** What the column's head names the branch by. */
	readonly label: string;
	readonly lane: TurnLane;
}

const NO_COLUMNS: readonly BranchColumn[] = [];

/** `selected`, or the nearest turn that shows (above first) when it shows nothing. */
function nearestShown(lane: TurnLane, selected: number): number {
	const count = lane.turns.length;
	if (selected < 0 || selected >= count) return lane.turns.findIndex((_, index) => lane.shows(index));
	if (lane.shows(selected)) return selected;
	for (let above = selected - 1; above >= 0; above--) if (lane.shows(above)) return above;
	for (let below = selected + 1; below < count; below++) if (lane.shows(below)) return below;
	return selected;
}

export function RewindSelector(props: RewindSelectorProps): JSXNode {
	const views = new TurnViews(props.jobResults);
	const laneOf = (entries: readonly TranscriptEntryLike[]): TurnLane => termLane(rewindTargets(entries), views);
	const tail = termTail(props.entries);
	/** Older history is not loaded yet. */
	const truncated = signal(tail.length < props.entries.length);
	const main = signal(laneOf(tail));
	const selected = signal(Math.max(0, main.peek().turns.length - 1));
	/** 0: the current path; n: the n-th sibling branch of the selected turn. */
	const variant = signal(0);
	const siblingSelected = signal(0);
	const filter = signal<LineState | undefined>(undefined);
	/**
	 * The turn outlined when typing began, until a step or click moves on: each edit rests from it, so a
	 * half-typed word matching some old turn does not drag the outline there.
	 */
	let typedFrom: number | undefined;
	/** The filter field is up: one field for the whole query, whatever is typed into it. */
	const filtering = computed(() => filter() !== undefined);

	/** Load the whole branch, keeping the outline on the same turn. */
	const loadFull = (): void => {
		if (!truncated.peek()) return;
		const previous = main.peek();
		const turnId = previous.turns[selected.peek()]?.turnId;
		const next = laneOf(props.entries);
		// Indices shift. The first word typed loads the branch, so the outline has not left its start yet.
		typedFrom = undefined;
		const restored = turnId === undefined ? -1 : next.turns.findIndex(turn => turn.turnId === turnId);
		batch(() => {
			main.set(next);
			truncated.set(false);
			selected.set(restored >= 0 ? restored : Math.max(0, next.turns.length - 1));
		});
	};
	if (props.startAt !== undefined) {
		const startAt = props.startAt;
		const find = (): number => {
			const lane = main.peek();
			// The whole turn containing this entry.
			return lane.turns.findLastIndex((_, index) => lane.holds(index, startAt));
		};
		let index = find();
		if (index < 0 && truncated.peek()) {
			loadFull();
			index = find();
		}
		if (index >= 0) selected.set(index);
	}

	/** A fork column's head label, counting the branches that end under its turn when there are several. */
	const counted = (label: string, rootId: string): string => {
		const count = props.branchCount?.(rootId) ?? 1;
		return count > 1 ? `${label}${currentTheme().symbols.symbol("sep.dot")}${count} branches` : label;
	};

	/** Sibling columns per fork, built once while the outline moves. */
	const forks = new Map<string, readonly BranchColumn[]>();
	const columns = computed((): readonly BranchColumn[] => {
		const turn = main().turns[selected()];
		const siblingPaths = props.siblingPaths;
		if (!turn || !siblingPaths) return NO_COLUMNS;
		let found = forks.get(turn.turnId);
		if (!found) {
			found = untrack(() => siblingPaths(turn.turnId))
				.filter(path => path.entries.length > 0)
				.map(path => {
					// A sibling branch below a fork leaves the turns above it out.
					const lane = laneOf(path.entries);
					const label = lane.targets[0]?.text.split("\n")[0] ?? path.rootId;
					return { rootId: path.rootId, label: counted(label, path.rootId), lane };
				});
			forks.set(turn.turnId, found);
		}
		return found;
	});
	/** The turns of the current path the filter shows; every one that shows anything without a query. */
	const matches = computed((): readonly number[] => {
		const lane = main();
		const patterns = filterPatterns(filter()?.text ?? "");
		const shown: number[] = [];
		for (let index = 0; index < lane.turns.length; index++) {
			if (lane.shows(index) && patterns.every(pattern => pattern.test(lane.text(index)))) shown.push(index);
		}
		return shown;
	});
	const outlined = (): LaneTurn | undefined =>
		variant() > 0 ? columns()[variant() - 1]?.lane.turns[siblingSelected()] : main().turns[selected()];

	const toMain = (index: number): void =>
		batch(() => {
			selected.set(index);
			variant.set(0);
			siblingSelected.set(0);
		});
	// An outline on a turn that shows nothing (the empty turn an interrupt leaves last, one the
	// expansion toggle folded away) moves to the nearest that shows and leaves the strip.
	effect(() => {
		const at = selected();
		const next = nearestShown(main(), at);
		if (next !== at && next >= 0) untrack(() => toMain(next));
	});

	/** Step the current path by `delta` to the nearest shown turn `accept` takes; above the recent tail, load the rest first. */
	const move = (delta: -1 | 1, accept: (turn: LaneTurn) => boolean): void => {
		const lane = main();
		for (let at = selected() + delta; at >= 0 && at < lane.turns.length; at += delta) {
			if (lane.shows(at) && accept(lane.turns[at]!)) {
				toMain(at);
				return;
			}
		}
		if (delta < 0 && truncated()) {
			loadFull();
			move(delta, accept);
		}
	};
	const isUserTurn = (turn: LaneTurn): boolean => turn.isUserTurn;
	const anyTurn = (): boolean => true;
	const moveVertical = (delta: -1 | 1): void => {
		if (variant() === 0) {
			move(delta, anyTurn);
			return;
		}
		const lane = columns()[variant() - 1]?.lane;
		const count = lane?.turns.length ?? 0;
		let at = siblingSelected() + delta;
		while (lane && at >= 0 && at < count && !lane.shows(at)) at += delta;
		if (at >= 0 && at < count) siblingSelected.set(at);
		else if (delta === -1) {
			// Off the top of a sibling branch: back to the current path above the fork.
			batch(() => {
				variant.set(0);
				siblingSelected.set(0);
			});
			move(-1, anyTurn);
		}
	};
	const stepFiltered = (delta: -1 | 1, userTurnsOnly: boolean): void => {
		const turns = main().turns;
		const next = stepShown(matches(), selected(), delta, index => !userTurnsOnly || turns[index]!.isUserTurn);
		typedFrom = undefined;
		if (next !== undefined) selected.set(next);
		else if (delta < 0 && truncated()) {
			// An open filter without a query still steps above the recent tail.
			loadFull();
			stepFiltered(delta, userTurnsOnly);
		}
	};
	const rewind = (): void => {
		const target = filter() ? (matches().includes(selected()) ? main().turns[selected()] : undefined) : outlined();
		if (target) props.onSelect(target.entryId);
	};
	const openFilter = (): void => {
		typedFrom = undefined;
		batch(() => {
			filter.set({ text: "", cursor: 0 });
			variant.set(0);
			siblingSelected.set(0);
		});
	};
	/** A typed query: the outline rests where typing began, or on the newest match above it. */
	const setFilter = (line: LineState): void => {
		// A query searches the whole branch, not just the recent tail.
		if (line.text.trim()) loadFull();
		const from = (typedFrom ??= selected());
		batch(() => {
			const changed = line.text !== filter()?.text;
			filter.set(line);
			if (changed) selected.set(restOnMatch(matches(), from));
		});
	};
	const toggleExpanded = (): void => {
		views.toggleExpanded();
	};

	const filterKeys: TurnFilterHandlers = {
		close: () => filter.set(undefined),
		accept: rewind,
		toggleExpanded,
		step: stepFiltered,
		edit: setFilter,
	};
	let ignoreEscapeUntil = props.ignoreEscapeUntil;
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		const deadline = ignoreEscapeUntil;
		ignoreEscapeUntil = undefined;
		if (key.id === "escape" && deadline !== undefined && Date.now() < deadline) return true;
		const line = filter();
		if (line) {
			handleTurnFilterKey(line, key, filterKeys);
			return true;
		}
		if (matchesSelectCancel(key)) {
			props.onCancel();
			return true;
		}
		if (matchesAnyKey(key, appToolsExpandKeys())) {
			toggleExpanded();
			return true;
		}
		switch (selectKeyId(key)) {
			case "f":
				openFilter();
				return true;
			case "up":
				moveVertical(-1);
				return true;
			case "down":
				moveVertical(1);
				return true;
			// At a fork ←/→ slide between its branches only; elsewhere they jump between user turns.
			case "left":
				if (variant() > 0) variant.set(variant() - 1);
				else if (columns().length === 0) move(-1, isUserTurn);
				return true;
			case "right":
				if (variant() < columns().length) {
					batch(() => {
						siblingSelected.set(0);
						variant.set(variant() + 1);
					});
				} else if (columns().length === 0) move(1, isUserTurn);
				return true;
			case "a":
			case "shift+a":
				loadFull();
				return true;
			case "enter":
				rewind();
				return true;
		}
		return false;
	};

	const counter = (): { t: string; s: string } => {
		if (filter()) {
			const shown = matches();
			if (shown.length === 0) return { t: "no matches", s: "error" };
			const at = shown.indexOf(selected());
			return { t: `${at >= 0 ? at + 1 : "-"}/${shown.length}`, s: "dim" };
		}
		const column = columns()[variant() - 1];
		if (column) return { t: `${siblingSelected() + 1}/${column.lane.turns.length}`, s: "dim" };
		return { t: `${selected() + 1}/${main().turns.length}`, s: "dim" };
	};
	const term = (): RewindLookTerm => {
		const line = filter();
		const targets = main().targets;
		const turnAt = (index: number): LaneItem => ({
			blocks: views.blocks(targets[index]!.entryId, targets[index]!.messages),
			outlined: variant() === 0 && index === selected(),
		});
		const base = {
			// The terminal counts the turns of the current path, also while a branch column is outlined.
			counter: line ? counter() : { t: `${selected() + 1}/${targets.length}`, s: "dim" },
			filter: line,
			sideLabel: !line && columns().length > 0 ? "branches" : "user turns",
			truncated: truncated(),
			rows: props.terminalRows?.(),
		};
		if (line) {
			const shown = matches();
			if (shown.length === 0)
				return { ...base, turns: [], columns: [], empty: `No items match "${line.text.trim()}"` };
			return { ...base, turns: shown.map(turnAt), columns: [] };
		}
		const siblings = columns();
		if (siblings.length === 0) return { ...base, turns: targets.map((_, index) => turnAt(index)), columns: [] };
		// The outlined turn forks: the rest of the branch beside each sibling branch.
		const at = selected();
		return {
			...base,
			turns: targets.slice(0, at).map((_, index) => turnAt(index)),
			columns: [
				{
					label: counted("current", main().turns[selected()]?.turnId ?? ""),
					active: variant() === 0,
					turns: targets.slice(at).map((_, index) => turnAt(at + index)),
				},
				...siblings.map((column, index) => ({
					label: column.label,
					active: variant() === index + 1,
					turns: column.lane.targets.map((target, row) => ({
						blocks: views.blocks(target.entryId, target.messages),
						outlined: variant() === index + 1 && row === siblingSelected(),
					})),
				})),
			],
		};
	};

	const hint = (keys: readonly string[][], label: () => string): JSXNode => (
		<row align="center" gap="xs">
			{keys.map(key => (
				<kbd keys={key} />
			))}
			<text spans={() => [{ t: label(), s: "muted" }]} />
		</row>
	);
	const button = (key: string, act: string, label: () => string, action: Keybinding, tone?: "accent"): JSXNode => {
		const [bound] = getKeybindings().keysFor(action);
		const keyName = bound ?? (action === "tui.select.confirm" ? "enter" : "escape");
		return (
			<ActionButton
				nodeKey={key}
				id={act}
				label={label}
				title={() => `${label()}  ${keyTitle(keyName)}`}
				tone={tone}
				keys={kbdOf(keyName)}
			/>
		);
	};

	const bar = (
		<row
			role="omp.rewind.bar"
			align="center"
			gap="md"
			wrap={true}
			term={term}
			onKey={onKey}
			onAction={act => {
				if (act === "rewind") rewind();
				else if (act === "cancel") {
					if (filter()) filter.set(undefined);
					else props.onCancel();
				}
			}}
		>
			<text
				spans={() => [
					{ t: `${currentTheme().symbols.symbol("icon.rewind")} `, s: "accent" },
					{ t: "Rewind", s: "strong" },
				]}
				wrap="none"
			/>
			{() =>
				filtering() ? (
					<input
						text={() => filter()?.text ?? ""}
						cursor={() => filter()?.cursor ?? 0}
						prompt="filter: "
						placeholder="words…"
						sendable={false}
						onEdit={edit => {
							// The terminal's own edit of the field: the query changes, the outline stays.
							const line = filter.peek();
							const next = line && applyEdit(line, edit);
							if (!next) return;
							if (next.text.trim()) loadFull();
							filter.set(next);
						}}
					/>
				) : null
			}
			<text spans={() => [counter()]} wrap="none" />
			<row key="hints" gap="md" role="omp.overlay.hints" wrap={true}>
				{hint([actionKbd("tui.select.up", "up"), actionKbd("tui.select.down", "down")], () => "step")}
				{hint([["left"], ["right"]], () =>
					filter() ? "user turns" : columns().length > 0 ? "branches" : "user turns",
				)}
				{() => (filter() ? null : hint([["f"]], () => "filter"))}
				{() => (!filter() && truncated() ? hint([["a"]], () => "earlier turns") : null)}
			</row>
			<row key="actions" align="center" gap="sm" role="omp.actions">
				<spacer grow={1} />
				{button("cancel", "cancel", () => (filter() ? "Show all" : "Cancel"), "tui.select.cancel")}
				{button("rewind", "rewind", () => "Rewind here", "tui.select.confirm", "accent")}
			</row>
		</row>
	);
	return bar;
}
