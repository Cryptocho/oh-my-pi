export interface WheelInput {
	deltaY: number;
	deltaMode: number;
	wheelDeltaY?: number;
	ctrlKey?: boolean;
	shiftKey?: boolean;
}

export interface ScrollTarget {
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
}

const DELTA_LINE = 1;
const DELTA_PAGE = 2;
const WHEEL_DELTA_PER_NOTCH = 120;
const ROWS_PER_NOTCH = 3;

export function isWheelScrollableOverflow(overflowY: string): boolean {
	return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
}

export function discreteWheelDelta(event: WheelInput, lineHeight: number): number | undefined {
	if (
		event.ctrlKey ||
		event.shiftKey ||
		event.deltaY === 0 ||
		!Number.isFinite(event.deltaY) ||
		!Number.isFinite(lineHeight) ||
		lineHeight <= 0
	)
		return;
	const wheelDeltaY = event.wheelDeltaY;
	// Chromium's legacy wheelDeltaY keeps hardware ticks in 120-unit steps; smooth pixel deltas stay native.
	if (
		wheelDeltaY !== undefined &&
		Math.abs(wheelDeltaY) >= WHEEL_DELTA_PER_NOTCH &&
		Math.abs(wheelDeltaY) % WHEEL_DELTA_PER_NOTCH === 0
	)
		return (-wheelDeltaY / WHEEL_DELTA_PER_NOTCH) * ROWS_PER_NOTCH * lineHeight;
	if (event.deltaMode === DELTA_LINE) return event.deltaY * lineHeight;
	if (event.deltaMode === DELTA_PAGE) return Math.sign(event.deltaY) * ROWS_PER_NOTCH * lineHeight;
}

export function applyWheelDelta(event: { preventDefault: () => void }, target: ScrollTarget, delta: number): boolean {
	if (!Number.isFinite(delta) || delta === 0) return false;
	const maximum = Math.max(0, target.scrollHeight - target.clientHeight);
	const next = Math.max(0, Math.min(maximum, target.scrollTop + delta));
	if (next === target.scrollTop) return false;
	event.preventDefault();
	target.scrollTop = next;
	return true;
}

export function scrollByDiscreteWheel(event: WheelEvent, target: HTMLElement, lineHeight: number): boolean {
	const delta = discreteWheelDelta(event, lineHeight);
	return delta !== undefined && applyWheelDelta(event, target, delta);
}

export function computedLineHeight(element: HTMLElement): number {
	const style = window.getComputedStyle(element);
	const lineHeight = Number.parseFloat(style.lineHeight);
	if (Number.isFinite(lineHeight) && lineHeight > 0) return lineHeight;
	const fontSize = Number.parseFloat(style.fontSize);
	return Number.isFinite(fontSize) && fontSize > 0 ? fontSize * 1.5 : 24;
}
