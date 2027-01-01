/** @jsxImportSource @oh-my-pi/pi-tui */
/** Shared head/folded rows for explicit /btw notes and their `btw → main` transcript message. */
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { type JSXNode } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspMenuEntry, TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeDisplayText } from "../../extensibility/inventory/display-text";
import { topicSpans } from "../overlays/panels/btw-answer";
import { ImageNode } from "./messages/image";
import css from "./btw-aside.css" with { type: "text" };

installNativeStylesheet("omp-btw-aside", css);

/** What the head and folded line of an explicit /btw note share. */
interface SideAnswerLineProps {
	readonly name: "btw";
	readonly question: string;
	readonly running: boolean;
	/** Whether the surface takes clicks on icons (Tern); a terminal shows the key instead. */
	readonly native: boolean;
	/** The key that folds or opens it, as shown; empty when it has none. */
	readonly foldKey: string;
	/** The action that folds it (head) or opens it (folded line). */
	readonly toggle: string;
	readonly menu?: readonly TspMenuEntry[];
}

/** A side answer's question as muted spans, its code in `mono`. */
export function sideQuestionSpans(question: string): TspSpan[] {
	return topicSpans(sanitizeDisplayText(question)).map(span => ({ s: "muted", ...span }));
}

function labelledQuestion(name: SideAnswerLineProps["name"], question: string): TspSpan[] {
	return [
		{ s: "accent", t: `${currentTheme().symbols.symbol("btw.aside")} ${name}`.trimStart() },
		{ s: "muted", t: "  " },
		...sideQuestionSpans(question),
	];
}

function keyHint(props: SideAnswerLineProps, verb: string): JSXNode {
	return (
		!props.native &&
		props.foldKey !== "" && <text key="hint" shrink={0} spans={[{ s: "dim", t: `${props.foldKey} ${verb}` }]} />
	);
}

/** The head of an open side answer: its label and question, a spinner while it runs, its tools. */
export function SideAnswerHead(
	props: SideAnswerLineProps & {
		/** The action of a click on the head itself. */
		readonly click?: string;
		/** Tools before the minimize button. */
		readonly tools?: JSXNode;
	},
): JSXNode {
	const { menu, click, foldKey } = props;
	return (
		<row
			key="head"
			role="omp.btw.aside.head"
			gap="sm"
			align="center"
			actions={click || menu ? { ...(click ? { click } : {}), ...(menu ? { menu, hold: menu } : {}) } : undefined}
		>
			<text role="omp.btw.aside.question" wrap="word" spans={labelledQuestion(props.name, props.question)} />
			{props.running && <spinner key="spinner" />}
			{props.native && (
				<row key="tools" role="omp.btw.aside.tools" align="center" gap="xs">
					{props.tools}
					<icon
						key="fold"
						role="omp.btw.aside.tool"
						name="minus"
						title={`Minimize${foldKey && `  ${foldKey}`}`}
						actions={{ click: props.toggle }}
					/>
				</row>
			)}
			{keyHint(props, "minimize")}
		</row>
	);
}

/** A side answer minimized to one line: its label and question, a spinner while it runs, its status. */
export function SideAnswerFolded(props: SideAnswerLineProps & { readonly status?: TspSpan }): JSXNode {
	const { menu, foldKey } = props;
	return (
		<row
			key="folded"
			role="omp.btw.aside.folded"
			gap="sm"
			align="center"
			title={props.native ? `Show this ${props.name}${foldKey && `  ${foldKey}`}` : undefined}
			actions={{ click: props.toggle, ...(menu ? { menu, hold: menu } : {}) }}
		>
			{props.native && <icon key="chev" name="chev-r" shrink={0} />}
			<text
				key="question"
				role="omp.btw.aside.question"
				lines={1}
				truncate="end"
				spans={labelledQuestion(props.name, props.question.replace(/\s+/g, " ").trim())}
			/>
			{props.running && <spinner key="spinner" />}
			{props.status && <text key="note" role="omp.btw.aside.note" shrink={0} spans={[props.status]} />}
			{keyHint(props, "expand")}
		</row>
	);
}

/**
 * An explicit `/btw` request passed to the agent (`BTW_INJECT_MESSAGE_TYPE`), as the transcript shows it: a
 * `btw → main` head over its text, never as a user bubble.
 */
export function BtwToMain(props: { readonly content: string | readonly (TextContent | ImageContent)[] }): JSXNode {
	const { content } = props;
	const parts: readonly (TextContent | ImageContent)[] =
		typeof content === "string" ? [{ type: "text", text: content }] : content;
	const text = parts
		.filter((part): part is TextContent => part.type === "text")
		.map(part => part.text)
		.join("");
	const images = parts.filter((part): part is ImageContent => part.type === "image");
	return (
		<col role="omp.btw.aside" tone="success" gap="sm">
			<text key="head" role="omp.btw.aside.question" spans={[{ s: "accent", t: "btw → main" }]} />
			<md key="body" role="omp.btw.aside.answer" text={sanitizeDisplayText(text)} />
			{images.map((image, index) => (
				<ImageNode
					key={`image-${index}`}
					image={image}
					alt={`BTW image ${index + 1}`}
					title={`BTW image ${index + 1}`}
					role="omp.btw.aside.image"
				/>
			))}
		</col>
	);
}
