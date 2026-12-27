import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import type { Args } from "./args";
import { parseSlashCommand } from "../slash-commands/helpers/parse";

export interface InitialMessageInput {
	parsed: Args;
	fileText?: string;
	fileImages?: ImageContent[];
	fileAudios?: AudioContent[];
	stdinContent?: string;
}

export interface InitialMessageResult {
	initialMessage?: string;
	initialImages?: ImageContent[];
	initialAudios?: AudioContent[];
	/** Offset where the first positional message begins; preceding text is attachment or stdin data. */
	commandStart?: number;
}

/** Combine startup prompt sources while retaining where positional text begins. */
export function buildInitialMessage({
	parsed,
	fileText,
	fileImages,
	fileAudios,
	stdinContent,
}: InitialMessageInput): InitialMessageResult {
	const hasMedia = (fileImages?.length ?? 0) > 0 || (fileAudios?.length ?? 0) > 0;
	const hasInitialContext = stdinContent !== undefined || fileText !== undefined || hasMedia;
	if (!hasInitialContext) {
		return {
			initialImages: undefined,
			initialAudios: undefined,
		};
	}

	let body = "";
	if (fileText !== undefined) {
		body += fileText;
	}

	const commandText = parsed.messages.shift();
	if (commandText !== undefined) {
		body += commandText;
	}

	const initialMessage =
		stdinContent !== undefined
			? body.length > 0
				? `${stdinContent}\n${body}`
				: stdinContent
			: body.length > 0
				? body
				: hasMedia
					? ""
					: undefined;

	return {
		initialMessage,
		commandStart: (initialMessage?.length ?? 0) - (commandText?.length ?? 0),
		initialImages: fileImages && fileImages.length > 0 ? fileImages : undefined,
		initialAudios: fileAudios && fileAudios.length > 0 ? fileAudios : undefined,
	};
}

/** Extract a sole explicit positional `/imagine` command, never a prefixed stdin or file payload. */
export function explicitImagineArgs(
	text: string,
	commandStart: number | undefined,
	otherMessages = 0,
): string | undefined {
	if (commandStart !== 0 || otherMessages > 0) return undefined;
	const command = parseSlashCommand(text);
	return command?.name === "imagine" ? command.args : undefined;
}
