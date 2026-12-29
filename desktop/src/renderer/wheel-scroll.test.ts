import { describe, expect, it } from "bun:test";
import { applyWheelDelta, discreteWheelDelta, isWheelScrollableOverflow } from "./wheel-scroll";

describe("desktop wheel scrolling", () => {
	it("moves text by exactly three line heights for each physical wheel notch", () => {
		const wheel = { deltaY: 100, deltaMode: 0, wheelDeltaY: -120 };
		expect(discreteWheelDelta(wheel, 24)).toBe(72);
		expect(discreteWheelDelta({ ...wheel, deltaY: 200, wheelDeltaY: -240 }, 21)).toBe(126);
	});

	it("moves the file tree by three 26-pixel entries for one wheel notch", () => {
		expect(discreteWheelDelta({ deltaY: 100, deltaMode: 0, wheelDeltaY: -120 }, 26)).toBe(78);
		expect(discreteWheelDelta({ deltaY: -100, deltaMode: 0, wheelDeltaY: 120 }, 26)).toBe(-78);
		expect(discreteWheelDelta({ deltaY: 3, deltaMode: 1 }, 26)).toBe(78);
	});

	it("leaves smooth touchpad gestures and horizontal/zoom gestures to Chromium", () => {
		expect(discreteWheelDelta({ deltaY: 18, deltaMode: 0 }, 24)).toBeUndefined();
		expect(discreteWheelDelta({ deltaY: 100, deltaMode: 0, wheelDeltaY: -120, shiftKey: true }, 24)).toBeUndefined();
		expect(discreteWheelDelta({ deltaY: 100, deltaMode: 0, wheelDeltaY: -120, ctrlKey: true }, 24)).toBeUndefined();
	});

	it("applies a fixed scroll step immediately and clamps at the scroll boundary", () => {
		let prevented = false;
		const target = { scrollTop: 0, scrollHeight: 100, clientHeight: 20 };
		const event = { preventDefault: () => (prevented = true) };
		expect(applyWheelDelta(event, target, 72)).toBe(true);
		expect(target.scrollTop).toBe(72);
		expect(prevented).toBe(true);
		expect(applyWheelDelta(event, target, 72)).toBe(true);
		expect(target.scrollTop).toBe(80);
		expect(applyWheelDelta(event, target, 72)).toBe(false);
	});

	it("lets a wheel over collapsed code scroll the chat instead of its hidden overflow", () => {
		expect(isWheelScrollableOverflow("hidden")).toBe(false);
		expect(isWheelScrollableOverflow("auto")).toBe(true);
	});
});
