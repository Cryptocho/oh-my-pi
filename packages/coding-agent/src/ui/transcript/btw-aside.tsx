/** @jsxImportSource @oh-my-pi/pi-tui */
/** Shared head/folded rows for explicit /btw notes and their `btw → main` transcript message. */
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { type JSXNode } from "@oh-my-pi/pi-tui";
import { sanitizeDisplayText } from "../../extensibility/inventory/display-text";
import { ImageNode } from "./messages/image";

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
