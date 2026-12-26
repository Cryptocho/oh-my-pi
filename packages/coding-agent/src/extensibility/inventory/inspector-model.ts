import { parseFrontmatter } from "@oh-my-pi/pi-utils";
import { sanitizeDisplayField, sanitizeDisplayText } from "./display-text";

export interface CommandPreview {
	description?: string;
	body: string;
	argumentHint?: string;
	usesArguments: boolean;
}

function optionalTrimmedString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Display fields already parsed from command frontmatter. */
export function slashCommandFrontmatterDisplay(frontmatter: Record<string, unknown>): {
	description?: string;
	argumentHint?: string;
} {
	return {
		description: optionalTrimmedString(frontmatter.description),
		argumentHint: optionalTrimmedString(
			frontmatter.argumentHint ?? ("argument-hint" in frontmatter ? frontmatter["argument-hint"] : undefined),
		),
	};
}

export function commandPreview(content: string | undefined): CommandPreview {
	if (typeof content !== "string" || content.length === 0) {
		return { body: "", usesArguments: false };
	}
	const { frontmatter, body } = parseFrontmatter(content, { source: "slash-command" });
	const display = slashCommandFrontmatterDisplay(frontmatter);
	return {
		description: sanitizeDisplayField(display.description),
		body: sanitizeDisplayText(body),
		argumentHint: sanitizeDisplayField(display.argumentHint),
		usesArguments: /\$ARGUMENTS\b/.test(body),
	};
}
