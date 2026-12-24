import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message, UserContentBlock } from "@oh-my-pi/pi-ai";
import { formatSessionHistoryMarkdown } from "../session/session-history-format";
import type { CustomMessage, HookMessage } from "../session/transcript/messages";
import { obfuscateMessages, obfuscateToolArguments } from "../secrets/message-transform";
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { RemoteBlock, RemoteRewindPoint } from "./protocol";

const MAX_REMOTE_BLOCKS = 100;
const MAX_REMOTE_IMAGE_BYTES = 32 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Native TUI routes task completions to their child-agent cards/receipts, not
 * the Main transcript. Keep non-task jobs from a mixed delivery visible.
 */
function withoutTaskAsyncResultJobs(message: AgentMessage): AgentMessage | undefined {
	if (message.role !== "custom" || message.customType !== "async-result" || !isRecord(message.details)) return message;
	const jobs =
		Array.isArray(message.details.jobs) && message.details.jobs.length > 0 ? message.details.jobs : [message.details];
	const visibleJobs = jobs.filter(job => !isRecord(job) || job.type !== "task");
	if (visibleJobs.length === 0) return undefined;
	if (visibleJobs.length === jobs.length) return message;
	return { ...message, details: { ...message.details, jobs: visibleJobs } };
}

function taskResultReceipt(message: Extract<AgentMessage, { role: "toolResult" }>): AgentMessage {
	if (message.toolName !== "task") return message;
	const details = isRecord(message.details) ? message.details : undefined;
	const outcomes: string[] = [];
	const addOutcome = (value: unknown): void => {
		if (!isRecord(value)) return;
		const agent = typeof value.agent === "string" ? value.agent.trim() : "";
		const id = typeof value.id === "string" ? value.id.trim() : "";
		const identity = agent && id ? `${agent} (${id})` : agent || id;
		const status =
			value.aborted === true
				? "stopped"
				: (typeof value.error === "string" && value.error.length > 0) ||
					  (typeof value.exitCode === "number" && value.exitCode !== 0)
					? "failed"
					: typeof value.status === "string"
						? value.status
						: "done";
		outcomes.push(`${identity ? `${identity} ` : ""}${status}`);
	};
	if (details && Array.isArray(details.results)) {
		for (const result of details.results) addOutcome(result);
	}
	if (outcomes.length === 0 && details && Array.isArray(details.progress)) {
		for (const progress of details.progress) addOutcome(progress);
	}
	if (outcomes.length === 0 && details && isRecord(details.async)) {
		const state = typeof details.async.state === "string" ? details.async.state : message.isError ? "failed" : "done";
		const ids = Array.isArray(details.async.jobIds)
			? details.async.jobIds.filter((id): id is string => typeof id === "string")
			: typeof details.async.jobId === "string"
				? [details.async.jobId]
				: [];
		outcomes.push(`${state}${ids.length > 0 ? ` · ${ids.join(", ")}` : ""}`);
	}
	if (outcomes.length === 0) outcomes.push(message.isError ? "failed" : "done");
	return { ...message, content: [{ type: "text", text: `[task] ${outcomes.join("; ")}` }] };
}

function decodedBase64Length(data: string): number | undefined {
	if (data.length === 0 || data.length % 4 !== 0) return undefined;
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	const size = (data.length / 4) * 3 - padding;
	return size > 0 && size <= MAX_REMOTE_IMAGE_BYTES ? size : undefined;
}

function visibleMessage(message: AgentMessage): boolean {
	if (message.role === "developer") return false;
	if (message.role === "user" && message.parentIrc) return false;
	if (message.role === "hookMessage") return message.display !== false;
	if (message.role === "custom") {
		return (
			message.display !== false &&
			!["irc:incoming", "irc:relay"].includes(message.customType) &&
			(!message.excludeFromContext || message.customType === "remote:sender")
		);
	}
	if (message.role === "bashExecution" || message.role === "pythonExecution") {
		return !message.excludeFromContext;
	}
	return true;
}

