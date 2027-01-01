/** Guards for dashboard shortcuts so they stay out of fields and open dialogs. */

/** Whether `target` takes typing (a field, a select, editable content). */
export function isTypingTarget(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLElement &&
		(target.isContentEditable ||
			target.tagName === "INPUT" ||
			target.tagName === "TEXTAREA" ||
			target.tagName === "SELECT")
	);
}

/** Whether a modal dialog or drawer is open. */
export function isDialogOpen(): boolean {
	return document.querySelector('[aria-modal="true"]') !== null;
}
