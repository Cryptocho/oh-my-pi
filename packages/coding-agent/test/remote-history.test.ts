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

function makeHost(branch: SessionEntry[], messages: AgentMessage[], sessionId = "history-session") {
	const session = {
		sessionManager: {
			getSessionId: () => sessionId,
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

	test("rehydrates evicted tool images by durable result ID after runtime messages are gone", async () => {
		const branch: SessionEntry[] = [];
		const append = (id: string, message: AgentMessage): void => {
			branch.push(entry(id, message, branch.at(-1)?.id ?? null));
		};
		const image = (value: number) => ({
			type: "image" as const,
			mimeType: "image/png",
			data: Buffer.from([value]).toString("base64"),
		});
		const assistant = {
			role: "assistant",
			content: [{ type: "toolCall", id: "durable-tool", name: "read", arguments: {} }],
			timestamp: 106,
			stopReason: "toolUse",
		} as AgentMessage;
		const toolResult = {
			role: "toolResult",
			toolCallId: "durable-tool",
			toolName: "read",
			content: [image(222)],
			isError: false,
			timestamp: 107,
		} as AgentMessage;
		const runtimeMessages = [assistant, toolResult];
		const host = makeHost(branch, runtimeMessages);
		const initialToolImage = host.getSnapshot().blocks.find(block => block.title === "read")?.attachments?.[0];
		if (!initialToolImage) throw new Error("runtime tool image was not projected");
		for (let index = 0; index < 106; index++) {
			append("older-" + index, {
				role: "user",
				content: [{ type: "text", text: "older " + index }, image(index % 251)],
				timestamp: index,
			} as AgentMessage);
		}
		append("tool-assistant", assistant);
		append("tool-result", toolResult);
		for (let index = 0; index < 98; index++) {
			append("newer-" + index, {
				role: "user",
				content: [{ type: "text", text: "newer " + index }, image((index + 120) % 251)],
				timestamp: index + 108,
			} as AgentMessage);
		}
		runtimeMessages.length = 0;
		const snapshot = host.getSnapshot();
		const toolImage = snapshot.blocks.find(block => block.title === "read")?.attachments?.[0];
		if (!toolImage) throw new Error("persisted tool image was not projected");
		expect(toolImage.attachmentId).toBe(initialToolImage.attachmentId);
		let before = snapshot.before;
		while (before) {
			const page = await host.getHistory?.(before, 50);
			if (!page) break;
			before = page.before;
		}
		const recovered = await host.getAttachment?.(toolImage.attachmentId, 0, 1);
		expect(recovered?.bytes).toEqual(Uint8Array.of(222));
	});

	test("attachment lookup does not pre-cache an empty rewind projection", async () => {
		const message = {
			role: "user",
			content: [
				{ type: "text", text: "rewind attachment" },
				{ type: "image", mimeType: "image/png", data: Buffer.from([7]).toString("base64") },
			],
			timestamp: 1,
		} as AgentMessage;
		const host = makeHost([entry("rewind-attachment", message, null)], [message]);
		const attachment = await host.getAttachment?.("history-session:rewind-attachment:0", 0, 1);
		expect(attachment?.bytes).toEqual(Uint8Array.of(7));
		const point = host.getSnapshot().rewindPoints?.find(point => point.blockId === "rewind-attachment");
		expect(point?.navigable).toBe(true);
	});

	test("keeps custom-message source IDs when transcript content is already shared", () => {
		const content = "custom transcript ".repeat(20_000);
		const message = {
			role: "custom",
			customType: "fixture",
			content,
			display: true,
			timestamp: 1,
		} as AgentMessage;
		const customEntry = {
			type: "custom_message",
			id: "custom-entry",
			parentId: null,
			timestamp: new Date(1).toISOString(),
			customType: "fixture",
			content,
			display: true,
		} as SessionEntry;
		const host = makeHost([customEntry], [message]);
		expect(host.getSnapshot().blocks.map(block => block.blockId)).toContain("custom-entry");
	});

	test("rebuilds evicted hashed attachment sources from paged history", async () => {
		const count = 205;
		const sessionId = `session-${"s".repeat(100)}`;
		const messages = Array.from(
			{ length: count },
			(_, index) =>
				({
					role: "user",
					content: [
						{ type: "text", text: `image ${index}` },
						{ type: "image", mimeType: "image/png", data: Buffer.from([index % 251]).toString("base64") },
					],
					timestamp: index,
				}) as AgentMessage,
		);
		const branch = messages.map((message, index) =>
			entry(`entry-${index}-${"x".repeat(80)}`, message, index > 0 ? `entry-${index - 1}-${"x".repeat(80)}` : null),
		);
		const host = makeHost(branch, messages, sessionId);
		const snapshot = host.getSnapshot();
		const attachments = new Map<string, number>();
		const collectAttachments = (blocks: typeof snapshot.blocks): void => {
			for (const block of blocks) {
				const match = /^image (\d+)$/.exec(block.text);
				if (!match) continue;
				const index = Number(match[1]);
				for (const attachment of block.attachments ?? []) attachments.set(attachment.attachmentId, index);
			}
		};
		collectAttachments(snapshot.blocks);
		let before = snapshot.before;
		while (before) {
			const page = await host.getHistory?.(before, 50);
			if (!page) break;
			collectAttachments(page.blocks);
			before = page.before;
		}
		expect(attachments.size).toBe(count);
		expect(attachments.keys().next().value).toStartWith("attachment:");

		for (const [attachmentId, index] of attachments) {
			const recovered = await host.getAttachment?.(attachmentId, 0, 1);
			expect(recovered?.size).toBe(1);
			expect(recovered?.bytes).toEqual(Uint8Array.of(index % 251));
		}
	});
});