function safeCustomMessage(message: CustomMessage | HookMessage, obfuscator?: SecretObfuscator): AgentMessage {
	if (!obfuscator?.obfuscates()) return message;
	const redact = (value: string): string => obfuscator.obfuscate(value);
	const content =
		typeof message.content === "string"
			? redact(message.content)
			: (message.content as UserContentBlock[]).map(part =>
					part.type === "text" ? { ...part, text: redact(part.text) } : part,
				);
	const details =
		message.details && typeof message.details === "object"
			? obfuscateToolArguments(obfuscator, message.details as Record<string, unknown>)
			: message.details;
	return { ...message, content, details } as AgentMessage;
}

function safeMessages(
	messages: readonly AgentMessage[],
	obfuscator?: SecretObfuscator,
	taskResultMode?: "receipt",
): Array<{ original: AgentMessage; safe: AgentMessage }> {
	const visible = messages.flatMap(original => {
		const projected = taskResultMode === "receipt" ? withoutTaskAsyncResultJobs(original) : original;
		if (!projected || !visibleMessage(projected)) return [];
		const safeMessage =
			taskResultMode === "receipt" && projected.role === "toolResult" ? taskResultReceipt(projected) : projected;
		return [
			{
				original,
				safe:
					safeMessage.role === "custom" || safeMessage.role === "hookMessage"
						? safeCustomMessage(safeMessage, obfuscator)
						: safeMessage,
			},
		];
	});
	if (!obfuscator?.obfuscates()) return visible;
	const wireRows = visible.filter(
		row =>
			row.safe.role === "user" ||
			row.safe.role === "assistant" ||
			row.safe.role === "toolResult" ||
			row.safe.role === "developer",
	);
	const obfuscated = obfuscateMessages(
		obfuscator,
		wireRows.map(row => row.safe as Message),
	);
	for (let index = 0; index < wireRows.length; index++) wireRows[index]!.safe = obfuscated[index] as AgentMessage;
	return visible;
}

function messageKind(message: AgentMessage): RemoteBlock["kind"] {
	switch (message.role) {
		case "user":
			return "user";
		case "assistant":
			return message.content.some(part => part.type === "toolCall") ? "tool" : "assistant";
		case "toolResult":
		case "bashExecution":
		case "pythonExecution":
			return "tool";
		default:
			return "system";
	}
}

function messageImages(message: AgentMessage): Array<{ mimeType: string; data: string }> {
	if (
		message.role !== "user" &&
		message.role !== "assistant" &&
		message.role !== "toolResult" &&
		message.role !== "custom" &&
		message.role !== "hookMessage"
	) {
		return [];
	}
	if (typeof message.content === "string") return [];
	return message.content.flatMap(part =>
		part.type === "image" ? [{ mimeType: part.mimeType, data: part.data }] : [],
	);
}

function assistantToolResultIds(messages: readonly AgentMessage[]): Set<string> {
	const resultIds = new Set(messages.flatMap(message => (message.role === "toolResult" ? [message.toolCallId] : [])));
	return new Set(
		messages.flatMap(message =>
			message.role === "assistant"
				? message.content.flatMap(part => (part.type === "toolCall" && resultIds.has(part.id) ? [part.id] : []))
				: [],
		),
	);
}

type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;
type AssistantContent = AssistantMessage["content"][number];
type AssistantSegment =
	| { kind: "text"; position: number; content: AssistantContent[] }
	| { kind: "image"; position: number; content: AssistantContent[] }
	| { kind: "tool"; position: number; call: Extract<AssistantContent, { type: "toolCall" }> };

function assistantSegments(message: AssistantMessage): AssistantSegment[] {
	const segments: AssistantSegment[] = [];
	for (const [position, part] of message.content.entries()) {
		if (part.type === "text" && part.text.trim()) {
			const previous = segments.at(-1);
			if (previous?.kind === "text") previous.content.push(part);
			else segments.push({ kind: "text", position, content: [part] });
		} else if (part.type === "image") {
			const previous = segments.at(-1);
			if (previous?.kind === "image") previous.content.push(part);
			else segments.push({ kind: "image", position, content: [part] });
		} else if (part.type === "toolCall") {
			segments.push({ kind: "tool", position, call: part });
		}
	}
	return segments;
}

