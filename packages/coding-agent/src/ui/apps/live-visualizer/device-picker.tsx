/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The live bar's microphone / speaker picker: this machine's devices of that
 * kind, with the one in use selected.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import type { LiveDeviceKind } from "../../../live/routes";
import { SelectSheet } from "../../overlays/pickers/select-sheet";
import { LIVE_DEVICE_ICONS } from "./model";

export interface LiveDevicePickerProps {
	readonly kind: LiveDeviceKind;
	readonly items: readonly TspPickerItem[];
	readonly current: readonly string[];
	onPick(id: string): void;
	onCancel(): void;
}

export function LiveDevicePicker(props: LiveDevicePickerProps): JSXNode {
	const input = props.kind === "input";
	return (
		<SelectSheet
			title={input ? "Microphone" : "Speaker"}
			icon={LIVE_DEVICE_ICONS[props.kind]}
			noun="devices"
			items={props.items}
			current={props.current}
			empty={input ? "No microphones" : "No speakers"}
			term={{ title: input ? "Microphone" : "Speaker", hint: null }}
			onPick={props.onPick}
			onCancel={props.onCancel}
		/>
	);
}
