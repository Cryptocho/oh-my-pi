/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The completion popup's list (`omp.autocomplete`): the composer's `/command`
 * and path rows, and the `@` paths of dialog fields (ask answers and notes).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { flattenLine } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { PopupItemTerm, PopupTerm } from "../styles/composer/popup";
import "../styles/composer/popup";
import type { AutocompleteItem } from "./autocomplete";

/** `text` as one plain line: control sequences dropped, whitespace runs collapsed. */
export function plainLine(text: string): string {
	return flattenLine(stripControl(text));
}

export interface CompletionPopupProps {
	readonly items: readonly AutocompleteItem[];
	readonly selected: number;
	/** The typed part a label starts with, lowercased: marked on the rows. */
	readonly mark: string;
	readonly maxLines: number;
	readonly term: PopupTerm;
	/** A click on a row: complete it, as Tab does. */
	onPick(index: number): void;
	/**
	 * A row activated (a double click): Enter on that row,
	 * which runs a command. Without it activating picks.
	 */
	onRun?(index: number): void;
}

export function CompletionPopup(props: CompletionPopupProps): JSXNode {
	const { items, mark } = props;
	const pick = (value: string) => {
		const index = items.findIndex(item => item.value === value);
		if (index !== -1) props.onPick(index);
	};
	const run = (value: string) => {
		const index = items.findIndex(item => item.value === value);
		if (index !== -1) (props.onRun ?? props.onPick)(index);
	};
	return (
		<overlay key="complete" role="omp.autocomplete" term={props.term}>
			<col role="omp.select">
				<list
					key="list"
					empty="No items"
					max={{ lines: props.maxLines }}
					selected={items[props.selected]?.value}
					onSelect={pick}
					onActivate={run}
				>
					{items.map(item => {
						const rowLabel = item.label ?? item.value;
						const label = plainLine(rowLabel);
						const glyph = item.icon && plainLine(item.icon);
						// The terminal look keeps the row as listed.
						const term: PopupItemTerm = {
							...(glyph ? { glyph } : {}),
							label: rowLabel,
							detail: item.description ?? "",
						};
						const marked = mark !== "" && label.toLowerCase().startsWith(mark) ? mark.length : 0;
						const spans: TspSpan[] = marked === 0 ? [{ t: label }] : [{ s: "mark", t: label.slice(0, marked) }];
						if (marked > 0 && marked < label.length) spans.push({ t: label.slice(marked) });
						if (glyph) spans.unshift({ s: "muted", t: `${glyph} ` });
						return <item key={item.value} label={spans} term={term} />;
					})}
				</list>
			</col>
		</overlay>
	);
}
