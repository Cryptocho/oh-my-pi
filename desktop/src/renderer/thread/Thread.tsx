import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SessionConnection, TranscriptMessage, TranscriptStore } from "../session";
import type { RemoteBlock } from "../../../../packages/coding-agent/src/remote/protocol";
import { Brand } from "../Brand";
import { Icon } from "../Icon";
import { HeightIndex } from "./height-index";
import { isVisibleTimelineEntry, MessageRow, type TimelineRow } from "./MessageRow";
import { assistantTextParts, assistantToolCalls, isToolEntry, roughEntryLength, visibleRole } from "./message-utils";
import type { ThreadFileTarget } from "./file-links";
import { applyWheelDelta, computedLineHeight, discreteWheelDelta, isWheelScrollableOverflow } from "../wheel-scroll";

const OVERSCAN_PX = 820;
const HISTORY_EDGE_PX = 180;
const LATEST_EDGE_PX = 96;

const sessionHeightIndexes = new Map<string, HeightIndex>();

export interface ThreadProps {
	sessionId: string;
	transcript: TranscriptStore;
	getAttachment?: SessionConnection["getAttachment"];
	onOpenLink?: (href: string) => void;
	onOpenFile?: (target: ThreadFileTarget) => void;
	onQuote?: (text: string) => void;
}

const sessionAnchors = new Map<string, { key: string; offset: number; pinned: boolean }>();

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
			const hasImages = remoteHasImages(entry);
			if (hasText && !hasCalls) {
				rows.push({ key: messageId, messageId, assistantIds: [], toolResultIds: [] });
				continue;
			}
			if (!hasText && !hasCalls && !hasImages && entry.status !== "streaming") continue;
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
					const nextHasImages = remoteHasImages(nextEntry);
					if (nextHasText && !nextHasCalls) break;
					if (nextHasCalls || nextHasImages || nextEntry.status === "streaming") assistantIds.push(nextId);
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
					const nextHasImages = remoteHasImages(nextEntry);
					if (nextHasText && !nextHasCalls) break;
					if (nextHasCalls || nextHasImages || nextEntry.status === "streaming") assistantIds.push(nextId);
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

