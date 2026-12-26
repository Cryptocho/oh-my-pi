/** @jsxImportSource @oh-my-pi/pi-tui */
/** Read-only rendering for historical `btw-inject` messages; live side-answer controls were removed. */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import { sanitizeDisplayText } from "../../extensibility/inventory/display-text";
import css from "./btw-aside.css" with { type: "text" };

installNativeStylesheet("omp-btw-aside", css);

/** A historical request to steer Main, shown as its own side-answer-style card instead of a user bubble. */
export function BtwToMain(props: {
	readonly content: string | readonly { readonly type: string; readonly text?: string }[];
}): JSXNode {
	const text = typeof props.content === "string" ? props.content : props.content.map(part => part.text ?? "").join("");
	return (
		<col role="omp.btw.aside" tone="success" gap="sm">
			<text key="head" role="omp.btw.aside.question" spans={[{ s: "accent", t: "btw → main" }]} />
			<md key="body" role="omp.btw.aside.answer" text={sanitizeDisplayText(text)} />
		</col>
	);
}
