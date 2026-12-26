/** `undefined` means toggle; a boolean is an explicit target state. */
export function parseGlobalFastArgument(args?: string): boolean | undefined {
	const argument = args?.trim().toLowerCase();
	if (!argument || argument === "toggle") return undefined;
	if (argument === "on") return true;
	if (argument === "off") return false;
	throw new Error("用法：/globalfast [on|off|toggle]");
}

/** Return the argument for the exact command, or null when this is not /globalfast. */
export function globalFastCommandArgs(text: string): string | null {
	const match = text.trim().match(/^\/globalfast(?:\s+([\s\S]*))?$/iu);
	return match ? (match[1]?.trim() ?? "") : null;
}
