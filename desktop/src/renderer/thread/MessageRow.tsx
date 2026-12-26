import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, ToolCall } from "@oh-my-pi/pi-ai";
import type { RemoteBlock } from "../../../../packages/coding-agent/src/remote/protocol";
import type { SessionConnection, ToolActivity, TranscriptMessage, TranscriptStore } from "../session";
import { Icon } from "../Icon";
import { formatDuration } from "../panels/format";
import { taskReceipt } from "./task-receipt";
import { MarkdownBody, type MarkdownBodyHandle } from "./MarkdownBody";
import { ImagePreview } from "./ImagePreview";
import {
	findThreadFileLinks,
	parseThreadFileTarget,
	threadFileHref,
	type ThreadFileMatch,
	type ThreadFileTarget,
} from "./file-links";
import { findExplicitUserFileReferences, prepareUserMessagePreview, type UserMessagePreview } from "./user-message";
import "./user-message-preview.css";
import {
	assistantTextParts,
	assistantToolCallParts,
	assistantToolCalls,
	localToolError,
	localToolName,
	localToolResult,
	remoteTool,
	safeJson,
	toolIntent,
	visibleRole,
	visibleText,
} from "./message-utils";

export interface TimelineRow {
	key: string;
	messageId?: string;
	assistantIds: string[];
	toolResultIds: string[];
}

function useLiveEntry(
	sessionId: string,
	messageId: string,
	transcript: TranscriptStore,
	onTextDelta: (entry: TranscriptMessage) => void,
): TranscriptMessage | undefined {
	const [entry, setEntry] = useState(() => transcript.getMessage(sessionId, messageId));
	const entryRef = useRef(entry);
	const onDelta = useRef(onTextDelta);
	onDelta.current = onTextDelta;
	useLayoutEffect(() => {
		entryRef.current = transcript.getMessage(sessionId, messageId);
		setEntry(entryRef.current);
		return transcript.subscribeMessage(sessionId, messageId, next => {
			if (!next) return;
			entryRef.current = next;
			onDelta.current(next);
			setEntry(next);
		});
	}, [messageId, sessionId, transcript]);
	return entry;
}

function assistantCallResults(
	call: ToolCall,
	resultIds: readonly string[],
	results: ReadonlyMap<string, TranscriptMessage | undefined>,
): string | undefined {
	for (const id of resultIds) {
		const result = results.get(id);
		if (!result || result.source !== "local") continue;
		const message = result.message as AgentMessage;
		if (message.role === "toolResult" && message.toolCallId === call.id) return id;
	}
	return undefined;
}

function iconForTool(name: string): "terminal" | "search" | "file" | "edit" | "wrench" {
	if (/(?:bash|shell|exec|terminal|command)/i.test(name)) return "terminal";
	if (/(?:search|grep|find)/i.test(name)) return "search";
	if (/(?:read|file|list)/i.test(name)) return "file";
	if (/(?:edit|write|patch)/i.test(name)) return "edit";
	return "wrench";
}

function FilePathLink({
	label,
	target,
	onOpenFile,
}: {
	label: string;
	target: ThreadFileTarget;
	onOpenFile?: (target: ThreadFileTarget) => void;
}) {
	return (
		<a
			className="thread-file-link"
			href={threadFileHref(target)}
			onClick={event => {
				event.preventDefault();
				event.stopPropagation();
				onOpenFile?.(target);
			}}
		>
			{label}
		</a>
	);
}

function FileOpenAction({ path, onOpenFile }: { path?: string; onOpenFile?: (target: ThreadFileTarget) => void }) {
	const target = path ? parseThreadFileTarget(path) : undefined;
	if (!path || !target || !onOpenFile) return null;
	return (
		<a
			className="thread-tool-file-link"
			href={threadFileHref(target)}
			title={path}
			aria-label={`在当前项目打开 ${path}`}
			onClick={event => {
				event.preventDefault();
				event.stopPropagation();
				onOpenFile(target);
			}}
		>
			<Icon name="file" size={13} />
		</a>
	);
}

function FileLinkedText({
	text,
	onOpenFile,
	directPath,
}: {
	text: string;
	onOpenFile?: (target: ThreadFileTarget) => void;
	directPath?: string;
}) {
	const directTarget = directPath ? parseThreadFileTarget(directPath) : undefined;
	if (onOpenFile && directPath && directTarget) {
		const start = text.lastIndexOf(directPath);
		if (start < 0)
			return (
				<>
					{text} · <FilePathLink label={directPath} target={directTarget} onOpenFile={onOpenFile} />
				</>
			);
		return (
			<>
				{text.slice(0, start)}
				<FilePathLink label={directPath} target={directTarget} onOpenFile={onOpenFile} />
				{text.slice(start + directPath.length)}
			</>
		);
	}
	const matches = onOpenFile ? findThreadFileLinks(text) : [];
	if (matches.length === 0) return text;
	const parts: ReactNode[] = [];
	let offset = 0;
	for (const match of matches) {
		if (match.start > offset) parts.push(text.slice(offset, match.start));
		const label = text.slice(match.start, match.end);
		parts.push(
			<FilePathLink
				key={`${match.start}-${match.end}`}
				label={label}
				target={match.target}
				onOpenFile={onOpenFile}
			/>,
		);
		offset = match.end;
	}
	if (offset < text.length) parts.push(text.slice(offset));
	return parts;
}

