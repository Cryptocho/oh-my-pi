/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Persisted custom messages: a card headed by the message's type with its
 * text rendered as Markdown.
 *
 * - `/live` delegations show as a compact callout; the user's finished spoken
 *   turn ({@link SpokenTurnBlock}) reads as a right-aligned bubble.
 *
 * Terminal look: `omp.custom*` (`src/ui/styles/messages/frame.ts`).
 */
import type { JSXNode, Reactive } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { TspTone } from "@oh-my-pi/pi-wire";
import { LIVE_DELEGATION_MESSAGE_TYPE } from "../../../session/transcript/messages";
import { cardExpansion } from "../expansion";

/** The message a frame shows. */
export interface FramedMessage {
	readonly role?: string;
	readonly customType: string;
	readonly content:
		| string
		| readonly ({ readonly type: string; readonly text?: string } | { readonly type: string })[];
}

/** How a framed message is presented. */
export interface MessageFrameProps {
	readonly message: FramedMessage;
	readonly role: string;
	/** Symbol key of the glyph before the type in the terminal header (`icon.package`). */
	readonly icon?: string;
	/** A literal glyph before the type (instead of `icon`). */
	readonly glyph?: string;
	/** Theme color of the outline (default `borderMuted`). */
	readonly borderColor?: string;
	/** Clamp the body to this many lines while collapsed (and make the card collapsible). */
	readonly collapseAfterLines?: number;
	readonly expanded: Reactive<boolean>;
	readonly onToggle?: (expanded: boolean) => void;
}

const BORDER_TONE: Readonly<Record<string, TspTone>> = {
	border: "neutral",
	borderAccent: "accent",
	accent: "accent",
	userMessageText: "user",
	borderMuted: "muted",
	muted: "muted",
	dim: "muted",
	success: "success",
	error: "error",
	warning: "warning",
};

/** The text parts of a message's content, one per line. */
export function messageText(content: FramedMessage["content"]): string {
	if (typeof content === "string") return content;
	return content
		.flatMap(part => (part.type === "text" && "text" in part && typeof part.text === "string" ? [part.text] : []))
		.join("\n");
}

/** A framed message. */
export function MessageFrame(props: MessageFrameProps): JSXNode {
	const { expanded, toggle } = cardExpansion(props.expanded, props.onToggle);
	const text = messageText(props.message.content);
	const collapse = props.collapseAfterLines;
	const tag = props.message.customType;
	return () => {
		return (
			<card
				role={props.role}
				tone={props.borderColor ? BORDER_TONE[props.borderColor] : undefined}
				head={[{ t: tag, s: "customMessageLabel strong" }]}
				collapsible={collapse !== undefined}
				collapsed={() => (collapse !== undefined ? !expanded() : undefined)}
				preview={collapse !== undefined ? { lines: collapse } : undefined}
				term={() => ({
					glyph: props.glyph,
					icon: props.icon,
					tag,
					border: props.borderColor ?? "borderMuted",
					collapseAfterLines: collapse,
				})}
				onToggle={toggle}
			>
				<md text={text} />
			</card>
		);
	};
}

/** A persisted custom message. */
export function CustomMessageBlock(props: { message: FramedMessage; expanded: Reactive<boolean> }): JSXNode {
	if (props.message.customType === LIVE_DELEGATION_MESSAGE_TYPE) {
		const text = replaceTabs(messageText(props.message.content));
		return (
			<col role="omp.custom.delegation">
				<text
					key="request"
					wrap="word"
					spans={[
						{ t: "Delegated to agent · ", s: "muted strong" },
						{ t: text, s: "muted em" },
					]}
				/>
			</col>
		);
	}
	const legacyHook = props.message.role === "hookMessage";
	return (
		<MessageFrame
			message={props.message}
			role={legacyHook ? "omp.hook" : "omp.custom"}
			icon={legacyHook ? "icon.extensionHook" : "icon.package"}
			collapseAfterLines={legacyHook ? 5 : undefined}
			expanded={props.expanded}
		/>
	);
}

/** What the user said in a `/live` call, shown in a right-aligned bubble once final. */
export function SpokenTurnBlock(props: { text: string }): JSXNode {
	return (
		<row role="omp.user.spoken" justify="end">
			<text wrap="word" spans={[{ t: replaceTabs(props.text), s: "customMessageLabel em" }]} />
		</row>
	);
}
