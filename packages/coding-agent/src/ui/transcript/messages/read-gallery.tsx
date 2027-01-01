/** @jsxImportSource @oh-my-pi/pi-tui */
/** A read result's image hover preview for its transcript row. */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { getBlob } from "@oh-my-pi/pi-tui/images/blobs";
import type { TspPropNode } from "@oh-my-pi/pi-wire";
import { type ImageHeaderDimensions, readImageHeaderDimensions } from "../../../utils/image-resize";
import { imageBlob } from "./image";

interface Look {
	readonly blob: string;
	readonly size: ImageHeaderDimensions | undefined;
	readonly name: string;
}

/** The {@link Look} of `image`. */
function lookOf(image: ImageContent): Look {
	const blob = imageBlob(image);
	return {
		blob,
		size: readImageHeaderDimensions(getBlob(blob)!.bytes),
		name: "Image",
	};
}

/** The peek: the picture as large as it reads and its name beneath it. */
function peek(look: Look): TspPropNode {
	return {
		k: "col",
		p: { role: "omp.reads.peek" },
		c: [
			{ k: "image", p: { blob: look.blob, w: look.size?.width, h: look.size?.height, alt: look.name } },
			{ k: "text", p: { text: look.name, truncate: "middle" } },
		],
	};
}

const PEEK = Symbol("readPeek");

interface ReadOutcome {
	readonly content: readonly unknown[];
	[PEEK]?: TspPropNode | null;
}

/** The peek of the first image a `read` returned; undefined when it returned none. */
export function readPeek(result: ReadOutcome): TspPropNode | undefined {
	if (result[PEEK] === undefined) {
		const image = result.content.find(isPicture);
		result[PEEK] = image ? peek(lookOf(image)) : null;
	}
	return result[PEEK] ?? undefined;
}

function isPicture(block: unknown): block is ImageContent {
	return (
		typeof block === "object" &&
		block !== null &&
		"type" in block &&
		block.type === "image" &&
		"data" in block &&
		typeof block.data === "string" &&
		block.data.length > 0 &&
		"mimeType" in block &&
		typeof block.mimeType === "string" &&
		block.mimeType.length > 0
	);
}
