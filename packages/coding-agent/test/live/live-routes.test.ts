import { describe, expect, test } from "bun:test";
import { liveModelPickerItems } from "@oh-my-pi/pi-coding-agent/live/models";
import {
	type HostAudioDevices,
	type LiveRoute,
	liveDevicePickerItems,
	liveRouteChange,
} from "@oh-my-pi/pi-coding-agent/live/routes";

const MAC_MIC = { id: "mic-1", name: "MacBook Microphone", isDefault: true };
const USB_MIC = { id: "mic-2", name: "USB Microphone", isDefault: false };
const MAC_SPEAKER = { id: "spk-1", name: "MacBook Speakers", isDefault: true };
const HOST: HostAudioDevices = { inputs: [MAC_MIC, USB_MIC], outputs: [MAC_SPEAKER] };

describe("live voice model picker", () => {
	test("offers available models and disables only those whose account is missing", () => {
		expect(liveModelPickerItems({ codex: true, stencil: true }).map(item => [item.id, item.disabled])).toEqual([
			["gpt-live-1.1-codex", undefined],
			["openai/gpt-live-1.1", undefined],
			["xai/grok-voice-3.0", undefined],
		]);
		expect(liveModelPickerItems({ codex: false, stencil: false }).map(item => [item.id, item.disabled])).toEqual([
			["openai/gpt-live-1.1", "Needs a Stencil account: /login stencil"],
			["xai/grok-voice-3.0", "Needs a Stencil account: /login stencil"],
		]);
	});
});

describe("live device picker", () => {
	test("lists host devices and marks the configured device or system default as current", () => {
		expect(liveDevicePickerItems("input", HOST, { kind: "host", inputDevice: USB_MIC.id })).toEqual({
			items: [
				{ id: `host:${MAC_MIC.id}`, label: MAC_MIC.name, detail: "System default" },
				{ id: `host:${USB_MIC.id}`, label: USB_MIC.name },
			],
			current: [`host:${USB_MIC.id}`],
		});
		expect(liveDevicePickerItems("output", HOST, { kind: "host" }).current).toEqual([`host:${MAC_SPEAKER.id}`]);
	});

	test("selecting a device updates just that host setting and reconnect route", () => {
		const choice = { inputDevice: MAC_MIC.id, outputDevice: MAC_SPEAKER.id };
		const current: LiveRoute = { kind: "host", ...choice };
		expect(liveRouteChange("input", `host:${USB_MIC.id}`, current, HOST, choice)).toEqual({
			route: { kind: "host", inputDevice: USB_MIC.id, outputDevice: MAC_SPEAKER.id },
			device: USB_MIC.id,
		});
	});

	test("re-selecting the active system default leaves an unset setting untouched", () => {
		const current: LiveRoute = { kind: "host" };
		expect(liveRouteChange("input", `host:${MAC_MIC.id}`, current, HOST, {})).toBeUndefined();
	});
});