function UserMessageText({ text, onOpenFile }: { text: string; onOpenFile?: (target: ThreadFileTarget) => void }) {
	const matches = onOpenFile ? findExplicitUserFileReferences(text) : [];
	if (matches.length === 0) return text;
	const parts: ReactNode[] = [];
	let offset = 0;
	for (const match of matches) {
		if (match.start > offset) parts.push(text.slice(offset, match.start));
		parts.push(
			<FilePathLink
				key={`${match.start}-${match.end}`}
				label={text.slice(match.start, match.end)}
				target={match.target}
				onOpenFile={onOpenFile}
			/>,
		);
		offset = match.end;
	}
	if (offset < text.length) parts.push(text.slice(offset));
	return parts;
}

function toolFilePath(args: unknown): string | undefined {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
	const record = args as Record<string, unknown>;
	return typeof record.path === "string"
		? record.path
		: typeof record.file_path === "string"
			? record.file_path
			: undefined;
}

function imageParts(entry: TranscriptMessage): ImageContent[] {
	if (entry.source !== "local") return [];
	const message = entry.message as AgentMessage;
	if (
		message.role !== "user" &&
		message.role !== "assistant" &&
		!(message.role === "custom" && message.customType === "async-result")
	)
		return [];
	if (typeof message.content === "string") return [];
	return message.content.filter(
		(block): block is ImageContent =>
			block.type === "image" && /^image\/(?:avif|gif|jpeg|png|webp)$/i.test(block.mimeType) && block.data.length > 0,
	);
}

function ImageAttachments({ images }: { images: readonly ImageContent[] }) {
	if (images.length === 0) return null;
	return (
		<div className="thread-image-grid">
			{images.map((image, index) => (
				<ImagePreview
					key={`${image.mimeType}-${index}`}
					src={`data:${image.mimeType};base64,${image.data}`}
					alt={`图片附件 ${index + 1}`}
				/>
			))}
		</div>
	);
}

