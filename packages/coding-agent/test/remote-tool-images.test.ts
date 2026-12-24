import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { projectRemoteMessages } from "../src/remote/session-projection";

describe("remote tool image projection", () => {
	test("attaches every live and historical tool result image without serializing image bytes as text", () => {
		const assistant = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "read-images",
					name: "read",
					arguments: { path: "screens/main.png" },
				},
			],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const result = {
			role: "toolResult",
			toolCallId: "read-images",
			toolName: "read",
			content: [
				{ type: "text", text: "private image result text" },
				{ type: "image", mimeType: "image/png", data: "AQ==" },
				{ type: "image", mimeType: "image/jpeg", data: "Ag==" },
			],
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage;
		const messages = [assistant, result];
		const options = { sessionId: "session-1", messages };

		for (const projection of [
			projectRemoteMessages({
				...options,
				streaming: true,
				runningToolCallIds: new Set(["read-images"]),
				partialToolCallIds: new Set(["read-images"]),
			}),
			projectRemoteMessages({ ...options, before: 1, limit: 1 }),
		]) {
			expect(projection.blocks).toHaveLength(1);
			expect(projection.blocks[0]).toMatchObject({
				kind: "tool",
				title: "read",
				attachments: [
					{ mime: "image/png", size: 1 },
					{ mime: "image/jpeg", size: 1 },
				],
			});
			expect(projection.blocks[0]?.text).not.toContain("AQ==");
			expect(projection.blocks[0]?.text).not.toContain("Ag==");
			expect(projection.attachments).toEqual(
				new Map([
					[projection.blocks[0]!.attachments![0]!.attachmentId, { mime: "image/png", data: "AQ==" }],
					[projection.blocks[0]!.attachments![1]!.attachmentId, { mime: "image/jpeg", data: "Ag==" }],
				]),
			);
		}
	});
});