function assistantSegmentMessage(message: AssistantMessage, content: AssistantContent[]): AssistantMessage {
	return { ...message, content };
}

function assistantSegmentBlockId(messageId: string, segment: AssistantSegment, index: number): string {
	// The first segment keeps the message ID. As streaming adds later segments,
	// the existing block therefore remains stable; single-segment messages keep
	// their historical wire ID.
	if (index === 0) return messageId;
	if (segment.kind === "tool") return `${messageId}:tool:${encodeURIComponent(segment.call.id)}`;
	return `${messageId}:${segment.kind}:${segment.position}`;
}

function userDisplayText(message: Extract<AgentMessage, { role: "user" }>): string {
	if (typeof message.content === "string") return message.content.trim();
	return message.content
		.map(part => {
			if (part.type === "text") return part.text;
			if (part.type === "image") return "";
			if (part.type === "audio") return "[audio]";
			return "[video]";
		})
		.filter(Boolean)
		.join("\n")
		.trim();
}

function rewindTargetKind(message: AgentMessage): RemoteRewindPoint["targetKind"] {
	if (message.role === "user") return "user";
	if (message.role === "assistant") return "assistant";
	if (message.role === "toolResult" || message.role === "bashExecution" || message.role === "pythonExecution")
		return "tool";
	return "system";
}