function RemoteImageAttachments({
	attachments,
	getAttachment,
}: {
	attachments: NonNullable<RemoteBlock["attachments"]>;
	getAttachment?: SessionConnection["getAttachment"];
}) {
	const supported = attachments.filter(attachment => /^image\//i.test(attachment.mime));
	const attachmentKey = supported
		.map(attachment => `${attachment.attachmentId}:${attachment.mime}:${attachment.size}`)
		.join("\u0000");
	const [images, setImages] = useState<Record<string, Blob>>({});
	const imagesRef = useRef(new Set<string>());
	const [loading, setLoading] = useState(false);
	const [failed, setFailed] = useState(false);
	const [retry, setRetry] = useState(0);

	useEffect(() => {
		if (!getAttachment || supported.length === 0) return;
		const controller = new AbortController();
		setLoading(true);
		setFailed(false);
		void (async () => {
			for (const attachment of supported) {
				if (controller.signal.aborted) return;
				if (imagesRef.current.has(attachment.attachmentId)) continue;
				try {
					const image = await getAttachment(attachment.attachmentId, controller.signal);
					if (controller.signal.aborted) return;
					imagesRef.current.add(attachment.attachmentId);
					setImages(previous => ({ ...previous, [attachment.attachmentId]: image }));
				} catch {
					if (!controller.signal.aborted) setFailed(true);
				}
			}
			if (!controller.signal.aborted) setLoading(false);
		})();
		return () => controller.abort();
	}, [attachmentKey, getAttachment, retry]);

	if (supported.length === 0) return null;
	if (!getAttachment) {
		return (
			<div className="thread-image-grid">
				<span className="thread-image-status" role="status">
					远程图片暂不可用
				</span>
			</div>
		);
	}
	return (
		<div className="thread-image-grid">
			{supported.map((attachment, index) => {
				const image = images[attachment.attachmentId];
				if (!image) return null;
				return (
					<LoadedRemoteImage
						key={attachment.attachmentId}
						blob={image}
						alt={attachment.name || `远程图片附件 ${index + 1}`}
					/>
				);
			})}
			{loading && (
				<span className="thread-image-status" role="status">
					<Icon name="loader" size={14} /> 正在读取远程图片
				</span>
			)}
			{failed && (
				<button
					className="thread-image-status"
					type="button"
					onClick={() => {
						setFailed(false);
						setRetry(value => value + 1);
					}}
				>
					<Icon name="refresh" size={14} /> 图片读取失败，重试
				</button>
			)}
		</div>
	);
}

function LoadedRemoteImage({ blob, alt }: { blob: Blob; alt: string }) {
	const [src, setSrc] = useState("");
	useEffect(() => {
		const next = URL.createObjectURL(blob);
		setSrc(next);
		return () => URL.revokeObjectURL(next);
	}, [blob]);
	return src ? <ImagePreview src={src} alt={alt} /> : null;
}

function UserMessageContent({
	text,
	preview,
	onOpenFile,
	onCopy,
	copied,
}: {
	text: string;
	preview: UserMessagePreview;
	onOpenFile?: (target: ThreadFileTarget) => void;
	onCopy: () => void;
	copied: boolean;
}) {
	const [expanded, setExpanded] = useState(false);
	if (!preview.collapsed) {
		return (
			<div className="thread-user-text">
				<UserMessageText text={text} onOpenFile={onOpenFile} />
			</div>
		);
	}

	const references: ThreadFileMatch[] = [];
	const seen = new Set<string>();
	if (onOpenFile) {
		for (const match of findExplicitUserFileReferences(text)) {
			const key = `${match.target.path}\u0000${match.target.line ?? ""}\u0000${match.target.column ?? ""}\u0000${match.target.endLine ?? ""}`;
			if (seen.has(key)) continue;
			seen.add(key);
			references.push(match);
		}
	}
	const shownReferences = references.slice(0, 3);

	return (
		<div className="thread-user-text thread-user-message-long">
			<div className="thread-user-message-body">
				<UserMessageText text={expanded ? text : preview.preview} onOpenFile={onOpenFile} />
			</div>
			{!expanded && shownReferences.length > 0 && (
				<div className="thread-user-message-references" aria-label="消息中的文件定位">
					<span className="thread-user-message-references-label">文件定位</span>
					{shownReferences.map(match => (
						<FilePathLink
							key={`${match.start}-${match.end}`}
							label={text.slice(match.start, match.end)}
							target={match.target}
							onOpenFile={onOpenFile}
						/>
					))}
					{references.length > shownReferences.length && (
						<span className="thread-user-message-more">+{references.length - shownReferences.length}</span>
					)}
				</div>
			)}
			<div className="thread-user-message-controls">
				<span className="thread-user-message-summary">
					完整消息 · {preview.lineCount} 行 · {preview.characterCount} 字符
				</span>
				<button
					className="thread-user-message-control"
					onClick={() => setExpanded(value => !value)}
					aria-expanded={expanded}
				>
					{expanded ? "收起" : "展开全文"}
				</button>
				<button className="thread-user-message-control" onClick={onCopy}>
					{copied ? "已复制" : "复制全文"}
				</button>
			</div>
		</div>
	);
}

interface ToolAction {
	contentIndex: number;
	call?: ToolCall;
	activity?: ToolActivity;
	partialArguments?: string[];
}

function ToolGroup({
	assistantIds,
	resultIds,
	sessionId,
	transcript,
	onOpenFile,
}: {
	assistantIds: readonly string[];
	resultIds: readonly string[];
	sessionId: string;
	transcript: TranscriptStore;
	onOpenFile?: (target: ThreadFileTarget) => void;
}) {
	const [expanded, setExpanded] = useState(false);
	const assistantKey = assistantIds.join("\u0000");
	const resultKey = resultIds.join("\u0000");
	const [assistantEntries, setAssistantEntries] = useState(
		() => new Map(assistantIds.map(id => [id, transcript.getMessage(sessionId, id)])),
	);
	const [resultEntries, setResultEntries] = useState(
		() => new Map(resultIds.map(id => [id, transcript.getMessage(sessionId, id)])),
	);
	const partialArguments = useRef(new Map<string, Map<number, string[]>>());
	useLayoutEffect(() => {
		const entries = new Map(resultIds.map(id => [id, transcript.getMessage(sessionId, id)]));
		setResultEntries(entries);
		const unsubs = resultIds.map(id =>
			transcript.subscribeMessage(sessionId, id, next => {
				setResultEntries(current => {
					const updated = new Map(current);
					updated.set(id, next);
					return updated;
				});
			}),
		);
		return () => unsubs.forEach(unsub => unsub());
	}, [resultKey, resultIds, sessionId, transcript]);
	useLayoutEffect(() => {
		const entries = new Map(assistantIds.map(id => [id, transcript.getMessage(sessionId, id)]));
		setAssistantEntries(entries);
		const unsubs = assistantIds.map(id => {
			let previous = entries.get(id);
			return transcript.subscribeMessage(sessionId, id, next => {
				if (!next) return;
				const toolStateChanged =
					next.toolCallDelta !== undefined ||
					next.toolCallFinalContentIndex !== undefined ||
					next.toolActivities !== previous?.toolActivities ||
					next.status !== previous?.status;
				if (next.toolCallDelta) {
					const byIndex = partialArguments.current.get(id) ?? new Map<number, string[]>();
					const chunks = byIndex.get(next.toolCallDelta.contentIndex) ?? [];
					chunks.push(next.toolCallDelta.json);
					byIndex.set(next.toolCallDelta.contentIndex, chunks);
					partialArguments.current.set(id, byIndex);
				}
				if (next.toolCallFinalContentIndex !== undefined) {
					partialArguments.current.get(id)?.delete(next.toolCallFinalContentIndex);
				}
				if (next.status === "complete") {
					partialArguments.current.delete(id);
				}
				previous = next;
				if (!toolStateChanged) return;
				setAssistantEntries(current => {
					const updated = new Map(current);
					updated.set(id, next);
					return updated;
				});
			});
		});
		return () => unsubs.forEach(unsub => unsub());
	}, [assistantKey, assistantIds, sessionId, transcript]);
	const actions: ToolAction[] = assistantIds.flatMap(id => {
		const entry = assistantEntries.get(id);
		const calls = assistantToolCallParts(entry);
		const activities = entry?.toolActivities ?? {};
		const used = new Set<string>();
		const usedIndexes = new Set<number>();
		const mapped: ToolAction[] = calls.map(call => {
			const activity = activities[call.call.id];
			if (activity) used.add(call.call.id);
			usedIndexes.add(call.index);
			return {
				contentIndex: call.index,
				call: call.call,
				activity,
				partialArguments: partialArguments.current.get(id)?.get(call.index),
			};
		});
		for (const [callId, activity] of Object.entries(activities)) {
			if (!used.has(callId)) mapped.push({ contentIndex: -1, call: undefined, activity });
		}
		for (const [contentIndex, chunks] of partialArguments.current.get(id) ?? []) {
			if (!usedIndexes.has(contentIndex)) mapped.push({ contentIndex, partialArguments: chunks });
		}
		return mapped;
	});
	const calls = actions.filter((action): action is ToolAction & { call: ToolCall } => action.call !== undefined);
	const orphanActivities = actions.filter(
		(action): action is ToolAction & { call?: undefined; activity: ToolActivity } =>
			action.call === undefined && action.activity !== undefined,
	);
	const orphanPartials = actions.filter(
		(action): action is ToolAction & { call?: undefined; activity?: undefined; partialArguments: string[] } =>
			action.call === undefined && action.activity === undefined && action.partialArguments !== undefined,
	);
	const hasActions = calls.length > 0 || orphanActivities.length > 0 || orphanPartials.length > 0;
	if (!hasActions && resultIds.length === 0) return null;
	const matched = new Set<string>();
	const callRows = calls.map(({ call, activity, partialArguments: partial }) => {
		const resultId = assistantCallResults(call, resultIds, resultEntries);
		if (resultId) matched.add(resultId);
		return (
			<ToolCallRow
				key={call.id}
				call={call}
				activity={activity}
				partialArguments={partial}
				resultId={resultId}
				sessionId={sessionId}
				transcript={transcript}
				onOpenFile={onOpenFile}
			/>
		);
	});
	const remaining = resultIds.filter(id => !matched.has(id));
	const categories = new Map<string, { icon: "terminal" | "search" | "file" | "edit" | "wrench"; count: number }>();
	for (const action of actions) {
		const name = action.call?.name ?? action.activity?.toolName ?? "工具";
		const icon = iconForTool(name);
		const current = categories.get(icon);
		categories.set(icon, { icon, count: (current?.count ?? 0) + 1 });
	}
	for (const id of remaining) {
		const entry = resultEntries.get(id);
		const name = localToolName(entry) ?? remoteTool(entry)?.name ?? "工具";
		const icon = iconForTool(name);
		const current = categories.get(icon);
		categories.set(icon, { icon, count: (current?.count ?? 0) + 1 });
	}
	const matchedResults = calls.map(({ call, activity }) => {
		const resultId = assistantCallResults(call, resultIds, resultEntries);
		const resultEntry = resultId ? resultEntries.get(resultId) : undefined;
		const remoteResult = remoteTool(resultEntry);
		return {
			activity,
			entry: resultEntry,
			remoteResult,
		};
	});
	const failures =
		matchedResults.filter(
			({ activity, entry, remoteResult }) =>
				activity?.state === "error" ||
				localToolError(entry) === true ||
				remoteResult?.state === "error" ||
				remoteResult?.state === "timeout",
		).length +
		orphanActivities.filter(({ activity }) => activity.state === "error").length +
		remaining.filter(id => {
			const result = localToolResult(resultEntries.get(id));
			const remote = remoteTool(resultEntries.get(id));
			return result?.error || remote?.state === "error" || remote?.state === "timeout";
		}).length;
	const running =
		matchedResults.filter(
			({ activity, entry, remoteResult }) =>
				remoteResult?.state === "running" ||
				(!entry && activity?.state !== "complete" && activity?.state !== "error") ||
				(Boolean(entry && !remoteResult && localToolError(entry) === undefined) &&
					activity?.state !== "complete" &&
					activity?.state !== "error"),
		).length +
		orphanActivities.filter(({ activity }) => activity.state === "running").length +
		orphanPartials.length +
		remaining.filter(id => remoteTool(resultEntries.get(id))?.state === "running").length;
	const operationCount = actions.length + remaining.length;
	const currentCall =
		[...calls].reverse().find(({ activity }) => activity?.state === "running" || activity === undefined) ??
		calls.at(-1);
	const currentCallIntent = currentCall ? currentCall.activity?.intent || toolIntent(currentCall.call) : undefined;
	const currentActivity = orphanActivities.at(-1);
	const currentResult = remaining
		.map(id => remoteTool(resultEntries.get(id)))
		.filter((result): result is NonNullable<typeof result> => result !== undefined)
		.at(-1);
	const currentLocalResult = remaining
		.map(id => localToolName(resultEntries.get(id)))
		.filter((name): name is string => name !== undefined)
		.at(-1);
	const currentIntent =
		currentCallIntent ||
		currentActivity?.activity.intent ||
		(orphanPartials.length > 0 ? "工具参数生成中" : "") ||
		currentResult?.intent ||
		currentResult?.summary ||
		currentLocalResult ||
		"";
	const currentFilePath = currentCall
		? (toolFilePath(currentCall.activity?.args) ?? toolFilePath(currentCall.call.arguments))
		: currentActivity
			? toolFilePath(currentActivity.activity.args)
			: undefined;
	return (
		<div className={`thread-tool-group${failures > 0 ? " has-errors" : ""}`} aria-label="工具活动">
			<div className="thread-tool-group-header">
				<button
					className="thread-tool-group-summary"
					onClick={() => setExpanded(value => !value)}
					aria-expanded={expanded}
				>
					<Icon name="wrench" size={14} />
					<strong>{operationCount} 项操作</strong>
					<span className="thread-tool-category-counts">
						{[...categories.values()].map(category => (
							<span key={category.icon}>
								<Icon name={category.icon} size={12} /> {category.count}
							</span>
						))}
					</span>
					<span className="thread-tool-group-intent">{currentIntent}</span>
					<span className={`thread-tool-group-state${failures ? " is-error" : running ? " is-running" : ""}`}>
						{failures > 0 ? `${failures} 项失败` : running > 0 ? `${running} 项运行中` : "全部完成"}
					</span>
					<Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} />
				</button>
				<FileOpenAction path={currentFilePath} onOpenFile={onOpenFile} />
			</div>
			{expanded && (
				<div className="thread-tool-list">
					{callRows}
					{orphanActivities.map(({ activity }) => (
						<ToolActivityRow key={activity.toolCallId} activity={activity} onOpenFile={onOpenFile} />
					))}
					{orphanPartials.map(({ contentIndex, partialArguments: chunks }) => (
						<PartialToolCallRow key={contentIndex} chunks={chunks} />
					))}
					{remaining.map(id => (
						<ToolResultRow
							key={id}
							messageId={id}
							sessionId={sessionId}
							transcript={transcript}
							onOpenFile={onOpenFile}
						/>
					))}
				</div>
			)}
		</div>
	);
}

