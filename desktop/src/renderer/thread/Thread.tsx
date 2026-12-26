import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TranscriptStore } from "../session";
import { Brand } from "../Brand";
import { Icon } from "../Icon";
import { HeightIndex } from "./height-index";
import { isVisibleTimelineEntry, MessageRow, type TimelineRow } from "./MessageRow";
import { assistantTextParts, assistantToolCalls, isToolEntry, roughEntryLength, visibleRole } from "./message-utils";

const OVERSCAN_PX = 820;
const HISTORY_EDGE_PX = 180;
const LATEST_EDGE_PX = 96;
const LIST_TOP = 48;

export interface ThreadProps {
	sessionId: string;
	transcript: TranscriptStore;
	onOpenLink?: (href: string) => void;
}

function buildTimelineRows(sessionId: string, ids: readonly string[], transcript: TranscriptStore): TimelineRow[] {
	const rows: TimelineRow[] = [];
	for (let index = 0; index < ids.length; index++) {
		const messageId = ids[index]!;
		const entry = transcript.getMessage(sessionId, messageId);
		if (!entry || !isVisibleTimelineEntry(entry)) continue;
		const role = visibleRole(entry);
		if (role === "user" || role === "system") {
			rows.push({ key: messageId, messageId, assistantIds: [], toolResultIds: [] });
			continue;
		}
		if (role === "assistant") {
			const hasText = assistantTextParts(entry).some(part => part.text.length > 0);
			const hasCalls = assistantToolCalls(entry).length > 0;
			if (hasText && !hasCalls) {
				rows.push({ key: messageId, messageId, assistantIds: [], toolResultIds: [] });
				continue;
			}
			if (!hasText && !hasCalls && entry.status !== "streaming") continue;
			const assistantIds = [messageId];
			const toolResultIds: string[] = [];
			let next = index + 1;
			while (next < ids.length) {
				const nextId = ids[next]!;
				const nextEntry = transcript.getMessage(sessionId, nextId);
				if (isToolEntry(nextEntry)) {
					toolResultIds.push(nextId);
					next++;
					continue;
				}
				if (nextEntry && visibleRole(nextEntry) === "assistant") {
					const nextHasText = assistantTextParts(nextEntry).some(part => part.text.length > 0);
					const nextHasCalls = assistantToolCalls(nextEntry).length > 0;
					if (nextHasText && !nextHasCalls) break;
					if (nextHasCalls || nextEntry.status === "streaming") assistantIds.push(nextId);
					next++;
					continue;
				}
				break;
			}
			rows.push({ key: messageId, assistantIds, toolResultIds });
			index = next - 1;
			continue;
		}
		if (role === "tool") {
			const assistantIds: string[] = [];
			const toolResultIds = [messageId];
			let next = index + 1;
			while (next < ids.length) {
				const nextId = ids[next]!;
				const nextEntry = transcript.getMessage(sessionId, nextId);
				if (isToolEntry(nextEntry)) {
					toolResultIds.push(nextId);
					next++;
					continue;
				}
				if (nextEntry && visibleRole(nextEntry) === "assistant") {
					const nextHasText = assistantTextParts(nextEntry).some(part => part.text.length > 0);
					const nextHasCalls = assistantToolCalls(nextEntry).length > 0;
					if (nextHasText && !nextHasCalls) break;
					if (nextHasCalls || nextEntry.status === "streaming") assistantIds.push(nextId);
					next++;
					continue;
				}
				break;
			}
			rows.push({ key: messageId, assistantIds, toolResultIds });
			index = next - 1;
		}
	}
	return rows;
}

function estimateRowHeight(row: TimelineRow, sessionId: string, transcript: TranscriptStore): number {
	let textLength = row.messageId ? roughEntryLength(transcript.getMessage(sessionId, row.messageId)) : 0;
	for (const id of row.assistantIds) textLength += roughEntryLength(transcript.getMessage(sessionId, id));
	for (const id of row.toolResultIds) textLength += roughEntryLength(transcript.getMessage(sessionId, id));
	const toolRows = row.toolResultIds.length;
	return Math.max(84, Math.min(3600, 92 + Math.ceil(textLength / 72) * 24 + toolRows * 36));
}

function useMessageIds(sessionId: string, transcript: TranscriptStore): readonly string[] {
	const [ids, setIds] = useState<readonly string[]>(() => [...transcript.getMessageIds(sessionId)]);
	useEffect(() => {
		setIds([...transcript.getMessageIds(sessionId)]);
		return transcript.subscribeMessageIds(sessionId, () => setIds([...transcript.getMessageIds(sessionId)]));
	}, [sessionId, transcript]);
	return ids;
}

