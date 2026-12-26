import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TranscriptMessage } from "../session";
import { TranscriptStore } from "../session";
import { Thread } from "./Thread";

describe("remote image-only timeline entries", () => {
	it("keeps an empty assistant projection with an image attachment mounted", () => {
		const sessionId = "remote-image-only";
		const transcript = new TranscriptStore();
		const entry: TranscriptMessage = {
			id: "assistant-image",
			source: "remote",
			message: {
				blockId: "assistant-image",
				kind: "assistant",
				text: "",
				attachments: [{ attachmentId: "attachment-1", mime: "image/png", size: 3 }],
			},
			status: "complete",
		};
		transcript.replace(sessionId, [entry]);

		const html = renderToStaticMarkup(
			createElement(Thread, {
				sessionId,
				transcript,
				getAttachment: async () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
			}),
		);

		expect(html).toContain("thread-image-grid");
		expect(html).not.toContain("thread-empty");
	});
});