function ToolCallRow({
	call,
	activity,
	partialArguments,
	resultId,
	sessionId,
	transcript,
	onOpenFile,
}: {
	call: ToolCall;
	activity?: ToolActivity;
	partialArguments?: string[];
	resultId?: string;
	sessionId: string;
	transcript: TranscriptStore;
	onOpenFile?: (target: ThreadFileTarget) => void;
}) {
	const [expanded, setExpanded] = useState(false);
	const update = useCallback((_entry: TranscriptMessage) => {}, []);
	const subscribedResult = useLiveEntry(sessionId, resultId ?? "", transcript, update);
	const resultEntry = resultId ? subscribedResult : undefined;
	const result = localToolResult(resultEntry) ?? remoteTool(resultEntry);
	const error =
		activity?.state === "error" ||
		(result ? ("error" in result ? result.error : result.state === "error" || result.state === "timeout") : false);
	const running =
		(!result || ("state" in result && result.state === "running")) &&
		activity?.state !== "complete" &&
		activity?.state !== "error";
	const iconName = iconForTool(call.name);
	const partialJson = expanded ? partialArguments?.join("") : undefined;
	const filePath = toolFilePath(activity?.args) ?? toolFilePath(call.arguments);
	const intent = activity?.intent || toolIntent(call);

	return (
		<div className={`thread-tool${error ? " is-error" : running ? " is-running" : " is-done"}`}>
			<div className="thread-tool-header">
				<button
					className="thread-tool-summary"
					onClick={() => setExpanded(value => !value)}
					aria-expanded={expanded}
				>
					<Icon name={iconName} size={14} />
					<span className="thread-tool-intent">{intent}</span>
					{error ? (
						<Icon name="x" size={13} title="失败" />
					) : running ? (
						<Icon name="loader" size={13} title="运行中" />
					) : null}
					<Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} />
				</button>
				<FileOpenAction path={filePath} onOpenFile={onOpenFile} />
			</div>
			{expanded && (
				<div className="thread-tool-detail">
					<div className="thread-tool-detail-label">{partialArguments?.length ? "参数（生成中）" : "参数"}</div>
					<pre>
						{partialJson !== undefined ? (
							<FileLinkedText
								text={`${partialJson.slice(0, 24_000)}${partialJson.length > 24_000 ? "\n… 参数已截断" : ""}`}
								directPath={filePath}
								onOpenFile={onOpenFile}
							/>
						) : (
							<FileLinkedText
								text={safeJson(activity?.args ?? call.arguments) || "无参数"}
								directPath={filePath}
								onOpenFile={onOpenFile}
							/>
						)}
					</pre>
					{result && "text" in result && result.text && (
						<>
							<div className="thread-tool-detail-label">输出</div>
							<pre>
								<FileLinkedText
									text={`${result.text.slice(0, 24_000)}${result.text.length > 24_000 ? "\n… 输出已截断" : ""}`}
									onOpenFile={onOpenFile}
								/>
							</pre>
						</>
					)}
					{result && "summary" in result && result.summary && (
						<p className="thread-tool-summary-text">
							<FileLinkedText text={result.summary} onOpenFile={onOpenFile} />
						</p>
					)}
					{activity?.partialResult !== undefined && (
						<pre>
							<FileLinkedText text={safeJson(activity.partialResult)} onOpenFile={onOpenFile} />
						</pre>
					)}
				</div>
			)}
		</div>
	);
}