function rewindContentKinds(message: AgentMessage, text: string): RemoteRewindPoint["contentKinds"] {
	const kinds = new Set<NonNullable<RemoteRewindPoint["contentKinds"]>[number]>();
	const content = "content" in message ? message.content : undefined;
	if (typeof content === "string") {
		if (content) kinds.add("text");
	} else if (Array.isArray(content)) {
		for (const part of content) {
			if (part.type === "image") kinds.add("image");
			else if (part.type === "text") kinds.add("text");
		}
	} else if (text) {
		kinds.add("text");
	}
	if (/```/.test(text)) kinds.add("code");
	if (/^(?:\+\+\+|---|@@ |diff --git )/m.test(text)) kinds.add("diff");
	return kinds.size > 0 ? [...kinds] : undefined;
}

function displayText(
	message: AgentMessage,
	toolResultIndex: ReadonlyMap<string, Extract<AgentMessage, { role: "toolResult" }>>,
	obfuscator?: SecretObfuscator,
): string {
	if (message.role === "user") return userDisplayText(message);
	if (message.role === "custom" && message.customType === "remote:sender") {
		return typeof message.content === "string" ? message.content : "[Remote action]";
	}
	if (message.role === "custom" && message.excludeFromContext && message.display !== false) {
		const content =
			typeof message.content === "string"
				? message.content
				: message.content
						.filter(part => part.type === "text")
						.map(part => (part.type === "text" ? part.text : ""))
						.join("\n");
		return content ? `[${message.customType}] ${content}` : `[${message.customType}]`;
	}
	const text = formatSessionHistoryMarkdown([message], {
		audience: "human",
		watchedRoles: true,
		expandToolIO: true,
		expandEditDiffs: true,
		toolResultIndex,
		transformExpandedToolIO: obfuscator?.obfuscates() ? text => obfuscator.obfuscate(text) : undefined,
	}).trim();
	const syntheticRole =
		message.role === "assistant"
			? "**agent**:\n"
			: message.role === "bashExecution" || message.role === "pythonExecution"
				? "**user**:\n"
				: undefined;
	return syntheticRole && text.startsWith(syntheticRole) ? text.slice(syntheticRole.length).trim() : text;
}

/** Turn only user-visible transcript messages into bounded, secret-redacted remote blocks. */
export function projectRemoteMessages(options: {
	sessionId: string;
	messages: readonly AgentMessage[];
	messageIds?: ReadonlyMap<AgentMessage, string>;
	messageEntryIds?: ReadonlyMap<AgentMessage, string>;
	rewindPointForEntry?: (
		entryId: string | undefined,
		blockId: string,
	) => { pointId: string; navigable: boolean; reason?: string };
	streaming?: boolean;
	runningToolCallIds?: ReadonlySet<string>;
	obfuscator?: SecretObfuscator;
	taskResultMode?: "receipt";
	before?: number;
	limit?: number;
}): {
	blocks: RemoteBlock[];
	rewindPoints: RemoteRewindPoint[];
	before?: string;
	attachments: Map<string, { mime: string; data: string }>;
} {
	const rows = safeMessages(options.messages, options.obfuscator, options.taskResultMode);
	const safe = rows.map(row => row.safe);
	const safeByOriginal = new Map(rows.map(row => [row.original, row.safe]));
	const toolResults = new Map<string, Extract<AgentMessage, { role: "toolResult" }>>();
	const originalToolResults = new Map<string, AgentMessage>();
	for (const [index, message] of safe.entries()) {
		if (message.role === "toolResult") toolResults.set(message.toolCallId, message);
		if (message.role === "toolResult" && rows[index])
			originalToolResults.set(message.toolCallId, rows[index]!.original);
	}
	const consumedToolResults = assistantToolResultIds(safe);
	const fullBlocks: RemoteBlock[] = [];
	const fullRewindPoints: RemoteRewindPoint[] = [];
	const attachments = new Map<string, { mime: string; data: string }>();
	for (let index = 0; index < safe.length; index++) {
		const message = safe[index]!;
		if (!visibleMessage(message)) continue;
		if (message.role === "toolResult" && consumedToolResults.has(message.toolCallId)) continue;
		const original = rows[index]?.original;
		const messageId = original ? options.messageIds?.get(original) : undefined;
		const blockId = messageId ?? `m:${index}`;

		if (message.role === "assistant") {
			const segments = assistantSegments(message);
			for (const [segmentIndex, segment] of segments.entries()) {
				const segmentBlockId = assistantSegmentBlockId(blockId, segment, segmentIndex);
				let text = "";
				let title: string | undefined;
				let state: RemoteBlock["state"];
				const sourceMessages: Array<{
					original: AgentMessage;
					projected: AgentMessage;
					preview: string;
				}> = [];
				let sourceImages: Array<{ mimeType: string; data: string }> = [];

				if (segment.kind === "text" || segment.kind === "image") {
					const projectedSegment = assistantSegmentMessage(message, segment.content);
					text = segment.kind === "text" ? displayText(projectedSegment, new Map(), options.obfuscator) : "";
					sourceImages = messageImages(projectedSegment);
					if (original) {
						sourceMessages.push({
							original,
							projected: projectedSegment,
							preview: text || (sourceImages.length > 0 ? "[Image attachment]" : "[Message]"),
						});
					}
					if (options.streaming === true && index === safe.length - 1 && segmentIndex === segments.length - 1) {
						state = "running";
					}
				} else {
					const callMessage = assistantSegmentMessage(message, [segment.call]);
					const resultMessage = originalToolResults.get(segment.call.id);
					const result = toolResults.get(segment.call.id);
					text = displayText(callMessage, toolResults, options.obfuscator);
					title = segment.call.name;
					if (resultMessage) {
						const projectedResult = safeByOriginal.get(resultMessage) ?? resultMessage;
						sourceImages = messageImages(projectedResult);
						if (original) {
							sourceMessages.push({
								original,
								projected: callMessage,
								preview: displayText(callMessage, new Map(), options.obfuscator),
							});
						}
						sourceMessages.push({
							original: resultMessage,
							projected: projectedResult,
							preview: displayText(projectedResult, toolResults, options.obfuscator),
						});
						state = options.runningToolCallIds?.has(segment.call.id)
							? "running"
							: result?.isError
								? "error"
								: "done";
					} else if (
						options.runningToolCallIds?.has(segment.call.id) ||
						(options.streaming === true && index === safe.length - 1)
					) {
						state = "running";
					}
				}

				const blockAttachments = sourceImages.flatMap((image, imageIndex) => {
					const size = decodedBase64Length(image.data);
					if (size === undefined) return [];
					const attachmentId = `${options.sessionId}:${segmentBlockId}:${imageIndex}`;
					attachments.set(attachmentId, { mime: image.mimeType, data: image.data });
					return [{ attachmentId, mime: image.mimeType, size }];
				});
				if (!text && blockAttachments.length === 0) continue;

				for (const source of sourceMessages) {
					const sourceId =
						options.messageEntryIds?.get(source.original) ?? options.messageIds?.get(source.original);
					const point = options.rewindPointForEntry?.(sourceId, segmentBlockId);
					if (!point) continue;
					const contentKinds = rewindContentKinds(source.projected, source.preview);
					fullRewindPoints.push({
						blockId: segmentBlockId,
						pointId: point.pointId,
						preview: source.preview,
						targetKind: rewindTargetKind(source.projected),
						...(contentKinds ? { contentKinds } : {}),
						navigable: point.navigable,
						...(point.reason ? { reason: point.reason } : {}),
					});
				}

				fullBlocks.push({
					blockId: segmentBlockId,
					kind: segment.kind === "tool" ? "tool" : "assistant",
					text,
					...(title ? { title } : {}),
					...(state ? { state } : {}),
					...(blockAttachments.length > 0 ? { attachments: blockAttachments } : {}),
				});
			}
			continue;
		}

		const text = displayText(message, toolResults, options.obfuscator);
		const sourceMessages = original ? [{ original, projected: safeByOriginal.get(original) ?? original }] : [];
		const sourceImages = sourceMessages.flatMap(source => messageImages(source.projected));
		for (const { original: sourceMessage, projected: safeSource } of sourceMessages) {
			const sourceId = options.messageEntryIds?.get(sourceMessage) ?? options.messageIds?.get(sourceMessage);
			const point = options.rewindPointForEntry?.(sourceId, blockId);
			if (!point) continue;
			const preview =
				displayText(safeSource, safeSource.role === "assistant" ? new Map() : toolResults, options.obfuscator) ||
				(messageImages(safeSource).length > 0 ? "[Image attachment]" : "[Message]");
			const contentKinds = rewindContentKinds(safeSource, preview);
			fullRewindPoints.push({
				blockId,
				pointId: point.pointId,
				preview,
				targetKind: rewindTargetKind(safeSource),
				...(contentKinds ? { contentKinds } : {}),
				navigable: point.navigable,
				...(point.reason ? { reason: point.reason } : {}),
			});
		}
		const blockAttachments = sourceImages.flatMap((image, imageIndex) => {
			const size = decodedBase64Length(image.data);
			if (size === undefined) return [];
			const attachmentId = `${options.sessionId}:${blockId}:${imageIndex}`;
			attachments.set(attachmentId, { mime: image.mimeType, data: image.data });
			return [{ attachmentId, mime: image.mimeType, size }];
		});
		if (!text && blockAttachments.length === 0) continue;
		const sender =
			message.role === "custom" &&
			message.customType === "remote:sender" &&
			typeof message.details === "object" &&
			message.details !== null &&
			typeof (message.details as Record<string, unknown>).name === "string"
				? ((message.details as Record<string, unknown>).name as string)
				: undefined;
		fullBlocks.push({
			blockId,
			kind: messageKind(message),
			text,
			...(message.role === "toolResult" && message.isError ? { state: "error" as const } : {}),
			...(sender ? { sender } : {}),
			...(blockAttachments.length > 0 ? { attachments: blockAttachments } : {}),
		});
	}

	const limit = Math.max(1, Math.min(MAX_REMOTE_BLOCKS, options.limit ?? MAX_REMOTE_BLOCKS));
	const end = options.before ?? fullBlocks.length;
	const start = Math.max(0, end - limit);
	const blocks = fullBlocks.slice(start, end);
	const visibleAttachmentIds = new Set(
		blocks.flatMap(block => block.attachments?.map(attachment => attachment.attachmentId) ?? []),
	);
	return {
		blocks,
		rewindPoints: fullRewindPoints.filter(point => blocks.some(block => block.blockId === point.blockId)),
		...(start > 0 ? { before: `${options.sessionId}:${start}` } : {}),
		attachments: new Map([...attachments].filter(([attachmentId]) => visibleAttachmentIds.has(attachmentId))),
	};
}
