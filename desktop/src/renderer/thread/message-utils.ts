import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import type { RemoteBlock } from "../../../../packages/coding-agent/src/remote/protocol";
import type { TranscriptMessage } from "../session";

export type VisibleRole = "user" | "assistant" | "tool" | "system" | "hidden";

export interface AssistantTextPart {
	index: number;
	text: string;
}

export interface AssistantToolCallPart {
	index: number;
	call: ToolCall;
}

export function visibleRole(entry: TranscriptMessage): VisibleRole {
	if (entry.source === "remote") {
		switch ((entry.message as RemoteBlock).kind) {
			case "user":
				return "user";
			case "assistant":
				return "assistant";
			case "tool":
				return "tool";
			case "diff":
			case "system":
				return "system";
		}
	}
	const message = entry.message as AgentMessage;
	switch (message.role) {
		case "user":
			return "user";
		case "assistant":
			return "assistant";
		case "toolResult":
		case "bashExecution":
		case "pythonExecution":
			return "tool";
		case "branchSummary":
		case "compactionSummary":
			return "system";
		case "custom":
		case "hookMessage":
			return message.display ? "system" : "hidden";
		default:
			return "hidden";
	}
}

function textFromContent(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	const parts: string[] = [];
	for (const block of value) {
		if (typeof block !== "object" || block === null || !("type" in block) || !("text" in block)) continue;
		const candidate = block as { type: unknown; text: unknown };
		if (candidate.type === "text" && typeof candidate.text === "string") parts.push(candidate.text);
	}
	return parts.join("");
}

export function visibleText(entry: TranscriptMessage): string {
	if (entry.source === "remote") return (entry.message as RemoteBlock).text;
	const message = entry.message as AgentMessage;
	switch (message.role) {
		case "user":
			return textFromContent(message.content);
		case "assistant":
			return message.content.filter(block => block.type === "text").map(block => block.text).join("");
		case "toolResult":
			return textFromContent(message.content);
		case "bashExecution":
			return `${message.command}\n${message.output}`;
		case "pythonExecution":
			return `${message.code}\n${message.output}`;
		case "branchSummary":
			return message.summary;
		case "compactionSummary":
			return message.shortSummary || message.summary;
		case "custom":
		case "hookMessage":
			return message.display ? textFromContent(message.content) : "";
		default:
			return "";
	}
}

export function assistantTextParts(entry: TranscriptMessage | undefined): AssistantTextPart[] {
	if (!entry) return [];
	if (entry.source === "remote") {
		const remote = entry.message as RemoteBlock;
		return remote.kind === "assistant" ? [{ index: 0, text: remote.text }] : [];
	}
	const message = entry.message as AgentMessage;
	if (message.role !== "assistant") return [];
	const parts: AssistantTextPart[] = [];
	message.content.forEach((block, index) => {
		if (block.type === "text") parts.push({ index, text: block.text });
	});
	return parts;
}

export function assistantToolCallParts(entry: TranscriptMessage | undefined): AssistantToolCallPart[] {
	if (!entry || entry.source === "remote") return [];
	const message = entry.message as AgentMessage;
	if (message.role !== "assistant") return [];
	const parts: AssistantToolCallPart[] = [];
	message.content.forEach((block, index) => {
		if (block.type === "toolCall") parts.push({ index, call: block });
	});
	return parts;
}

export function assistantToolCalls(entry: TranscriptMessage | undefined): ToolCall[] {
	return assistantToolCallParts(entry).map(part => part.call);
}

export function isToolEntry(entry: TranscriptMessage | undefined): boolean {
	return entry !== undefined && visibleRole(entry) === "tool";
}

export function roughEntryLength(entry: TranscriptMessage | undefined): number {
	if (!entry) return 0;
	if (entry.source === "remote") return (entry.message as RemoteBlock).text.length;
	const message = entry.message as AgentMessage;
	switch (message.role) {
		case "user":
			return typeof message.content === "string" ? message.content.length : message.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
		case "assistant":
			return message.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
		case "toolResult":
			return message.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
		case "bashExecution":
			return message.output.length + message.command.length;
		case "pythonExecution":
			return message.output.length + message.code.length;
		case "branchSummary":
			return message.summary.length;
		case "compactionSummary":
			return (message.shortSummary || message.summary).length;
		case "custom":
		case "hookMessage":
			return message.display ? textFromContent(message.content).length : 0;
		default:
			return 0;
	}
}

export function toolCallName(call: ToolCall): string {
	const name = call.name.trim();
	return name || "工具";
}

export function toolIntent(call: ToolCall): string {
	const intent = call.intent?.trim();
	if (intent) return intent;
	const args = call.arguments;
	const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
	if (path) return `${toolCallName(call)} · ${path}`;
	const command = typeof args.command === "string" ? args.command : undefined;
	if (command) return command;
	return toolCallName(call);
}

export function localToolResult(entry: TranscriptMessage | undefined): {
	name: string;
	error: boolean;
	state: "running" | "done" | "error";
	text: string;
	details: unknown;
} | undefined {
	if (!entry || entry.source !== "local") return undefined;
	const message = entry.message as AgentMessage;
	if (message.role === "toolResult") {
		return {
			name: message.toolName,
			error: message.isError,
			state: message.isError ? "error" : "done",
			text: textFromContent(message.content),
			details: message.details,
		};
	}
	if (message.role === "bashExecution") {
		const error = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);
		return {
			name: "bash",
			error,
			state: error ? "error" : message.exitCode === undefined ? "running" : "done",
			text: message.output,
			details: { command: message.command, exitCode: message.exitCode, truncated: message.truncated },
		};
	}
	if (message.role === "pythonExecution") {
		const error = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);
		return {
			name: "python",
			error,
			state: error ? "error" : message.exitCode === undefined ? "running" : "done",
			text: message.output,
			details: { code: message.code, exitCode: message.exitCode, truncated: message.truncated },
		};
	}
	return undefined;
}

export function localToolName(entry: TranscriptMessage | undefined): string | undefined {
	if (!entry || entry.source !== "local") return undefined;
	const message = entry.message as AgentMessage;
	if (message.role === "toolResult") return message.toolName;
	if (message.role === "bashExecution") return "bash";
	if (message.role === "pythonExecution") return "python";
	return undefined;
}

export function localToolError(entry: TranscriptMessage | undefined): boolean | undefined {
	if (!entry || entry.source !== "local") return undefined;
	const message = entry.message as AgentMessage;
	if (message.role === "toolResult") return message.isError;
	if (message.role === "bashExecution" || message.role === "pythonExecution") {
		if (message.cancelled) return true;
		return message.exitCode === undefined ? undefined : message.exitCode !== 0;
	}
	return undefined;
}

export function remoteTool(entry: TranscriptMessage | undefined): {
	name: string;
	intent: string;
	summary: string;
	state: "running" | "done" | "error" | "timeout";
	text: string;
} | undefined {
	if (!entry || entry.source !== "remote") return undefined;
	const block = entry.message as RemoteBlock;
	if (block.kind !== "tool") return undefined;
	return {
		name: block.title || "工具",
		intent: block.intent || "",
		summary: block.summary || "",
		state: block.state || "running",
		text: block.text,
	};
}

export function safeJson(value: unknown): string {
	try {
		const json = JSON.stringify(value, null, 2);
		return json ?? "";
	} catch {
		return "";
	}
}