function PartialToolCallRow({ chunks }: { chunks: string[] }) {
	const [expanded, setExpanded] = useState(false);
	const partialJson = expanded ? chunks.join("") : "";
	return (
		<div className="thread-tool is-running">
			<button className="thread-tool-summary" onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
				<Icon name="wrench" size={14} />
				<span className="thread-tool-intent">工具参数生成中</span>
				<Icon name="loader" size={13} title="运行中" />
				<Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} />
			</button>
			{expanded && (
				<div className="thread-tool-detail">
					<div className="thread-tool-detail-label">参数片段</div>
					<pre>
						{partialJson.slice(0, 24_000)}
						{partialJson.length > 24_000 ? "\n… 参数已截断" : ""}
					</pre>
				</div>
			)}
		</div>
	);
}

function ToolActivityRow({
	activity,
	onOpenFile,
}: {
	activity: ToolActivity;
	onOpenFile?: (target: ThreadFileTarget) => void;
}) {
	const failed = activity.state === "error";
	const running = activity.state === "running";
	const [expanded, setExpanded] = useState(false);
	const filePath = toolFilePath(activity.args);
	return (
		<div className={`thread-tool${failed ? " is-error" : running ? " is-running" : " is-done"}`}>
			<div className="thread-tool-header">
				<button
					className="thread-tool-summary"
					onClick={() => setExpanded(value => !value)}
					aria-expanded={expanded}
				>
					<Icon name={iconForTool(activity.toolName)} size={14} />
					<span className="thread-tool-intent">{activity.intent || activity.toolName}</span>
					{failed ? (
						<Icon name="x" size={13} title="失败" />
					) : running ? (
						<Icon name="loader" size={13} title="运行中" />
					) : null}
					<Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} />
				</button>
				<FileOpenAction path={filePath} onOpenFile={onOpenFile} />
			</div>
			{expanded && (
				<div className="thread-tool-detail">
					<div className="thread-tool-detail-label">参数</div>
					<pre>
						<FileLinkedText
							text={safeJson(activity.args) || "无参数"}
							directPath={filePath}
							onOpenFile={onOpenFile}
						/>
					</pre>
					{activity.partialResult !== undefined && (
						<>
							<div className="thread-tool-detail-label">部分结果</div>
							<pre>
								<FileLinkedText text={safeJson(activity.partialResult)} onOpenFile={onOpenFile} />
							</pre>
						</>
					)}
				</div>
			)}
		</div>
	);
}

