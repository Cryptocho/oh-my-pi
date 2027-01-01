import { expect, test } from "bun:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import {
	StandaloneSelect,
	StandaloneSelectModel,
	StandaloneText,
	type StandaloneItem,
	standaloneTextModel,
} from "../../../src/ui/apps";
import { type AppDriver, appSuite } from "./harness";

interface PickerInputs {
	readonly title: string;
	readonly items?: readonly StandaloneItem[];
	readonly options?: { currentValue?: string; maxVisible?: number; picker?: { noun?: string } };
}

const pickerNode = (d: AppDriver): UiNode | undefined => d.root.children().find(child => child.kind === "picker");

appSuite({
	dir: "apps/standalone-picker",
	mount(caseName, corpusCase) {
		const inputs = corpusCase.inputs as PickerInputs;
		if (caseName === "text-prompt") {
			const model = standaloneTextModel({});
			return { view: () => StandaloneText({ model }) };
		}
		const model = new StandaloneSelectModel(inputs.items ?? [], {
			currentValue: inputs.options?.currentValue,
			maxVisible: inputs.options?.maxVisible,
			noun: inputs.options?.picker?.noun,
		});
		return {
			view: () => StandaloneSelect({ title: inputs.title, model }),
			focus: pickerNode,
			steps: {
				"select v5": d => void d.emit({ type: "select", key: "", item: "v5" }),
				"query Item 1": d => void d.emit({ type: "change", key: "", item: "query", value: "Item 1" }),
				// Unfocusing only changes what the old list drew; keys still reach it.
				unfocused: d => d.env.setFocus(null),
			},
		};
	},
});
