import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message, UserContentBlock } from "@oh-my-pi/pi-ai";
import { contentToText, formatSessionHistoryMarkdown } from "../session/session-history-format";
import type { CustomMessage, HookMessage } from "../session/transcript/messages";
import { obfuscateMessages, obfuscateToolArguments } from "../secrets/message-transform";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { sanitizeDisplayLine, sanitizeDisplaySingleLine } from "../extensibility/inventory/display-text";
import { shortenPath } from "../utils/render-utils";
import * as path from "node:path";
import type { TodoPhase } from "../tools/details/todo";
import type { RemoteBlock, RemoteRewindPoint, RemoteTodo } from "./protocol";

const MAX_REMOTE_BLOCKS = 100;
const MAX_REMOTE_IMAGE_BYTES = 32 * 1024 * 1024;
// Keep historical IDs unless a source tool/message ID exceeds the relay's limit.
const MAX_REMOTE_ATTACHMENT_ID_BYTES = 128;

function remoteAttachmentId(sessionId: string, blockId: string, imageIndex: number): string {
	const id = `${sessionId}:${blockId}:${imageIndex}`;
	if (Buffer.byteLength(id, "utf8") <= MAX_REMOTE_ATTACHMENT_ID_BYTES) return id;
	return `attachment:${new Bun.CryptoHasher("sha256").update(id).digest("hex").slice(0, 32)}`;
}