function ToolResultRow({
	messageId,
	sessionId,
	transcript,
	onOpenFile,
}: {
	messageId: string;
	sessionId: string;
	transcript: TranscriptStore;
	onOpenFile?: (target: ThreadFileTarget) => void;
}) {
	const [entry, setEntry] = useState(() => transcript.getMessage(sessionId, messageId));
	const [expanded, setExpanded] = useState(false);
	useLayoutEffect(() => {
		setEntry(transcript.getMessage(sessionId, messageId));
		return transcript.subscribeMessage(sessionId, messageId, next => setEntry(next));
	}, [messageId, sessionId, transcript]);
	const local = localToolResult(entry);
	const remote = remoteTool(entry);
	if (!local && !remote) return null;
	const title = remote?.name || local?.name || "工具";
	const failed = local?.error || remote?.state === "error" || remote?.state === "timeout";
	const running = local?.state === "running" || remote?.state === "running" || (!local && !remote?.state);
	const output = local?.text || remote?.text || remote?.summary || "";
	return (
		<div className={`thread-tool${failed ? " is-error" : running ? " is-running" : " is-done"}`}>
			<button className="thread-tool-summary" onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
				<Icon name="wrench" size={14} />
				<span className="thread-tool-intent">{remote?.intent || title}</span>
				<span className="thread-tool-state">
					{failed ? (
						<Icon name="x" size={13} />
					) : running ? (
						<Icon name="loader" size={13} />
					) : (
						<Icon name="check" size={13} />
					)}
					{failed ? "失败" : running ? "运行中" : "完成"}
				</span>
				<Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} />
			</button>
			{expanded && (
				<div className="thread-tool-detail">
					{remote?.intent && (
						<p className="thread-tool-summary-text">
							<FileLinkedText text={remote.intent} onOpenFile={onOpenFile} />
						</p>
					)}
					{output && (
						<pre>
							<FileLinkedText
								text={`${output.slice(0, 24_000)}${output.length > 24_000 ? "\n… 输出已截断" : ""}`}
								onOpenFile={onOpenFile}
							/>
						</pre>
					)}
				</div>
			)}
		</div>
	);
}

function AssistantText({
	index,
	source,
	streaming,
	onOpenLink,
	onOpenFile,
	scrollRoot,
	onHandle,
}: {
	index: number;
	source: string;
	streaming: boolean;
	onOpenLink?: (href: string) => void;
	onOpenFile?: (target: ThreadFileTarget) => void;
	scrollRoot: HTMLElement | null;
	onHandle: (index: number, handle: MarkdownBodyHandle | null) => void;
}) {
	const setRef = useCallback((handle: MarkdownBodyHandle | null) => onHandle(index, handle), [index, onHandle]);
	return (
		<MarkdownBody
			ref={setRef}
			source={source}
			streaming={streaming}
			onOpenLink={onOpenLink}
			onOpenFile={onOpenFile}
			scrollRoot={scrollRoot}
		/>
	);
}

