import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createRemoteDesktopHost, type RemoteSessionUi } from "../src/remote/session-host";
import type { AgentSession } from "../src/session/agent-session";
import type { SessionEntry } from "../src/session/session-entries";

function entry(id: string, message: AgentMessage, parentId: string | null): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(1).toISOString(),
		message,
	} as SessionEntry;
}

function makeHost(branch: SessionEntry[], messages: AgentMessage[]) {
	const session = {
		sessionManager: {
			getSessionId: () => "history-session",
			getCwd: () => "/tmp/project",
			getHeader: () => ({ title: "history fixture" }),
			getBranch: () => branch,
			getEntry: (entryId: string) => branch.find(candidate => candidate.id === entryId),
			getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
		},
		messages,
		isStreaming: false,
		isRunActive: false,
		obfuscator: undefined,
		agent: {
			state: { messages: [] },
			peekSteeringQueue: () => [],
			peekFollowUpQueue: () => [],
			peekUndeliveredQueuedMessages: () => [],
		},
		tokenRate: { rate: () => null },
		getContextUsage: () => undefined,
		configuredThinkingLevel: () => undefined,
		getAvailableModels: () => [],
		getAvailableEffortSelectors: () => [],
		getGoalModeState: () => undefined,
	} as unknown as AgentSession;
	const ui: RemoteSessionUi = {
		getAsk: () => undefined,
		answerAsk: () => false,
		getAgents: () => [],
		getTodos: () => [],
	};
	return createRemoteDesktopHost(session, ui);
}

describe("remote history projection", () => {
	test("a reset boundary invalidates old cursors and advances the remote projection revision", async () => {
		const oldMessages = Array.from(
			{ length: 101 },
			(_, index) => ({ role: "user", content: "before-clear-" + index, timestamp: index }) as AgentMessage,
		);
		oldMessages.push({
			role: "user",
			content: [
				{ type: "text", text: "clear attachment" },
				{ type: "image", mimeType: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") },
			],
			timestamp: 101,
		} as AgentMessage);
		const branch: SessionEntry[] = [];
		for (const [index, message] of oldMessages.entries()) {
			branch.push(entry(`old-entry-${index}`, message, branch.at(-1)?.id ?? null));
		}
		const host = makeHost(branch, oldMessages);
		const oldSnapshot = host.getSnapshot();
		const oldCursor = oldSnapshot.before;
		const oldRevision = oldSnapshot.branchRevision;
		const oldAttachmentId = oldSnapshot.blocks.flatMap(block => block.attachments ?? [])[0]?.attachmentId;
		expect(oldCursor).toBeDefined();
		expect(oldAttachmentId).toBeDefined();
		expect(await host.getAttachment?.(oldAttachmentId!, 0, 1)).toBeDefined();

		const resetId = "reset-entry";
		branch.push({
			type: "reset_boundary",
			id: resetId,
			parentId: branch.at(-1)!.id,
			timestamp: new Date(102).toISOString(),
		} as SessionEntry);
		const postClear = { role: "user", content: "after clear", timestamp: 102 } as AgentMessage;
		branch.push(entry("after-clear", postClear, resetId));
		const current = host.getSnapshot();

		expect(current.blocks.map(block => block.text)).toEqual(["after clear"]);
		expect(current.before).toBeUndefined();
		expect(await host.getAttachment?.(oldAttachmentId!, 0, 1)).toBeUndefined();
		expect(current.branchRevision).toBeGreaterThan(oldRevision ?? -1);
		expect(host.getBranchRevision?.()).toBe(current.branchRevision);
		expect(await host.getHistory?.(oldCursor, 50)).toMatchObject({ stale: true });
	});

	test("evicted multipart assistant, user, and tool images remain readable and reset-isolated", async () => {
		const imageCount = 67;
		const imageSize = 1024 * 1024;
		const image = (value: number) => ({
			type: "image" as const,
			mimeType: "image/png",
			data: Buffer.alloc(imageSize, value).toString("base64"),
		});
		const assistant = {
			role: "assistant",
			content: [{ type: "text", text: "Here are the results." }, image(17), image(18)],
			timestamp: 0,
		} as unknown as AgentMessage;
		const toolCall = {
			role: "assistant",
			content: [{ type: "toolCall", id: "image-call", name: "read", arguments: { path: "sample.png" } }],
			timestamp: 0,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const toolResult = {
			role: "toolResult",
			toolCallId: "image-call",
			toolName: "read",
			content: [image(200)],
			isError: false,
			timestamp: 1,
		} as unknown as AgentMessage;
		const userImages = Array.from(
			{ length: imageCount - 3 },
			(_, index) =>
				({
					role: "user",
					content: [{ type: "text", text: "image" }, image(index % 251)],
					timestamp: index + 2,
				}) as AgentMessage,
		);
		const messages = [assistant, toolCall, toolResult, ...userImages];
		const branch = messages.map((message, index) =>
			entry(`image-entry-${index}`, message, index > 0 ? `image-entry-${index - 1}` : null),
		);
		const host = makeHost(branch, messages);
		const snapshot = host.getSnapshot();
		const attachments = snapshot.blocks.flatMap(block => block.attachments ?? []);
		expect(attachments).toHaveLength(imageCount);

		for (const [index, attachment] of attachments.entries()) {
			const chunk = await host.getAttachment?.(attachment.attachmentId, 0, 1);
			expect(chunk?.size).toBe(imageSize);
			const expectedByte = index === 0 ? 17 : index === 1 ? 18 : index === 2 ? 200 : (index - 3) % 251;
			expect(chunk?.bytes).toEqual(Uint8Array.of(expectedByte));
		}

		const oldAttachmentId = attachments[0]!.attachmentId;
		branch.push({
			type: "reset_boundary",
			id: "eviction-reset",
			parentId: branch.at(-1)!.id,
			timestamp: new Date(100).toISOString(),
		} as SessionEntry);
		const afterReset = { role: "user", content: "After reset", timestamp: 100 } as AgentMessage;
		branch.push(entry("after-reset", afterReset, "eviction-reset"));
		expect(host.getSnapshot().blocks.map(block => block.text)).toEqual(["After reset"]);
		expect(await host.getAttachment?.(oldAttachmentId, 0, 1)).toBeUndefined();
	});
});
