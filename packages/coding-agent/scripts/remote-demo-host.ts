import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { createRemoteDesktopHost } from "../src/remote/session-host";
import type { AgentSession } from "../src/session/agent-session";
import type { AgentSessionEvent } from "../src/session/agent-session-events";

const MAX_DEMO_TURNS = 250;
const MAX_DEMO_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_DEMO_TEXT_BYTES = 16 * 1024 * 1024;

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "synthetic-echo",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function imageBytes(message: AgentMessage): number {
	if (message.role !== "user" || typeof message.content === "string") return 0;
	return message.content.reduce((total, part) => {
		if (part.type !== "image" || part.data.length === 0 || part.data.length % 4 !== 0) return total;
		const padding = part.data.endsWith("==") ? 2 : part.data.endsWith("=") ? 1 : 0;
		return total + (part.data.length / 4) * 3 - padding;
	}, 0);
}

function textBytes(message: AgentMessage): number {
	if (message.role === "user") {
		const text =
			typeof message.content === "string"
				? message.content
				: message.content
						.filter(part => part.type === "text")
						.map(part => part.text)
						.join("\n");
		return Buffer.byteLength(text, "utf8");
	}
	if (message.role === "assistant") {
		return Buffer.byteLength(
			message.content
				.filter(part => part.type === "text")
				.map(part => part.text)
				.join("\n"),
			"utf8",
		);
	}
	return 0;
}

export function createDemoHost(screenshot: ImageContent) {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const messageIds = new WeakMap<AgentMessage, string>();
	let sessionId = randomUUID();
	function initialMessages(): AgentMessage[] {
		const toolCallId = randomUUID();
		return [
			assistant([{ type: "text", text: "这是隔离测试会话。发送任意文本或图片即可收到回声。" }], "stop"),
			assistant(
				[{ type: "toolCall", id: toolCallId, name: "browser", arguments: { action: "screenshot" } }],
				"toolUse",
			),
			{
				role: "toolResult",
				toolCallId,
				toolName: "browser",
				content: [{ type: "text", text: "示例工具截图" }, screenshot],
				isError: false,
				timestamp: Date.now(),
			},
		];
	}
	let openingMessages = initialMessages();
	let messages = [...openingMessages];
	let retainedImageBytes = 0;
	let retainedTextBytes = 0;
	let retainedTurns = 0;

	function echo(content: string | (TextContent | ImageContent)[]): void {
		const text =
			typeof content === "string"
				? content
				: content
						.filter(part => part.type === "text")
						.map(part => part.text)
						.join("\n");
		const user: AgentMessage = {
			role: "user",
			content: typeof content === "string" ? content : content.map(part => ({ ...part })),
			timestamp: Date.now(),
		};
		const response = assistant([{ type: "text", text: text || "已收到图片。" }], "stop");
		messages = [...messages, user, response];
		retainedImageBytes += imageBytes(user);
		retainedTextBytes += textBytes(user) + textBytes(response);
		retainedTurns++;
		while (
			retainedTurns > MAX_DEMO_TURNS ||
			retainedImageBytes > MAX_DEMO_IMAGE_BYTES ||
			retainedTextBytes > MAX_DEMO_TEXT_BYTES
		) {
			const oldestUser = messages[openingMessages.length];
			const oldestResponse = messages[openingMessages.length + 1];
			if (!oldestUser || oldestUser.role !== "user" || !oldestResponse) break;
			retainedImageBytes -= imageBytes(oldestUser);
			retainedTextBytes -= textBytes(oldestUser) + textBytes(oldestResponse);
			messages = [...openingMessages, ...messages.slice(openingMessages.length + 2)];
			retainedTurns--;
		}
		for (const listener of listeners) listener({ type: "message_end", message: response });
	}

	// Only the AgentSession/model boundary is synthetic. Use the real host for projection and actions.
	const session = {
		get messages() {
			return messages;
		},
		agent: {
			get state() {
				return { messages };
			},
			peekSteeringQueue: () => [],
			peekFollowUpQueue: () => [],
			peekUndeliveredQueuedMessages: () => [],
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => "remote-demo",
			getHeader: () => ({ title: "测试回声" }),
			getEntry: () => undefined,
			getBranch: () =>
				messages.map(message => {
					let id = messageIds.get(message);
					if (!id) {
						id = randomUUID();
						messageIds.set(message, id);
					}
					return { type: "message", message, id };
				}),
			getUsageStatistics: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
		},
		tokenRate: { rate: () => null },
		isStreaming: false,
		isRunActive: false,
		getContextUsage: () => undefined,
		configuredThinkingLevel: () => undefined,
		getGoalModeState: () => undefined,
		getAvailableModels: () => [],
		getAvailableEffortSelectors: () => [],
		subscribe(listener: (event: AgentSessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async sendCustomMessage() {},
		async sendUserMessage(content: string | (TextContent | ImageContent)[]) {
			echo(content);
		},
		async steer(text: string, images?: ImageContent[]) {
			echo(images?.length ? [{ type: "text", text }, ...images] : text);
		},
		async followUp(text: string, images?: ImageContent[]) {
			echo(images?.length ? [{ type: "text", text }, ...images] : text);
		},
		async abort() {},
	};

	return createRemoteDesktopHost(session as unknown as AgentSession, {
		getAsk: () => undefined,
		answerAsk: () => false,
		getAgents: () => [],
		getTodos: () => [],
		createSession: async authorization => {
			if (authorization && !authorization.isAuthorized()) return undefined;
			sessionId = randomUUID();
			openingMessages = initialMessages();
			messages = [...openingMessages];
			retainedImageBytes = 0;
			retainedTextBytes = 0;
			retainedTurns = 0;
			return sessionId;
		},
		onControlRequest: () => console.log("收到控制申请，请在所有者手机上处理。"),
	});
}