function MessageCard({
	messageId,
	sessionId,
	transcript,
	scrollRoot,
	onOpenLink,
	onOpenFile,
	onQuote,
	keepActionsVisible,
	getAttachment,
}: {
	messageId: string;
	sessionId: string;
	transcript: TranscriptStore;
	scrollRoot: HTMLElement | null;
	onOpenLink?: (href: string) => void;
	onOpenFile?: (target: ThreadFileTarget) => void;
	onQuote?: (text: string) => void;
	keepActionsVisible?: boolean;
	getAttachment?: SessionConnection["getAttachment"];
}) {
	const messageRef = useRef<HTMLDivElement>(null);
	const markdownHandles = useRef(new Map<number, MarkdownBodyHandle>());
	const pendingTextDeltas = useRef(new Map<number, string[]>());
	const [selectedText, setSelectedText] = useState("");
	const [copied, setCopied] = useState(false);
	const [sourceByIndex, setSourceByIndex] = useState(() => {
		const entry = transcript.getMessage(sessionId, messageId);
		return new Map(assistantTextParts(entry).map(part => [part.index, part.text]));
	});
	const onEntryUpdate = useCallback((entry: TranscriptMessage) => {
		const startIndex = entry.textBlockStartContentIndex;
		const finalBlock = entry.textBlockFinal;
		if (startIndex !== undefined) {
			pendingTextDeltas.current.delete(startIndex);
			markdownHandles.current.get(startIndex)?.replace("", entry.status === "streaming");
			setSourceByIndex(previous =>
				previous.get(startIndex) === "" ? previous : new Map(previous).set(startIndex, ""),
			);
		} else if (finalBlock !== undefined) {
			pendingTextDeltas.current.delete(finalBlock.contentIndex);
			setSourceByIndex(previous => new Map(previous).set(finalBlock.contentIndex, finalBlock.text));
		} else if (entry.textDelta !== undefined) {
			const index = entry.deltaContentIndex ?? 0;
			const handle = markdownHandles.current.get(index);
			if (handle) handle.append(entry.textDelta);
			else {
				const pending = pendingTextDeltas.current.get(index) ?? [];
				pending.push(entry.textDelta);
				pendingTextDeltas.current.set(index, pending);
				setSourceByIndex(previous => (previous.has(index) ? previous : new Map(previous).set(index, "")));
			}
		} else if (entry.source === "local" && entry.status === "complete") {
			const finalSources = assistantTextParts(entry);
			pendingTextDeltas.current.clear();
			setSourceByIndex(previous => {
				const next = new Map(finalSources.map(part => [part.index, part.text]));
				if (previous.size === next.size && [...next].every(([index, text]) => previous.get(index) === text))
					return previous;
				return next;
			});
		} else if (entry.source === "remote") {
			const remote = entry.message as RemoteBlock;
			if (remote.kind === "assistant") {
				pendingTextDeltas.current.delete(0);
				setSourceByIndex(previous => new Map(previous).set(0, remote.text));
			}
		}
	}, []);
	const entry = useLiveEntry(sessionId, messageId, transcript, onEntryUpdate);

	const bindMarkdown = useCallback((index: number, handle: MarkdownBodyHandle | null) => {
		if (!handle) {
			markdownHandles.current.delete(index);
			return;
		}
		markdownHandles.current.set(index, handle);
		const pending = pendingTextDeltas.current.get(index);
		if (pending) {
			for (const delta of pending) handle.append(delta);
			pendingTextDeltas.current.delete(index);
		}
	}, []);

	if (!entry) return null;
	const role = visibleRole(entry);
	if (role === "hidden") return null;
	const remoteBlock = entry.source === "remote" ? (entry.message as RemoteBlock) : undefined;
	const textParts = assistantTextParts(entry);
	const extraIndexes = [...sourceByIndex.keys()]
		.filter(index => !textParts.some(part => part.index === index))
		.sort((a, b) => a - b);
	const calls = assistantToolCalls(entry);
	const textIndexes = [...new Set([...textParts.map(part => part.index), ...extraIndexes])].sort((a, b) => a - b);
	const userText = role === "user" ? visibleText(entry) : "";
	const userPreview = role === "user" ? prepareUserMessagePreview(userText) : undefined;
	const systemText = role === "system" ? visibleText(entry) : "";
	const receipt = role === "system" ? taskReceipt(entry, systemText) : undefined;
	const localMessage = entry.source === "local" ? (entry.message as AgentMessage) : undefined;
	const errorText =
		localMessage?.role === "assistant" && localMessage.stopReason === "error" ? localMessage.errorMessage : undefined;
	const images = imageParts(entry);
	const copyText = visibleText(entry);
	const fileCallback = entry.source === "local" ? onOpenFile : undefined;
	const showOuterCopy = !(role === "user" && userPreview?.collapsed);
	if (
		role === "assistant" &&
		textIndexes.length === 0 &&
		calls.length === 0 &&
		images.length === 0 &&
		entry.status !== "streaming" &&
		!errorText
	)
		return null;

	const captureSelection = () => {
		const root = messageRef.current;
		const selection = window.getSelection();
		const text = selection?.toString().trim() ?? "";
		if (
			!root ||
			!text ||
			!selection?.anchorNode ||
			!selection.focusNode ||
			!root.contains(selection.anchorNode) ||
			!root.contains(selection.focusNode)
		) {
			setSelectedText("");
			return;
		}
		setSelectedText(text);
	};

	const copyMessage = async () => {
		try {
			await navigator.clipboard.writeText(copyText);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1400);
		} catch {
			setCopied(false);
		}
	};
	const quoteText = (selectedText || copyText).trim();

	return (
		<div
			className={`thread-message thread-message-${role}${entry.status === "streaming" ? " is-streaming" : ""}${selectedText ? " has-selected-quote" : ""}${keepActionsVisible && role === "assistant" && entry.status !== "streaming" ? " is-latest-answer" : ""}`}
			ref={messageRef}
			onMouseUp={captureSelection}
		>
			{role === "user" ? (
				<>
					{(userText || remoteBlock?.sender) && (
						<div className="thread-user-bubble" dir="auto">
							{remoteBlock?.sender && <div className="thread-sender">{remoteBlock.sender}</div>}
							{userText && userPreview && (
								<UserMessageContent
									text={userText}
									preview={userPreview}
									onOpenFile={fileCallback}
									onCopy={() => void copyMessage()}
									copied={copied}
								/>
							)}
						</div>
					)}
					<ImageAttachments images={images} />
					{remoteBlock?.attachments && (
						<RemoteImageAttachments attachments={remoteBlock.attachments} getAttachment={getAttachment} />
					)}
				</>
			) : role === "assistant" ? (
				<div className="thread-assistant-body">
					{textIndexes.map(index => (
						<AssistantText
							key={`text-${index}`}
							index={index}
							source={sourceByIndex.get(index) ?? textParts.find(part => part.index === index)?.text ?? ""}
							streaming={entry.status === "streaming"}
							onOpenLink={onOpenLink}
							onOpenFile={fileCallback}
							scrollRoot={scrollRoot}
							onHandle={bindMarkdown}
						/>
					))}
					{errorText && (
						<div className="thread-error" role="alert">
							{errorText}
						</div>
					)}
					<ImageAttachments images={images} />
					{remoteBlock?.attachments && (
						<RemoteImageAttachments attachments={remoteBlock.attachments} getAttachment={getAttachment} />
					)}
					{entry.status === "streaming" && textIndexes.length === 0 && calls.length === 0 && (
						<div className="thread-thinking">
							<Icon name="loader" size={14} /> 正在思考
						</div>
					)}
				</div>
			) : role === "tool" ? null : receipt ? (
				<section className="thread-task-receipt" aria-label="子 Agent 回传">
					{receipt.jobs.map(job => (
						<header key={job.jobId}>
							<Icon name="agents" size={15} />
							<strong>{job.agentId || job.jobId}</strong>
							<span data-status={job.status}>
								{job.status === "completed"
									? "已完成"
									: job.status === "failed"
										? "失败"
										: job.status === "cancelled"
											? "已取消"
											: "已回传"}
							</span>
							{job.durationMs != null && <small>{formatDuration(job.durationMs)}</small>}
						</header>
					))}
					{receipt.output && (
						<MarkdownBody
							source={receipt.output}
							onOpenFile={fileCallback}
							onOpenLink={onOpenLink}
							scrollRoot={scrollRoot}
						/>
					)}
					<ImageAttachments images={images} />
					<details>
						<summary>原始回传</summary>
						<pre>{systemText}</pre>
					</details>
				</section>
			) : (
				<div className="thread-system-note">
					<div className="thread-system-text">{systemText}</div>
				</div>
			)}
			{(role === "user" || (role === "assistant" && calls.length === 0)) &&
				copyText.trim() &&
				(showOuterCopy || onQuote) && (
					<div className="thread-message-actions">
						{showOuterCopy && (
							<button
								className="thread-message-action"
								onClick={() => void copyMessage()}
								aria-label={copied ? "已复制消息" : "复制消息"}
							>
								<Icon name={copied ? "check" : "copy"} size={13} />
								{copied ? "已复制" : "复制"}
							</button>
						)}
						{onQuote && (
							<button
								className="thread-message-action"
								onMouseDown={event => event.preventDefault()}
								onClick={() => onQuote(quoteText)}
								aria-label={selectedText ? "引用选中内容" : "引用整条消息"}
							>
								<Icon name="chat" size={13} />
								{selectedText ? "引用选中" : "引用"}
							</button>
						)}
					</div>
				)}
		</div>
	);
}