export function Thread({ sessionId, transcript, onOpenLink }: ThreadProps) {
	return <ThreadSession key={sessionId} sessionId={sessionId} transcript={transcript} onOpenLink={onOpenLink} />;
}

function ThreadSession({
	sessionId,
	transcript,
	onOpenLink,
}: Required<Pick<ThreadProps, "sessionId" | "transcript">> & Pick<ThreadProps, "onOpenLink">) {
	const ids = useMessageIds(sessionId, transcript);
	const rows = useMemo(() => buildTimelineRows(sessionId, ids, transcript), [ids, sessionId, transcript]);
	const rowByKey = useMemo(() => new Map(rows.map(row => [row.key, row])), [rows]);
	const heightIndex = useMemo(() => new HeightIndex(), [sessionId]);
	const scrollRef = useRef<HTMLDivElement>(null);
	const rowsRef = useRef<readonly TimelineRow[]>([]);
	const anchorRef = useRef<{ key: string; offset: number } | undefined>(undefined);
	const pinnedRef = useRef(true);
	const initializedRef = useRef(false);
	const loadBusyRef = useRef(false);
	const bottomFrameRef = useRef(0);
	const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
	const [range, setRange] = useState({ start: 0, end: 32 });
	const [layoutVersion, setLayoutVersion] = useState(0);
	const [historyVersion, setHistoryVersion] = useState(0);
	const [historyLoading, setHistoryLoading] = useState(false);
	const [historyError, setHistoryError] = useState("");
	const [showLatest, setShowLatest] = useState(false);
	const attachViewport = useCallback((node: HTMLDivElement | null) => {
		scrollRef.current = node;
		setScrollRoot(node);
	}, []);

	const rowIndexByKey = useMemo(() => new Map(rows.map((row, index) => [row.key, index])), [rows]);
	const rowKeys = useMemo(() => rows.map(row => row.key), [rows]);
	useMemo(() => heightIndex.sync(rowKeys, key => {
		const row = rowByKey.get(key);
		return row ? estimateRowHeight(row, sessionId, transcript) : 96;
	}), [heightIndex, rowByKey, rowKeys, sessionId, transcript]);

	const saveAnchor = useCallback(() => {
		const root = scrollRef.current;
		if (!root || rowsRef.current.length === 0) return;
		const index = heightIndex.indexAt(Math.max(0, root.scrollTop - LIST_TOP));
		const row = rowsRef.current[index];
		if (row) anchorRef.current = { key: row.key, offset: root.scrollTop - LIST_TOP - heightIndex.offset(index) };
	}, [heightIndex]);

	const recalculateRange = useCallback(() => {
		const root = scrollRef.current;
		if (!root) return;
		const count = rowsRef.current.length;
		const start = heightIndex.indexAt(Math.max(0, root.scrollTop - LIST_TOP - OVERSCAN_PX));
		const end = Math.min(count, heightIndex.indexAt(root.scrollTop + root.clientHeight - LIST_TOP + OVERSCAN_PX) + 2);
		setRange(previous => (previous.start === start && previous.end === end ? previous : { start, end }));
	}, [heightIndex]);

	const followLatest = useCallback(() => {
		const root = scrollRef.current;
		if (!root) return;
		pinnedRef.current = true;
		setShowLatest(false);
		if (bottomFrameRef.current) cancelAnimationFrame(bottomFrameRef.current);
		bottomFrameRef.current = requestAnimationFrame(() => {
			bottomFrameRef.current = 0;
			const current = scrollRef.current;
			if (!current) return;
			current.scrollTop = current.scrollHeight;
			saveAnchor();
			recalculateRange();
		});
	}, [recalculateRange, saveAnchor]);

	const loadOlder = useCallback(async () => {
		if (loadBusyRef.current || !transcript.hasOlder(sessionId)) return;
		loadBusyRef.current = true;
		setHistoryLoading(true);
		setHistoryError("");
		try {
			await transcript.loadOlder(sessionId);
		} catch (error) {
			setHistoryError(error instanceof Error ? error.message : "无法加载更早的消息");
		} finally {
			loadBusyRef.current = false;
			setHistoryLoading(false);
			setHistoryVersion(value => value + 1);
		}
	}, [sessionId, transcript]);

	useLayoutEffect(() => {
		const root = scrollRef.current;
		if (!root) return;
		const previousRows = rowsRef.current;
		const changed = previousRows.length !== rows.length || previousRows.some((row, index) => row.key !== rows[index]?.key);
		rowsRef.current = rows;
		if (changed) {
			if (!initializedRef.current) {
				initializedRef.current = true;
				pinnedRef.current = true;
				root.scrollTop = root.scrollHeight;
				saveAnchor();
			} else if (pinnedRef.current) {
				root.scrollTop = root.scrollHeight;
				saveAnchor();
			} else {
				const anchor = anchorRef.current;
				const index = anchor ? rows.findIndex(row => row.key === anchor.key) : -1;
				if (index >= 0 && anchor) root.scrollTop = LIST_TOP + heightIndex.offset(index) + anchor.offset;
				saveAnchor();
			}
		} else if (layoutVersion > 0 && pinnedRef.current) {
			root.scrollTop = root.scrollHeight;
			saveAnchor();
		}
		recalculateRange();
	}, [heightIndex, layoutVersion, recalculateRange, rows, saveAnchor]);

	useEffect(() => {
		const root = scrollRoot;
		if (!root) return;
		let frame = 0;
		const onScroll = () => {
			if (frame) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				const distanceFromLatest = root.scrollHeight - root.scrollTop - root.clientHeight;
				const pinned = distanceFromLatest <= LATEST_EDGE_PX;
				pinnedRef.current = pinned;
				setShowLatest(!pinned);
				saveAnchor();
				recalculateRange();
				if (root.scrollTop < HISTORY_EDGE_PX && transcript.hasOlder(sessionId) && !loadBusyRef.current) void loadOlder();
			});
		};
		root.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			root.removeEventListener("scroll", onScroll);
			if (frame) cancelAnimationFrame(frame);
		};
	}, [loadOlder, recalculateRange, saveAnchor, scrollRoot, sessionId, transcript]);

	const measureRow = useCallback(
		(key: string, height: number) => {
			const index = rowIndexByKey.get(key);
			if (index === undefined) return;
			const previous = heightIndex.height(index);
			if (!heightIndex.update(index, height)) return;
			const root = scrollRef.current;
			const anchor = anchorRef.current;
			if (root && anchor) {
				const anchorIndex = rowIndexByKey.get(anchor.key);
				if (anchorIndex !== undefined && index < anchorIndex) root.scrollTop += height - previous;
			}
			setLayoutVersion(value => value + 1);
		},
		[heightIndex, rowIndexByKey],
	);

	const jumpLatest = useCallback(() => {
		pinnedRef.current = true;
		setShowLatest(false);
		transcript.jumpLatest(sessionId);
		followLatest();
	}, [followLatest, sessionId, transcript]);

	const hasOlder = transcript.hasOlder(sessionId);
	const first = rows.length <= 56 ? 0 : Math.max(0, range.start);
	const last = rows.length <= 56 ? rows.length : Math.min(rows.length, Math.max(range.end, first));
	const visibleRows = rows.slice(first, last);
	const listHeight = LIST_TOP + heightIndex.total;

	useEffect(() => {
		if (rows.length === 0 && transcript.hasOlder(sessionId) && !loadBusyRef.current) void loadOlder();
	}, [historyVersion, loadOlder, rows.length, sessionId, transcript]);

	return (
		<section className="thread-page" aria-label="Conversation">
			<div className="thread-scroll">
				<div ref={attachViewport} className="thread-viewport">
					<div className="thread-list" style={{ height: listHeight }}>
						{(hasOlder || historyLoading || historyError) && (
							<div className="thread-history-control" style={{ top: 8 }}>
								{historyError ? (
									<button className="ui-btn" onClick={() => void loadOlder()}>{historyError} · 重试</button>
								) : historyLoading ? (
									<span className="thread-history-loading"><Icon name="loader" size={13} /> 正在加载更早的消息</span>
								) : (
									<button className="thread-history-button" onClick={() => void loadOlder()}>加载更早的消息</button>
								)}
							</div>
						)}
						{rows.length === 0 ? (
							<div className="thread-empty">
								<Brand size={48} />
								<p>开始一段对话</p>
								<span>消息和实时活动会显示在这里。</span>
							</div>
						) : (
							<div className="thread-space">
								{visibleRows.map((row, offset) => (
									<div key={row.key} className="thread-positioned-row" style={{ top: LIST_TOP + heightIndex.offset(first + offset) }}>
										<MessageRow
											row={row}
											sessionId={sessionId}
											transcript={transcript}
											scrollRoot={scrollRoot}
											onOpenLink={onOpenLink}
											onMeasure={measureRow}
										/>
									</div>
								))}
							</div>
						)}
					</div>
				</div>
				{showLatest && (
					<button className="thread-jump-latest" onClick={jumpLatest}>
						<Icon name="arrow-down" size={14} />
						最新消息
					</button>
				)}
			</div>
		</section>
	);
}