function remoteHasImages(entry: TranscriptMessage): boolean {
	return (
		entry.source === "remote" &&
		((entry.message as RemoteBlock).attachments?.some(attachment => /^image\//i.test(attachment.mime)) ?? false)
	);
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

export function Thread({ sessionId, transcript, getAttachment, onOpenLink, onOpenFile, onQuote }: ThreadProps) {
	return (
		<ThreadSession
			key={sessionId}
			sessionId={sessionId}
			transcript={transcript}
			getAttachment={getAttachment}
			onOpenLink={onOpenLink}
			onOpenFile={onOpenFile}
			onQuote={onQuote}
		/>
	);
}

function ThreadSession({
	sessionId,
	transcript,
	getAttachment,
	onOpenLink,
	onOpenFile,
	onQuote,
}: Required<Pick<ThreadProps, "sessionId" | "transcript">> &
	Pick<ThreadProps, "getAttachment" | "onOpenLink" | "onOpenFile" | "onQuote">) {
	const ids = useMessageIds(sessionId, transcript);
	const rows = useMemo(() => buildTimelineRows(sessionId, ids, transcript), [ids, sessionId, transcript]);
	const rowByKey = useMemo(() => new Map(rows.map(row => [row.key, row])), [rows]);
	const heightIndex = useMemo(() => {
		const previous = sessionHeightIndexes.get(sessionId);
		if (previous) return previous;
		const created = new HeightIndex();
		sessionHeightIndexes.set(sessionId, created);
		return created;
	}, [sessionId]);
	const scrollRef = useRef<HTMLDivElement>(null);
	const rowsRef = useRef<readonly TimelineRow[]>([]);
	const anchorRef = useRef<{ key: string; offset: number } | undefined>(undefined);
	const pinnedRef = useRef(true);
	const userScrollIntentRef = useRef(0);
	const anchorScrollIntentRef = useRef(0);
	const initializedRef = useRef(false);
	const loadBusyRef = useRef(false);
	const bottomFrameRef = useRef(0);
	const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
	const [range, setRange] = useState({ start: 0, end: 32 });
	const [layoutVersion, setLayoutVersion] = useState(0);
	const [historyVersion, setHistoryVersion] = useState(0);
	const [historyLoading, setHistoryLoading] = useState(false);
	const [historyError, setHistoryError] = useState("");
	const showHistory = transcript.hasOlder(sessionId) || historyLoading || !!historyError;
	const listTop = showHistory ? 48 : 12;
	const committedTop = useRef(listTop);
	const [showLatest, setShowLatest] = useState(false);
	const attachViewport = useCallback((node: HTMLDivElement | null) => {
		scrollRef.current = node;
		setScrollRoot(node);
	}, []);

	const rowIndexByKey = useMemo(() => new Map(rows.map((row, index) => [row.key, index])), [rows]);
	const rowKeys = useMemo(() => rows.map(row => row.key), [rows]);
	useMemo(
		() =>
			heightIndex.sync(rowKeys, key => {
				const row = rowByKey.get(key);
				return row ? estimateRowHeight(row, sessionId, transcript) : 96;
			}),
		[heightIndex, rowByKey, rowKeys, sessionId, transcript],
	);

	const saveAnchor = useCallback(() => {
		const root = scrollRef.current;
		if (!root || rowsRef.current.length === 0 || userScrollIntentRef.current !== anchorScrollIntentRef.current)
			return;
		if (root.clientHeight > 0) {
			pinnedRef.current = root.scrollHeight - root.scrollTop - root.clientHeight <= LATEST_EDGE_PX;
		}
		const index = heightIndex.indexAt(Math.max(0, root.scrollTop - committedTop.current));
		const row = rowsRef.current[index];
		if (row) {
			const anchor = { key: row.key, offset: root.scrollTop - committedTop.current - heightIndex.offset(index) };
			anchorRef.current = anchor;
			sessionAnchors.set(sessionId, { ...anchor, pinned: pinnedRef.current });
		}
	}, [anchorScrollIntentRef, heightIndex, sessionId, userScrollIntentRef]);

	useLayoutEffect(
		() => () => {
			anchorScrollIntentRef.current = userScrollIntentRef.current;
			saveAnchor();
		},
		[saveAnchor],
	);

	const recalculateRange = useCallback(() => {
		const root = scrollRef.current;
		if (!root) return;
		const count = rowsRef.current.length;
		const start = heightIndex.indexAt(Math.max(0, root.scrollTop - committedTop.current - OVERSCAN_PX));
		const end = Math.min(
			count,
			heightIndex.indexAt(root.scrollTop + root.clientHeight - committedTop.current + OVERSCAN_PX) + 2,
		);
		setRange(previous => (previous.start === start && previous.end === end ? previous : { start, end }));
	}, [heightIndex]);

	const followLatest = useCallback(() => {
		const root = scrollRef.current;
		if (!root) return;
		const userScrollIntent = userScrollIntentRef.current;
		pinnedRef.current = true;
		setShowLatest(false);
		if (bottomFrameRef.current) cancelAnimationFrame(bottomFrameRef.current);
		bottomFrameRef.current = requestAnimationFrame(() => {
			bottomFrameRef.current = 0;
			if (userScrollIntentRef.current !== userScrollIntent) return;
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
		// Finishing the last history page also removes the button above the first row.
		// Restore against the new origin even if no additional visible rows were added.
		const changed =
			committedTop.current !== listTop ||
			previousRows.length !== rows.length ||
			previousRows.some((row, index) => row.key !== rows[index]?.key);
		committedTop.current = listTop;
		rowsRef.current = rows;
		if (initializedRef.current && userScrollIntentRef.current !== anchorScrollIntentRef.current) {
			recalculateRange();
			return;
		}
		if (changed) {
			if (!initializedRef.current) {
				initializedRef.current = true;
				const saved = sessionAnchors.get(sessionId);
				const savedIndex = saved ? rows.findIndex(row => row.key === saved.key) : -1;
				if (saved && savedIndex >= 0) {
					anchorRef.current = { key: saved.key, offset: saved.offset };
					pinnedRef.current = saved.pinned;
					root.scrollTop = saved.pinned
						? root.scrollHeight
						: listTop + heightIndex.offset(savedIndex) + saved.offset;
				} else {
					pinnedRef.current = true;
					root.scrollTop = root.scrollHeight;
				}
				saveAnchor();
			} else if (pinnedRef.current) {
				root.scrollTop = root.scrollHeight;
				saveAnchor();
			} else {
				const anchor = anchorRef.current;
				const index = anchor ? rows.findIndex(row => row.key === anchor.key) : -1;
				if (index >= 0 && anchor) root.scrollTop = listTop + heightIndex.offset(index) + anchor.offset;
				saveAnchor();
			}
		} else if (layoutVersion > 0 && pinnedRef.current) {
			root.scrollTop = root.scrollHeight;
			saveAnchor();
		}
		recalculateRange();
	}, [heightIndex, layoutVersion, listTop, recalculateRange, rows, saveAnchor, sessionId]);

	useEffect(() => {
		const root = scrollRoot;
		if (!root) return;
		let frame = 0;
		const trackUserScrollIntent = () => {
			const previousTop = root.scrollTop;
			const intent = ++userScrollIntentRef.current;
			const wasPinned = pinnedRef.current;
			requestAnimationFrame(() => {
				if (userScrollIntentRef.current !== intent || root.scrollTop !== previousTop) return;
				anchorScrollIntentRef.current = intent;
				if (wasPinned && pinnedRef.current) followLatest();
				else saveAnchor();
			});
		};
		const onWheel = (event: WheelEvent) => {
			const source = event.target instanceof Element ? event.target : root;
			const code = source.closest<HTMLElement>(
				".thread-code-body, .thread-tool-detail pre, .thread-task-receipt > details > pre, .thread-remote-tool-text",
			);
			const codeScroll = code && isWheelScrollableOverflow(window.getComputedStyle(code).overflowY) ? code : null;
			const text =
				source.closest<HTMLElement>(
					".thread-user-text, .thread-assistant-body, .thread-markdown, .thread-tool-summary-text, .thread-thinking",
				) ?? root.querySelector<HTMLElement>(".thread-user-text, .thread-assistant-body, .thread-markdown");
			const delta = discreteWheelDelta(event, computedLineHeight(code ?? text ?? root));
			if (delta !== undefined) {
				if (codeScroll && applyWheelDelta(event, codeScroll, delta)) return;
				if (applyWheelDelta(event, root, delta)) {
					trackUserScrollIntent();
					return;
				}
			}
			if (code) return;
			trackUserScrollIntent();
		};
		const onTouchMove = (event: TouchEvent) => {
			if (event.target instanceof Element && event.target.closest(".thread-code-body, .thread-tool-detail pre"))
				return;
			trackUserScrollIntent();
		};
		let scrollPointerId: number | undefined;
		const onPointerDown = (event: PointerEvent) => {
			if (event.target !== root) return;
			scrollPointerId = event.pointerId;
			trackUserScrollIntent();
		};
		const onPointerMove = (event: PointerEvent) => {
			if (event.pointerId === scrollPointerId) trackUserScrollIntent();
		};
		const onPointerUp = (event: PointerEvent) => {
			if (event.pointerId === scrollPointerId) scrollPointerId = undefined;
		};
		const onScroll = () => {
			if (userScrollIntentRef.current !== anchorScrollIntentRef.current) {
				const distanceFromLatest = root.scrollHeight - root.scrollTop - root.clientHeight;
				const pinned = root.clientHeight === 0 ? pinnedRef.current : distanceFromLatest <= LATEST_EDGE_PX;
				pinnedRef.current = pinned;
				setShowLatest(!pinned);
			}
			if (frame) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				anchorScrollIntentRef.current = userScrollIntentRef.current;
				const distanceFromLatest = root.scrollHeight - root.scrollTop - root.clientHeight;
				const pinned = root.clientHeight === 0 ? pinnedRef.current : distanceFromLatest <= LATEST_EDGE_PX;
				pinnedRef.current = pinned;
				setShowLatest(!pinned);
				saveAnchor();
				recalculateRange();
				if (root.scrollTop < HISTORY_EDGE_PX && transcript.hasOlder(sessionId) && !loadBusyRef.current)
					void loadOlder();
			});
		};
		root.addEventListener("wheel", onWheel, { passive: false });
		root.addEventListener("touchmove", onTouchMove, { passive: true });
		root.addEventListener("pointerdown", onPointerDown, { passive: true });
		root.addEventListener("pointermove", onPointerMove, { passive: true });
		root.addEventListener("pointerup", onPointerUp, { passive: true });
		root.addEventListener("pointercancel", onPointerUp, { passive: true });
		root.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			root.removeEventListener("wheel", onWheel);
			root.removeEventListener("touchmove", onTouchMove);
			root.removeEventListener("pointerdown", onPointerDown);
			root.removeEventListener("pointermove", onPointerMove);
			root.removeEventListener("pointerup", onPointerUp);
			root.removeEventListener("pointercancel", onPointerUp);
			root.removeEventListener("scroll", onScroll);
			if (frame) cancelAnimationFrame(frame);
		};
	}, [
		anchorScrollIntentRef,
		followLatest,
		loadOlder,
		recalculateRange,
		saveAnchor,
		scrollRoot,
		sessionId,
		transcript,
		userScrollIntentRef,
	]);

	useEffect(() => {
		if (!scrollRoot) return;
		const observer = new ResizeObserver(() => {
			if (pinnedRef.current) followLatest();
			else recalculateRange();
		});
		observer.observe(scrollRoot);
		return () => observer.disconnect();
	}, [followLatest, recalculateRange, scrollRoot]);

	const measureRow = useCallback(
		(key: string, height: number) => {
			const index = rowIndexByKey.get(key);
			if (index === undefined) return;
			const previous = heightIndex.height(index);
			if (!heightIndex.update(index, height)) return;
			const root = scrollRef.current;
			const anchor = anchorRef.current;
			if (root && anchor && userScrollIntentRef.current === anchorScrollIntentRef.current) {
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
		if (anchorRef.current) sessionAnchors.set(sessionId, { ...anchorRef.current, pinned: true });
		transcript.jumpLatest(sessionId);
		followLatest();
	}, [followLatest, sessionId, transcript]);

	const first = rows.length <= 56 ? 0 : Math.max(0, range.start);
	const last = rows.length <= 56 ? rows.length : Math.min(rows.length, Math.max(range.end, first));
	const visibleRows = rows.slice(first, last);
	const listHeight = listTop + heightIndex.total;

	useEffect(() => {
		if (rows.length === 0 && transcript.hasOlder(sessionId) && !loadBusyRef.current) void loadOlder();
	}, [historyVersion, loadOlder, rows.length, sessionId, transcript]);

	return (
		<section className="thread-page" aria-label="Conversation">
			<div className="thread-scroll">
				<div ref={attachViewport} className="thread-viewport">
					<div className="thread-list" style={{ height: rows.length === 0 ? "100%" : listHeight }}>
						{showHistory && (
							<div className="thread-history-control" style={{ top: 8 }}>
								{historyError ? (
									<button className="ui-btn" onClick={() => void loadOlder()}>
										{historyError} · 重试
									</button>
								) : historyLoading ? (
									<span className="thread-history-loading">
										<Icon name="loader" size={13} /> 正在加载更早的消息
									</span>
								) : (
									<button className="thread-history-button" onClick={() => void loadOlder()}>
										加载更早的消息
									</button>
								)}
							</div>
						)}
						{rows.length === 0 ? (
							<div className="thread-empty">
								<Brand size={48} animate />
								<p>开始一段对话</p>
								<span>消息和实时活动会显示在这里。</span>
							</div>
						) : (
							<div className="thread-space" style={{ height: listHeight }}>
								{visibleRows.map((row, offset) => (
									<div
										key={row.key}
										className="thread-positioned-row"
										style={{ top: listTop + heightIndex.offset(first + offset) }}
									>
										<MessageRow
											row={row}
											isLatest={first + offset === rows.length - 1}
											sessionId={sessionId}
											transcript={transcript}
											getAttachment={getAttachment}
											scrollRoot={scrollRoot}
											onOpenLink={onOpenLink}
											onOpenFile={onOpenFile}
											onQuote={onQuote}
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