export function MessageRow({
	row,
	isLatest = false,
	sessionId,
	transcript,
	scrollRoot,
	onOpenLink,
	onOpenFile,
	onQuote,
	onMeasure,
	getAttachment,
}: {
	row: TimelineRow;
	isLatest?: boolean;
	sessionId: string;
	transcript: TranscriptStore;
	scrollRoot: HTMLElement | null;
	onOpenLink?: (href: string) => void;
	onOpenFile?: (target: ThreadFileTarget) => void;
	onQuote?: (text: string) => void;
	onMeasure: (key: string, height: number) => void;
	getAttachment?: SessionConnection["getAttachment"];
}) {
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;
		const observer = new ResizeObserver(() => {
			onMeasure(row.key, element.getBoundingClientRect().height);
		});
		observer.observe(element);
		onMeasure(row.key, element.getBoundingClientRect().height);
		return () => observer.disconnect();
	}, [onMeasure, row.key]);
	const primaryEntry = row.messageId ? transcript.getMessage(sessionId, row.messageId) : undefined;
	const firstAssistant =
		row.assistantIds.length > 0 ? transcript.getMessage(sessionId, row.assistantIds[0]!) : undefined;
	const firstTool = row.toolResultIds.length > 0 ? transcript.getMessage(sessionId, row.toolResultIds[0]!) : undefined;
	const entry = primaryEntry ?? firstAssistant ?? firstTool;
	const role = entry ? visibleRole(entry) : "hidden";
	return (
		<div className="thread-row" ref={ref} data-role={role}>
			{row.messageId && (
				<MessageCard
					messageId={row.messageId}
					sessionId={sessionId}
					transcript={transcript}
					scrollRoot={scrollRoot}
					onOpenLink={onOpenLink}
					onOpenFile={onOpenFile}
					onQuote={onQuote}
					keepActionsVisible={isLatest}
					getAttachment={getAttachment}
				/>
			)}
			{row.assistantIds.map(id => (
				<MessageCard
					key={id}
					messageId={id}
					sessionId={sessionId}
					transcript={transcript}
					scrollRoot={scrollRoot}
					onOpenLink={onOpenLink}
					onOpenFile={onOpenFile}
					onQuote={onQuote}
					keepActionsVisible={isLatest}
					getAttachment={getAttachment}
				/>
			))}
			{(row.assistantIds.length > 0 || row.toolResultIds.length > 0) && (
				<ToolGroup
					assistantIds={row.assistantIds}
					resultIds={row.toolResultIds}
					sessionId={sessionId}
					transcript={transcript}
					onOpenFile={entry?.source === "local" ? onOpenFile : undefined}
				/>
			)}
		</div>
	);
}

export function isVisibleTimelineEntry(entry: TranscriptMessage | undefined): boolean {
	return entry !== undefined && visibleRole(entry) !== "hidden";
}
