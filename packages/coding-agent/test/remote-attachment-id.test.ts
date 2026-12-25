import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RemoteDesktopController } from "../src/remote/desktop-controller";
import { createRemoteDesktopHost } from "../src/remote/session-host";
import type { RemoteActor, RemoteDesktopFrame, RemoteSessionResponse } from "../src/remote/protocol";
import type { AgentSession } from "../src/session/agent-session";

const sessionId = "550e8400-e29b-41d4-a716-446655440000";
const owner: RemoteActor = {
	connectionId: "attachment-reader",
	identityId: "attachment-owner",
	deviceId: "attachment-phone",
	name: "Owner",
};

function response(
	frames: RemoteDesktopFrame[],
	type: RemoteSessionResponse["type"],
): RemoteSessionResponse | undefined {
	const frame = frames.findLast(
		candidate =>
			candidate.type === "deliver" && candidate.to === owner.connectionId && candidate.payload.type === type,
	);
	return frame?.type === "deliver" ? frame.payload : undefined;
}

describe("remote attachment IDs", () => {
	test("keeps long second-tool image IDs short, stable, distinct, and readable through the host and controller", async () => {
		const callId = (tail: string) => `call_${"x".repeat(40)}|${tail.repeat(45)}`;
		const firstCallId = callId("a");
		const secondCallId = callId("b");
		expect(firstCallId).toHaveLength(91);
		expect(secondCallId).toHaveLength(91);
		expect(Buffer.byteLength(`${sessionId}:m:0:tool:${encodeURIComponent(secondCallId)}:0`, "utf8")).toBeGreaterThan(
			128,
		);

		const images = [
			Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x01]),
			Uint8Array.from([0xff, 0xd8, 0xff, 0x02]),
			Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x03]),
		];
		const imageBlock = (index: number) => ({
			type: "image" as const,
			mimeType: index === 2 ? "image/webp" : "image/png",
			data: Buffer.from(images[index]!).toString("base64"),
		});
		const messages = [
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Reading two images." },
					{ type: "toolCall", id: firstCallId, name: "read", arguments: { path: "first.png" } },
					{ type: "toolCall", id: secondCallId, name: "read", arguments: { path: "second.webp" } },
				],
				timestamp: 1,
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: firstCallId,
				toolName: "read",
				content: [imageBlock(0), imageBlock(1)],
				isError: false,
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: secondCallId,
				toolName: "read",
				content: [imageBlock(2)],
				isError: false,
				timestamp: 3,
			},
		] as unknown as AgentMessage[];

		const session = {
			sessionManager: {
				getSessionId: () => sessionId,
				getCwd: () => "/tmp/remote-attachment-id",
				getHeader: () => ({ title: "Attachment ID regression" }),
				getUsageStatistics: () => ({
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
				}),
				getBranch: () => [],
				getEntry: () => undefined,
				branchNavigationRevision: 0,
			},
			messages,
			isStreaming: false,
			isRunActive: false,
			tokenRate: { rate: () => null },
			getContextUsage: () => undefined,
			configuredThinkingLevel: () => undefined,
			subscribe: () => () => {},
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			getGoalModeState: () => undefined,
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const snapshot = host.getSnapshot();
		const attachments = snapshot.blocks.flatMap(block => block.attachments ?? []);
		expect(attachments).toHaveLength(images.length);
		expect(new Set(attachments.map(attachment => attachment.attachmentId)).size).toBe(images.length);
		expect(attachments.every(attachment => Buffer.byteLength(attachment.attachmentId, "utf8") <= 128)).toBe(true);
		expect(host.getSnapshot().blocks.flatMap(block => block.attachments ?? [])).toEqual(attachments);

		for (const [index, attachment] of attachments.entries()) {
			const resolved = await host.getAttachment?.(attachment.attachmentId, 0, 128 * 1024);
			expect(resolved).toMatchObject({
				mime: attachment.mime,
				size: images[index]!.byteLength,
			});
			expect(resolved?.bytes).toEqual(images[index]);
		}

		const frames: RemoteDesktopFrame[] = [];
		const controller = new RemoteDesktopController({
			host,
			identityId: "attachment-owner",
			deviceId: "attachment-desktop",
			instanceId: "attachment-instance",
			send: frame => frames.push(frame),
		});
		controller.start();
		const registration = frames.findLast(frame => frame.type === "register");
		if (registration?.type !== "register") throw new Error("desktop registration was not sent");
		controller.receive({ v: 1, type: "ok", id: registration.id });
		controller.receive({
			v: 1,
			type: "request",
			from: owner,
			payload: { type: "subscribe", id: "subscribe", sessionId },
		});
		await new Promise(resolve => setTimeout(resolve, 0));

		for (const [index, attachment] of attachments.entries()) {
			const requestId = `attachment-${index}`;
			controller.receive({
				v: 1,
				type: "request",
				from: owner,
				payload: { type: "attachment", id: requestId, sessionId, attachmentId: attachment.attachmentId, offset: 0 },
			});
			await new Promise(resolve => setTimeout(resolve, 0));
			const chunk = response(frames, "attachment_chunk");
			expect(chunk).toMatchObject({
				type: "attachment_chunk",
				id: requestId,
				attachmentId: attachment.attachmentId,
				mime: attachment.mime,
				size: images[index]!.byteLength,
				offset: 0,
			});
			expect(chunk?.type).toBe("attachment_chunk");
			if (chunk?.type === "attachment_chunk") {
				expect(Buffer.from(chunk.data, "base64")).toEqual(Buffer.from(images[index]!));
			}
		}
		controller.dispose();
	});
});
