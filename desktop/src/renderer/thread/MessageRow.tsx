import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import type { RemoteBlock } from "../../../../packages/coding-agent/src/remote/protocol";
import type { ToolActivity, TranscriptMessage, TranscriptStore } from "../session";
import { Icon } from "../Icon";
import { MarkdownBody, type MarkdownBodyHandle } from "./MarkdownBody";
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

function assistantCallResults(call: ToolCall, resultIds: readonly string[], results: ReadonlyMap<string, TranscriptMessage | undefined>): string | undefined {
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
}: {
	assistantIds: readonly string[];
	resultIds: readonly string[];
	sessionId: string;
	transcript: TranscriptStore;
}) {
	const [expanded, setExpanded] = useState(false);
	const assistantKey = assistantIds.join("\u0000");
	const resultKey = resultIds.join("\u0000");
	const [assistantEntries, setAssistantEntries] = useState(() => new Map(assistantIds.map(id => [id, transcript.getMessage(sessionId, id)])));
	const [resultEntries, setResultEntries] = useState(() => new Map(resultIds.map(id => [id, transcript.getMessage(sessionId, id)])));
	const partialArguments = useRef(new Map<string, Map<number, string[]>>());
	useLayoutEffect(() => {
		const entries = new Map(resultIds.map(id => [id, transcript.getMessage(sessionId, id)]));
		setResultEntries(entries);
		const unsubs = resultIds.map(id => transcript.subscribeMessage(sessionId, id, next => {
			setResultEntries(current => {
				const updated = new Map(current);
				updated.set(id, next);
				return updated;
			});
		}));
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
	const orphanActivities = actions.filter((action): action is ToolAction & { call?: undefined; activity: ToolActivity } => action.call === undefined && action.activity !== undefined);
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
		return <ToolCallRow key={call.id} call={call} activity={activity} partialArguments={partial} resultId={resultId} sessionId={sessionId} transcript={transcript} />;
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
	const failures = matchedResults.filter(({ activity, entry, remoteResult }) =>
		activity?.state === "error" || localToolError(entry) === true || remoteResult?.state === "error" || remoteResult?.state === "timeout",
	).length +
		orphanActivities.filter(({ activity }) => activity.state === "error").length +
		remaining.filter(id => {
			const result = localToolResult(resultEntries.get(id));
			const remote = remoteTool(resultEntries.get(id));
			return result?.error || remote?.state === "error" || remote?.state === "timeout";
		}).length;
	const running = matchedResults.filter(({ activity, entry, remoteResult }) =>
		remoteResult?.state === "running" ||
		(!entry && activity?.state !== "complete" && activity?.state !== "error") ||
		(Boolean(entry && !remoteResult && localToolError(entry) === undefined) && activity?.state !== "complete" && activity?.state !== "error"),
	).length +
		orphanActivities.filter(({ activity }) => activity.state === "running").length +
		orphanPartials.length +
		remaining.filter(id => remoteTool(resultEntries.get(id))?.state === "running").length;
	const operationCount = actions.length + remaining.length;
	const currentCall = [...calls].reverse().find(({ activity }) => activity?.state === "running" || activity === undefined) ?? calls.at(-1);
	const currentCallIntent = currentCall ? currentCall.activity?.intent || toolIntent(currentCall.call) : undefined;
	const currentActivity = orphanActivities.at(-1);
	const currentResult = remaining.map(id => remoteTool(resultEntries.get(id))).filter((result): result is NonNullable<typeof result> => result !== undefined).at(-1);
	const currentLocalResult = remaining.map(id => localToolName(resultEntries.get(id))).filter((name): name is string => name !== undefined).at(-1);
	const currentIntent = currentCallIntent || currentActivity?.activity.intent || (orphanPartials.length > 0 ? "工具参数生成中" : "") || currentResult?.intent || currentResult?.summary || currentLocalResult || "";
	return (
		<div className={`thread-tool-group${failures > 0 ? " has-errors" : ""}`} aria-label="工具活动">
			<button className="thread-tool-group-summary" onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
				<Icon name="wrench" size={14} />
				<strong>{operationCount} 项操作</strong>
				<span className="thread-tool-category-counts">
					{[...categories.values()].map(category => (
						<span key={category.icon}><Icon name={category.icon} size={12} /> {category.count}</span>
					))}
				</span>
				<span className="thread-tool-group-intent">{currentIntent}</span>
				<span className={`thread-tool-group-state${failures ? " is-error" : running ? " is-running" : ""}`}>
					{failures > 0 ? `${failures} 项失败` : running > 0 ? `${running} 项运行中` : "全部完成"}
				</span>
				<Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} />
			</button>
			{expanded && (
				<div className="thread-tool-list">
					{callRows}
					{orphanActivities.map(({ activity }) => <ToolActivityRow key={activity.toolCallId} activity={activity} />)}
					{orphanPartials.map(({ contentIndex, partialArguments: chunks }) => <PartialToolCallRow key={contentIndex} chunks={chunks} />)}
					{remaining.map(id => (
						<ToolResultRow key={id} messageId={id} sessionId={sessionId} transcript={transcript} />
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
}: {
	call: ToolCall;
	activity?: ToolActivity;
	partialArguments?: string[];
	resultId?: string;
	sessionId: string;
	transcript: TranscriptStore;
}) {
	const [expanded, setExpanded] = useState(false);
	const update = useCallback((_entry: TranscriptMessage) => {}, []);
	const subscribedResult = useLiveEntry(sessionId, resultId ?? "", transcript, update);
	const resultEntry = resultId ? subscribedResult : undefined;
	const result = localToolResult(resultEntry) ?? remoteTool(resultEntry);
	const error = activity?.state === "error" || (result ? ("error" in result ? result.error : result.state === "error" || result.state === "timeout") : false);
	const running = (!result || ("state" in result && result.state === "running")) && activity?.state !== "complete" && activity?.state !== "error";
	const iconName = iconForTool(call.name);
	const partialJson = expanded ? partialArguments?.join("") : undefined;

	return (
		<div className={`thread-tool${error ? " is-error" : running ? " is-running" : " is-done"}`}>
			<button className="thread-tool-summary" onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
				<Icon name={iconName} size={14} />
				<span className="thread-tool-intent">{activity?.intent || toolIntent(call)}</span>
				{error ? <Icon name="x" size={13} title="失败" /> : running ? <Icon name="loader" size={13} title="运行中" /> : null}
				<Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} />
			</button>
			{expanded && (
				<div className="thread-tool-detail">
					<div className="thread-tool-detail-label">{partialArguments?.length ? "参数（生成中）" : "参数"}</div>
					<pre>
						{partialJson !== undefined
							? `${partialJson.slice(0, 24_000)}${partialJson.length > 24_000 ? "\n… 参数已截断" : ""}`
							: safeJson(activity?.args ?? call.arguments) || "无参数"}
					</pre>
					{result && "text" in result && result.text && (
						<>
							<div className="thread-tool-detail-label">输出</div>
							<pre>{result.text.slice(0, 24_000)}{result.text.length > 24_000 ? "\n… 输出已截断" : ""}</pre>
						</>
					)}
					{result && "summary" in result && result.summary && <p className="thread-tool-summary-text">{result.summary}</p>}
					{activity?.partialResult !== undefined && <pre>{safeJson(activity.partialResult)}</pre>}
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
					<pre>{partialJson.slice(0, 24_000)}{partialJson.length > 24_000 ? "\n… 参数已截断" : ""}</pre>
				</div>
			)}
		</div>
	);
}

function ToolActivityRow({ activity }: { activity: ToolActivity }) {
	const failed = activity.state === "error";
	const running = activity.state === "running";
	const [expanded, setExpanded] = useState(false);
	return (
		<div className={`thread-tool${failed ? " is-error" : running ? " is-running" : " is-done"}`}>
			<button className="thread-tool-summary" onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
				<Icon name={iconForTool(activity.toolName)} size={14} />
				<span className="thread-tool-intent">{activity.intent || activity.toolName}</span>
				{failed ? <Icon name="x" size={13} title="失败" /> : running ? <Icon name="loader" size={13} title="运行中" /> : null}
				<Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} />
			</button>
			{expanded && <div className="thread-tool-detail"><div className="thread-tool-detail-label">参数</div><pre>{safeJson(activity.args) || "无参数"}</pre>{activity.partialResult !== undefined && <><div className="thread-tool-detail-label">部分结果</div><pre>{safeJson(activity.partialResult)}</pre></>}</div>}
		</div>
	);
}

function ToolResultRow({
	messageId,
	sessionId,
	transcript,
}: {
	messageId: string;
	sessionId: string;
	transcript: TranscriptStore;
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
					{failed ? <Icon name="x" size={13} /> : running ? <Icon name="loader" size={13} /> : <Icon name="check" size={13} />}
					{failed ? "失败" : running ? "运行中" : "完成"}
				</span>
				<Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} />
			</button>
			{expanded && (
				<div className="thread-tool-detail">
					{remote?.intent && <p className="thread-tool-summary-text">{remote.intent}</p>}
					{output && <pre>{output.slice(0, 24_000)}{output.length > 24_000 ? "\n… 输出已截断" : ""}</pre>}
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
	scrollRoot,
	onHandle,
}: {
	index: number;
	source: string;
	streaming: boolean;
	onOpenLink?: (href: string) => void;
	scrollRoot: HTMLElement | null;
	onHandle: (index: number, handle: MarkdownBodyHandle | null) => void;
}) {
	const setRef = useCallback((handle: MarkdownBodyHandle | null) => onHandle(index, handle), [index, onHandle]);
	return <MarkdownBody ref={setRef} source={source} streaming={streaming} onOpenLink={onOpenLink} scrollRoot={scrollRoot} />;
}

function MessageCard({
	messageId,
	sessionId,
	transcript,
	scrollRoot,
	onOpenLink,
}: {
	messageId: string;
	sessionId: string;
	transcript: TranscriptStore;
	scrollRoot: HTMLElement | null;
	onOpenLink?: (href: string) => void;
}) {
	const markdownHandles = useRef(new Map<number, MarkdownBodyHandle>());
	const pendingTextDeltas = useRef(new Map<number, string[]>());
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
			setSourceByIndex(previous => previous.get(startIndex) === "" ? previous : new Map(previous).set(startIndex, ""));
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
				setSourceByIndex(previous => previous.has(index) ? previous : new Map(previous).set(index, ""));
			}
		} else if (entry.source === "local" && entry.status === "complete") {
			const finalSources = assistantTextParts(entry);
			pendingTextDeltas.current.clear();
			setSourceByIndex(previous => {
				const next = new Map(finalSources.map(part => [part.index, part.text]));
				if (previous.size === next.size && [...next].every(([index, text]) => previous.get(index) === text)) return previous;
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
	const extraIndexes = [...sourceByIndex.keys()].filter(index => !textParts.some(part => part.index === index)).sort((a, b) => a - b);
	const calls = assistantToolCalls(entry);
	const textIndexes = [...new Set([...textParts.map(part => part.index), ...extraIndexes])].sort((a, b) => a - b);
	const userText = role === "user" ? visibleText(entry) : "";
	const systemText = role === "system" ? visibleText(entry) : "";
	const localMessage = entry.source === "local" ? (entry.message as AgentMessage) : undefined;
	const errorText = localMessage?.role === "assistant" && localMessage.stopReason === "error" ? localMessage.errorMessage : undefined;
	if (role === "assistant" && textIndexes.length === 0 && calls.length === 0 && entry.status !== "streaming" && !errorText) return null;

	return (
		<div className={`thread-message thread-message-${role}${entry.status === "streaming" ? " is-streaming" : ""}`}>
			{role === "user" ? (
				<div className="thread-user-bubble" dir="auto">
					{remoteBlock?.sender && <div className="thread-sender">{remoteBlock.sender}</div>}
					<div className="thread-user-text">{userText}</div>
				</div>
			) : role === "assistant" ? (
				<div className="thread-assistant-body">
					{textIndexes.map(index => (
							<AssistantText
								key={`text-${index}`}
								index={index}
								source={sourceByIndex.get(index) ?? textParts.find(part => part.index === index)?.text ?? ""}
								streaming={entry.status === "streaming"}
								onOpenLink={onOpenLink}
								scrollRoot={scrollRoot}
								onHandle={bindMarkdown}
							/>
						))}
					{errorText && <div className="thread-error" role="alert">{errorText}</div>}
					{entry.status === "streaming" && textIndexes.length === 0 && calls.length === 0 && (
						<div className="thread-thinking"><Icon name="loader" size={14} /> 正在思考</div>
					)}
				</div>
			) : role === "tool" ? (
				null
			) : (
				<div className="thread-system-note">
					<div className="thread-system-text">{systemText}</div>
				</div>
			)}
		</div>
	);
}

export function MessageRow({
	row,
	sessionId,
	transcript,
	scrollRoot,
	onOpenLink,
	onMeasure,
}: {
	row: TimelineRow;
	sessionId: string;
	transcript: TranscriptStore;
	scrollRoot: HTMLElement | null;
	onOpenLink?: (href: string) => void;
	onMeasure: (key: string, height: number) => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;
		const observer = new ResizeObserver(entries => {
			const height = entries[0]?.contentRect.height ?? element.getBoundingClientRect().height;
			onMeasure(row.key, height);
		});
		observer.observe(element);
		onMeasure(row.key, element.getBoundingClientRect().height);
		return () => observer.disconnect();
	}, [onMeasure, row.key]);
	const primaryEntry = row.messageId ? transcript.getMessage(sessionId, row.messageId) : undefined;
	const firstAssistant = row.assistantIds.length > 0 ? transcript.getMessage(sessionId, row.assistantIds[0]!) : undefined;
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
				/>
			))}
			{(row.assistantIds.length > 0 || row.toolResultIds.length > 0) && (
				<ToolGroup assistantIds={row.assistantIds} resultIds={row.toolResultIds} sessionId={sessionId} transcript={transcript} />
			)}
		</div>
	);
}

export function isVisibleTimelineEntry(entry: TranscriptMessage | undefined): boolean {
	return entry !== undefined && visibleRole(entry) !== "hidden";
}