function remoteBlockAnchor(blockId: string): string {
	return `sha256:${new Bun.CryptoHasher("sha256").update(blockId).digest("hex").slice(0, 32)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function waitTimedOut(result: Extract<AgentMessage, { role: "toolResult" }> | undefined): boolean {
	return (
		result?.toolName === "wait" &&
		isRecord(result.details) &&
		(result.details.timedOut === true || result.details.expired === true)
	);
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
			!message.excludeFromContext &&
			!["irc:incoming", "irc:relay", "remote:sender"].includes(message.customType)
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

const TOOL_SUMMARY_LIMIT = 112;
const GOAL_SUMMARY_LIMIT = 48;

function safeSummaryPath(args: Record<string, unknown>): string | undefined {
	const value = typeof args.path === "string" && args.path.trim() ? args.path : args.file_path;
	if (typeof value !== "string" || !value.trim()) return undefined;
	const raw = value.trim();
	if (raw.startsWith("agent://")) {
		const target = raw.slice("agent://".length);
		return target !== "." && target !== ".." && /^[a-z0-9_.-]{1,64}$/i.test(target) ? raw : undefined;
	}
	if (path.win32.isAbsolute(raw) && (!path.posix.isAbsolute(raw) || raw.startsWith("//"))) return undefined;
	if (raw.includes("://") || raw.split(/[/\\]/).includes("..")) return undefined;
	const shortened = shortenPath(raw);
	// Absolute paths outside the current home can expose host-only details.
	if (raw.startsWith("/") && !shortened.startsWith("~/")) return undefined;
	return shortened;
}

function readPathSummary(args: Record<string, unknown>): string | undefined {
	const path = safeSummaryPath(args);
	if (!path) return undefined;
	const offset =
		typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset >= 1 ? args.offset : undefined;
	const limit =
		typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0 ? args.limit : undefined;
	if (offset === undefined && limit === undefined) return path;
	const start = offset ?? 1;
	const end = limit === undefined ? undefined : start + limit - 1;
	return `${path}:${start}${end === undefined ? "" : `-${end}`}`;
}

function cleanToolSummary(value: string, obfuscator?: SecretObfuscator, limit = TOOL_SUMMARY_LIMIT): string {
	let cleaned = sanitizeDisplaySingleLine(value).replace(/\s+/g, " ").trim();
	if (obfuscator?.obfuscates()) cleaned = obfuscator.obfuscate(cleaned);
	const chars = Array.from(cleaned);
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : cleaned;
}

function taskSummary(args: Record<string, unknown>): string | undefined {
	const count = Array.isArray(args.tasks)
		? args.tasks.length
		: typeof args.task === "string" && args.task.trim()
			? 1
			: undefined;
	if (count === undefined) return undefined;
	const target =
		typeof args.agent === "string" && /^[a-z0-9_.-]{1,48}$/i.test(args.agent.trim()) ? `给 ${args.agent.trim()}` : "";
	return `委派${target}（${count} 项任务）`;
}

function todoSummary(args: Record<string, unknown>): string | undefined {
	const operations: Record<string, string> = {
		init: "新建待办",
		start: "开始待办",
		done: "完成待办",
		rm: "移除待办",
		drop: "放弃待办",
		append: "添加待办",
		view: "查看待办",
	};
	if (typeof args.op !== "string" || !Object.hasOwn(operations, args.op)) return undefined;
	const count =
		args.op === "init" && Array.isArray(args.list)
			? args.list.reduce(
					(total, phase) => total + (isRecord(phase) && Array.isArray(phase.items) ? phase.items.length : 0),
					0,
				)
			: args.op === "append" && Array.isArray(args.items)
				? args.items.length
				: Array.isArray(args.task)
					? args.task.length
					: typeof args.task === "string"
						? 1
						: undefined;
	const detail = count === undefined ? "" : `（${count} 项）`;
	return `${operations[args.op]}${detail}`;
}

function goalSummary(
	args: Record<string, unknown>,
	result: Extract<AgentMessage, { role: "toolResult" }> | undefined,
): string | undefined {
	const operations: Record<string, string> = {
		create: "启动目标",
		update: "更新目标",
		get: "查看目标",
		pause: "暂停目标",
		resume: "恢复目标",
		complete: "完成目标",
		drop: "放弃目标",
	};
	if (typeof args.op !== "string" || !Object.hasOwn(operations, args.op)) return undefined;

	const resultGoal = isRecord(result?.details) && isRecord(result.details.goal) ? result.details.goal : undefined;
	const objective =
		(args.op === "create" || args.op === "update") && typeof args.objective === "string" && args.objective.trim()
			? args.objective
			: typeof resultGoal?.objective === "string"
				? resultGoal.objective
				: undefined;
	return objective ? `${operations[args.op]}：${objective}` : operations[args.op];
}

function waitSummary(result: Extract<AgentMessage, { role: "toolResult" }> | undefined): string | undefined {
	if (!result || !isRecord(result.details) || result.details.op !== "wait") return undefined;
	const details = result.details;
	if (details.interrupted === true) return "等待被打断";
	if (details.expired === true) return "等待结束，暂无结果";
	const jobs = Array.isArray(details.jobs) ? details.jobs.filter(isRecord) : [];
	if (jobs.length === 0) return details.hasNewOutput === true ? "等待到新输出" : undefined;
	const counts = new Map<string, number>();
	for (const job of jobs) {
		if (
			job.status === "completed" ||
			job.status === "failed" ||
			job.status === "cancelled" ||
			job.status === "running"
		) {
			counts.set(job.status, (counts.get(job.status) ?? 0) + 1);
		}
	}
	const labels = { completed: "完成", failed: "失败", cancelled: "取消", running: "进行中" };
	const outcomes = [...counts].map(([status, count]) => `${count} 项${labels[status as keyof typeof labels]}`);
	return outcomes.length > 0 ? `等待结果：${outcomes.join("，")}` : undefined;
}

function toolBlockSummary(
	toolName: string,
	argsValue: unknown,
	result: Extract<AgentMessage, { role: "toolResult" }> | undefined,
	obfuscator?: SecretObfuscator,
): string | undefined {
	const args = isRecord(argsValue) ? argsValue : {};
	let summary: string | undefined;
	switch (toolName) {
		case "read":
			summary = readPathSummary(args);
			break;
		case "write":
		case "edit":
		case "grep":
		case "glob":
			summary = safeSummaryPath(args);
			break;
		case "changes": {
			const count = Array.isArray(args.changes) ? args.changes.length : undefined;
			const path = safeSummaryPath(args);
			summary = count === undefined ? path : `${count} file${count === 1 ? "" : "s"}${path ? ` in ${path}` : ""}`;
			break;
		}
		case "task":
			summary = taskSummary(args);
			break;
		case "todo":
			summary = todoSummary(args);
			break;
		case "goal":
			summary = goalSummary(args, result);
			break;
		case "wait":
			summary = waitSummary(result);
			break;
	}

	if (result?.isError) {
		const details = isRecord(result.details) ? result.details : undefined;
		const exitCode = details?.exitCode;
		if (typeof exitCode === "number" && Number.isInteger(exitCode)) {
			summary = `${summary ? `${summary} · ` : ""}退出码 ${exitCode}`;
		}
	}
	return summary
		? cleanToolSummary(summary, obfuscator, toolName === "goal" ? GOAL_SUMMARY_LIMIT : TOOL_SUMMARY_LIMIT) ||
				undefined
		: undefined;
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

function editableUserText(message: Extract<AgentMessage, { role: "user" }>): string | undefined {
	if (typeof message.content === "string") return message.content;
	if (message.content.some(part => part.type !== "text" && part.type !== "image")) return undefined;
	return message.content
		.filter((part): part is Extract<UserContentBlock, { type: "text" }> => part.type === "text")
		.map(part => part.text)
		.join("");
}

function customMessageText(message: CustomMessage | HookMessage): string {
	return typeof message.content === "string"
		? message.content
		: message.content
				.filter(part => part.type === "text")
				.map(part => (part.type === "text" ? part.text : ""))
				.join("\n");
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
	if (message.role === "custom" && message.customType === "advisor") {
		const content = customMessageText(message);
		return content ? `[advisor] ${content}` : "[advisor]";
	}
	if (message.role === "custom" && message.excludeFromContext && message.display !== false) {
		const content = customMessageText(message);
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
	cachedMessages?: ReadonlyMap<AgentMessage, { block: RemoteBlock; rewindPoints: readonly RemoteRewindPoint[] }>;
	rewindPointForEntry?: (
		entryId: string | undefined,
		blockId: string,
	) => { pointId: string; navigable: boolean; reason?: string };
	streaming?: boolean;
	runningToolCallIds?: ReadonlySet<string>;
	/** Calls whose available result is only an in-flight tool_execution_update. */
	partialToolCallIds?: ReadonlySet<string>;
	obfuscator?: SecretObfuscator;
	taskResultMode?: "receipt";
	/** Only emit blocks whose source message ID is selected; other messages still supply tool pairing. */
	renderMessageIds?: ReadonlySet<string>;
	onBlockProjected?: (
		block: RemoteBlock,
		source: AgentMessage,
		cacheable: boolean,
		attachmentSource?: AgentMessage,
	) => void;
	targetBlockId?: string;
	before?: number;
	beforeBlockId?: string;
	limit?: number;
}): {
	blocks: RemoteBlock[];
	rewindPoints: RemoteRewindPoint[];
	before?: string;
	beforeBlockId?: string;
	stale?: boolean;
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
	const uncachedSafe = safe.filter((_, index) => !options.cachedMessages?.has(rows[index]!.original));
	const consumedToolResults = assistantToolResultIds(uncachedSafe);
	const fullBlocks: RemoteBlock[] = [];
	const blockSources = new WeakMap<RemoteBlock, AgentMessage>();
	const attachmentSources = new WeakMap<RemoteBlock, AgentMessage>();
	const cacheableBlocks = new WeakSet<RemoteBlock>();
	const fullRewindPoints: RemoteRewindPoint[] = [];
	const attachments = new Map<string, { mime: string; data: string }>();
	for (let index = 0; index < safe.length; index++) {
		const message = safe[index]!;
		if (!visibleMessage(message)) continue;
		if (message.role === "toolResult" && consumedToolResults.has(message.toolCallId)) continue;
		const original = rows[index]?.original;
		const messageId = original ? options.messageIds?.get(original) : undefined;
		if (options.renderMessageIds && (!messageId || !options.renderMessageIds.has(messageId))) continue;
		const blockId = messageId ?? `m:${index}`;
		const cached = original ? options.cachedMessages?.get(original) : undefined;
		if (cached?.block.blockId === blockId) {
			fullBlocks.push(cached.block);
			fullRewindPoints.push(...cached.rewindPoints);
			blockSources.set(cached.block, original!);
			cacheableBlocks.add(cached.block);
			continue;
		}

		if (message.role === "assistant") {
			const segments = assistantSegments(message);
			for (const [segmentIndex, segment] of segments.entries()) {
				const segmentBlockId = assistantSegmentBlockId(blockId, segment, segmentIndex);
				let text = "";
				let title: string | undefined;
				let intent: string | undefined;
				let summary: string | undefined;
				let state: RemoteBlock["state"];
				const sourceMessages: Array<{
					original: AgentMessage;
					projected: AgentMessage;
					preview: string;
				}> = [];
				let sourceImages: Array<{ mimeType: string; data: string }> = [];
				let attachmentSource: AgentMessage | undefined;

				if (segment.kind === "text" || segment.kind === "image") {
					const projectedSegment = assistantSegmentMessage(message, segment.content);
					text = segment.kind === "text" ? displayText(projectedSegment, new Map(), options.obfuscator) : "";
					sourceImages = messageImages(projectedSegment);
					if (sourceImages.length > 0) attachmentSource = original;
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
					intent = segment.call.intent
						? cleanToolSummary(segment.call.intent, options.obfuscator) || undefined
						: undefined;
					if (resultMessage) {
						const projectedResult = safeByOriginal.get(resultMessage) ?? resultMessage;
						sourceImages = messageImages(projectedResult);
						attachmentSource = resultMessage;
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
						// A final result settles this call even if the runtime's active-ID set is stale.
						state = options.partialToolCallIds?.has(segment.call.id)
							? "running"
							: waitTimedOut(result)
								? "timeout"
								: result?.isError
									? "error"
									: "done";
					} else if (
						options.runningToolCallIds?.has(segment.call.id) ||
						(options.streaming === true && index === safe.length - 1)
					) {
						state = "running";
					}
					summary = toolBlockSummary(segment.call.name, segment.call.arguments, result, options.obfuscator);
				}

				const blockAttachments = sourceImages.flatMap((image, imageIndex) => {
					const size = decodedBase64Length(image.data);
					if (size === undefined) return [];
					const attachmentId = remoteAttachmentId(options.sessionId, segmentBlockId, imageIndex);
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

				const block: RemoteBlock = {
					blockId: segmentBlockId,
					kind: segment.kind === "tool" ? "tool" : "assistant",
					text,
					...(title ? { title } : {}),
					...(intent ? { intent } : {}),
					...(summary ? { summary } : {}),
					...(state ? { state } : {}),
					...(blockAttachments.length > 0 ? { attachments: blockAttachments } : {}),
				};
				fullBlocks.push(block);
				if (attachmentSource && blockAttachments.length > 0) attachmentSources.set(block, attachmentSource);
				if (original) {
					blockSources.set(block, original);
					if (
						segments.length === 1 &&
						segment.kind === "text" &&
						sourceImages.length === 0 &&
						state === undefined &&
						blockAttachments.length === 0
					) {
						cacheableBlocks.add(block);
					}
				}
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
			const attachmentId = remoteAttachmentId(options.sessionId, blockId, imageIndex);
			attachments.set(attachmentId, { mime: image.mimeType, data: image.data });
			return [{ attachmentId, mime: image.mimeType, size }];
		});
		const toolResult = message.role === "toolResult" ? message : undefined;
		const toolResultSummary = toolResult
			? cleanToolSummary(contentToText(toolResult.content), options.obfuscator) || undefined
			: undefined;
		const toolResultTitle =
			toolResult && typeof toolResult.toolName === "string" ? toolResult.toolName.trim() || undefined : undefined;
		const toolResultState = toolResult
			? options.partialToolCallIds?.has(toolResult.toolCallId)
				? "running"
				: waitTimedOut(toolResult)
					? "timeout"
					: toolResult.isError
						? "error"
						: "done"
			: undefined;
		const executionTitle =
			message.role === "bashExecution" ? "bash" : message.role === "pythonExecution" ? "python" : undefined;
		const executionSummary =
			executionTitle !== undefined ? cleanToolSummary(text, options.obfuscator) || undefined : undefined;
		const executionState =
			message.role === "bashExecution" || message.role === "pythonExecution"
				? message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0)
					? "error"
					: "done"
				: undefined;
		// An unmatched successful result with no name, text, or attachment cannot
		// communicate anything in the transcript. Do not project its formatting
		// wrapper as a phantom generic "工具" row.
		if (
			toolResult &&
			!toolResultTitle &&
			!toolResultSummary &&
			blockAttachments.length === 0 &&
			toolResultState === "done"
		) {
			continue;
		}
		if (!text && blockAttachments.length === 0) continue;
		const sender = message.role === "user" ? sanitizeDisplayLine(message.remoteSender ?? "") : undefined;
		const senderIdentityId =
			message.role === "user" ? message.remoteSenderIdentityId?.trim() || undefined : undefined;
		const editableText = message.role === "user" ? editableUserText(message) : undefined;
		const block: RemoteBlock = {
			blockId,
			kind: messageKind(message),
			text,
			...(toolResult
				? { title: toolResultTitle, summary: toolResultSummary, state: toolResultState }
				: executionTitle
					? { title: executionTitle, summary: executionSummary, state: executionState }
					: {}),
			...(sender ? { sender } : {}),
			...(senderIdentityId ? { senderIdentityId } : {}),
			...(editableText !== undefined ? { editableText } : {}),
			...(blockAttachments.length > 0 ? { attachments: blockAttachments } : {}),
		};
		fullBlocks.push(block);
		if (original) {
			if (blockAttachments.length > 0) attachmentSources.set(block, original);
			blockSources.set(block, original);
			if (message.role === "user" && blockAttachments.length === 0) cacheableBlocks.add(block);
		}
	}

	const limit = Math.max(1, Math.min(MAX_REMOTE_BLOCKS, options.limit ?? MAX_REMOTE_BLOCKS));
	const beforeBlockIndex =
		options.beforeBlockId === undefined
			? undefined
			: options.beforeBlockId.startsWith("sha256:")
				? fullBlocks.findIndex(block => remoteBlockAnchor(block.blockId) === options.beforeBlockId)
				: fullBlocks.findIndex(block => block.blockId === options.beforeBlockId);
	if (beforeBlockIndex === -1) {
		return { blocks: [], rewindPoints: [], stale: true, attachments: new Map() };
	}
	const end = beforeBlockIndex ?? options.before ?? fullBlocks.length;
	const start = Math.max(0, end - limit);
	const blocks = options.targetBlockId
		? fullBlocks.filter(block => block.blockId === options.targetBlockId)
		: fullBlocks.slice(start, end);
	for (const block of blocks) {
		const source = blockSources.get(block);
		if (source) options.onBlockProjected?.(block, source, cacheableBlocks.has(block), attachmentSources.get(block));
	}
	const visibleAttachmentIds = new Set(
		blocks.flatMap(block => block.attachments?.map(attachment => attachment.attachmentId) ?? []),
	);
	return {
		blocks,
		rewindPoints: fullRewindPoints.filter(point => blocks.some(block => block.blockId === point.blockId)),
		...(!options.targetBlockId && start > 0
			? { before: `${options.sessionId}:${start}`, beforeBlockId: remoteBlockAnchor(fullBlocks[start]!.blockId) }
			: {}),
		attachments: new Map([...attachments].filter(([attachmentId]) => visibleAttachmentIds.has(attachmentId))),
	};
}

/** Project the desktop TODO HUD's phase/task model into Remote's flat wire list. */
export function projectRemoteTodos(phases: readonly TodoPhase[]): RemoteTodo[] {
	return phases.flatMap((phase, phaseIndex) =>
		phase.tasks.map((task, taskIndex) => ({
			id: `${phaseIndex}:${taskIndex}`,
			text: task.content,
			status: task.status,
			phase: phase.name,
		})),
	);
}
