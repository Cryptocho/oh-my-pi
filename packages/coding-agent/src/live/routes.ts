/** The host devices used by a live call's microphone and speaker. */
import type { AudioDevice } from "@oh-my-pi/pi-natives";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";

/** The host's audio devices. */
export interface HostAudioDevices {
	readonly inputs: readonly AudioDevice[];
	readonly outputs: readonly AudioDevice[];
}

/** The host devices `live.inputDevice` / `live.outputDevice` name; unset is the system default. */
export interface HostDeviceChoice {
	readonly inputDevice?: string;
	readonly outputDevice?: string;
}

/** A live call's media route. */
export type LiveRoute = { readonly kind: "host" } & HostDeviceChoice;

/** Microphone or speaker: the picker a live-bar button opens. */
export type LiveDeviceKind = "input" | "output";

const HOST_PICK = "host:";

/** A one-line description of `route` for logs, the session record and the live bar. */
export function describeLiveRoute(_route: LiveRoute): string {
	return "host";
}

/** A device picker's rows: the host's devices of `kind`, with the one in use marked. */
export function liveDevicePickerItems(
	kind: LiveDeviceKind,
	host: HostAudioDevices,
	route: LiveRoute | undefined,
): { items: TspPickerItem[]; current: string[] } {
	const devices = kind === "input" ? host.inputs : host.outputs;
	const items: TspPickerItem[] = devices.map(device => ({
		id: `${HOST_PICK}${device.id}`,
		label: device.name,
		...(device.isDefault ? { detail: "System default" } : {}),
	}));
	let current: string | undefined;
	if (route) {
		const chosen = kind === "input" ? route.inputDevice : route.outputDevice;
		const inUse = devices.find(device => device.id === chosen) ?? devices.find(device => device.isDefault);
		if (inUse) current = `${HOST_PICK}${inUse.id}`;
	}
	return { items, current: current === undefined ? [] : [current] };
}

/** The device id `id` opens: itself, or (unset) the current system default's. */
function effectiveDevice(id: string | undefined, devices: readonly AudioDevice[]): string | undefined {
	return id ?? devices.find(device => device.isDefault)?.id;
}

/**
 * What a host-device pick changes, or undefined when it picks what is already in effect. The
 * other kind keeps its host setting (`choice`). `route` is set when the call must reconnect there;
 * `device` is the host device to store in the setting of `kind`, absent when the setting already
 * resolves to it (an unset setting picking the system default stays unset).
 */
export function liveRouteChange(
	kind: LiveDeviceKind,
	pick: string,
	current: LiveRoute | undefined,
	host: HostAudioDevices,
	choice: HostDeviceChoice,
): { route?: LiveRoute; device?: string } | undefined {
	if (!pick.startsWith(HOST_PICK)) return undefined;
	const picked = pick.slice(HOST_PICK.length);
	const devices = kind === "input" ? host.inputs : host.outputs;
	const setting = kind === "input" ? choice.inputDevice : choice.outputDevice;
	const device = effectiveDevice(setting, devices) === picked ? undefined : picked;
	const next: HostDeviceChoice =
		kind === "input" ? { ...choice, inputDevice: device ?? setting } : { ...choice, outputDevice: device ?? setting };
	const unchanged =
		current !== undefined &&
		effectiveDevice(current.inputDevice, host.inputs) === effectiveDevice(next.inputDevice, host.inputs) &&
		effectiveDevice(current.outputDevice, host.outputs) === effectiveDevice(next.outputDevice, host.outputs);
	if (unchanged && device === undefined) return undefined;
	return {
		...(unchanged ? {} : { route: { kind: "host", ...next } }),
		...(device === undefined ? {} : { device }),
	};
}
