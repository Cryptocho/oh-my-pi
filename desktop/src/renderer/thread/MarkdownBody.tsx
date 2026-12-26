import {
	useCallback,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type MouseEvent,
	type Ref,
} from "react";
import { CodeFence } from "./CodeFence";
import { HeightIndex } from "./height-index";
import { MarkdownDocument } from "./markdown-client";
import type { MarkdownBlock } from "./markdown-render";
import { parseThreadFileTarget, type ThreadFileTarget } from "./file-links";

export interface MarkdownBodyHandle {
	append(delta: string): void;
	replace(source: string, streaming: boolean): void;
	finish(): void;
}

export interface MarkdownScrollAnchor {
	blockIndex: number;
	offsetWithinBlock: number;
}

export interface MarkdownBodyProps {
	source: string;
	streaming?: boolean;
	onOpenLink?: (href: string) => void;
	onOpenFile?: (target: ThreadFileTarget) => void;
	scrollRoot?: HTMLElement | null;
	restoreAnchor?: MarkdownScrollAnchor;
	onPositionChange?: (anchor: MarkdownScrollAnchor) => void;
}

const OVERSCAN = 760;
const VIRTUALIZE_AFTER = 72;

const emptySubscribe = () => () => {};
const emptyVersion = () => 0;

interface MarkdownWindow {
	start: number;
	end: number;
}

function findScrollRoot(element: HTMLElement | null): HTMLElement | null {
	let parent = element?.parentElement ?? null;
	while (parent && parent !== document.body) {
		const overflow = getComputedStyle(parent).overflowY;
		if (overflow === "auto" || overflow === "scroll" || overflow === "overlay") return parent;
		parent = parent.parentElement;
	}
	return null;
}

function estimateBlockHeight(block: MarkdownBlock | undefined): number {
	if (!block) return 56;
	if (block.kind === "code") return Math.max(90, Math.min(640, 62 + Math.ceil(block.code.length / 55) * 20));
	if (block.html.includes("<table")) return 160;
	if (block.html.includes("<blockquote")) return 110;
	if (block.html.includes("<h")) return 72;
	return 56;
}

function BlockView({
	block,
	index,
	top,
	onMeasure,
}: {
	block: MarkdownBlock;
	index: number;
	top: number;
	onMeasure: (index: number, height: number) => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;
		const observer = new ResizeObserver(entries => {
			const height = entries[0]?.contentRect.height ?? element.getBoundingClientRect().height;
			onMeasure(index, height);
		});
		observer.observe(element);
		onMeasure(index, element.getBoundingClientRect().height);
		return () => observer.disconnect();
	}, [index, onMeasure]);

	return (
		<div className="thread-markdown-item" ref={ref} style={{ top }}>
			{block.kind === "code" ? (
				<CodeFence
					code={block.code}
					language={block.language}
					highlighted={block.highlighted}
					lines={block.lines}
				/>
			) : (
				<div className="thread-markdown-html" dangerouslySetInnerHTML={{ __html: block.html }} />
			)}
		</div>
	);
}

export function MarkdownBody({
	ref,
	source,
	streaming = false,
	onOpenLink,
	onOpenFile,
	scrollRoot: providedRoot,
	restoreAnchor,
	onPositionChange,
}: MarkdownBodyProps & { ref?: Ref<MarkdownBodyHandle> }) {
	const [document, setDocument] = useState<MarkdownDocument | null>(null);
	const documentRef = useRef<MarkdownDocument | null>(null);
	const initialSource = useRef(source);
	const initialStreaming = useRef(streaming);
	const version = useSyncExternalStore(
		useCallback(listener => document?.subscribe(listener) ?? emptySubscribe(), [document]),
		useCallback(() => document?.version ?? 0, [document]),
		emptyVersion,
	);
	const bodyRef = useRef<HTMLDivElement>(null);
	const positionChangeRef = useRef(onPositionChange);
	positionChangeRef.current = onPositionChange;
	const pendingRestore = useRef(restoreAnchor);
	const previousSource = useRef(source);
	const previousStreaming = useRef(streaming);
	const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(providedRoot ?? null);
	const [window, setWindow] = useState<MarkdownWindow>({ start: 0, end: 24 });
	const [measureVersion, setMeasureVersion] = useState(0);
	const heights = useMemo(() => new HeightIndex(), []);

	useLayoutEffect(() => {
		const created = new MarkdownDocument(initialSource.current, initialStreaming.current);
		documentRef.current = created;
		setDocument(created);
		return () => {
			documentRef.current = null;
			created.dispose();
		};
	}, []);

	useImperativeHandle(
		ref,
		() => ({
			append(delta) {
				documentRef.current?.append(delta);
			},
			replace(nextSource, isStreaming) {
				previousSource.current = nextSource;
				previousStreaming.current = isStreaming;
				documentRef.current?.replace(nextSource, isStreaming);
			},
			finish() {
				previousStreaming.current = false;
				documentRef.current?.finish();
			},
		}),
		[],
	);

	useEffect(() => {
		if (!document) return;
		if (source !== previousSource.current) {
			previousSource.current = source;
			document.replace(source, streaming);
		} else if (streaming && !previousStreaming.current) {
			document.replace(source, true);
		} else if (previousStreaming.current && !streaming) {
			document.finish();
		}
		previousStreaming.current = streaming;
	}, [document, source, streaming]);

	useLayoutEffect(() => {
		if (providedRoot !== undefined) {
			setScrollRoot(providedRoot);
			return;
		}
		setScrollRoot(findScrollRoot(bodyRef.current));
	}, [providedRoot]);

	const count = document?.count ?? 0;
	heights.syncCount(count, index => estimateBlockHeight(document?.getBlock(index)));

	useLayoutEffect(() => {
		const anchor = pendingRestore.current;
		const body = bodyRef.current;
		if (!anchor || count === 0 || !scrollRoot || !body) return;
		const index = Math.max(0, Math.min(anchor.blockIndex, count - 1));
		const rootRect = scrollRoot.getBoundingClientRect();
		const bodyRect = body.getBoundingClientRect();
		const bodyTop = bodyRect.top - rootRect.top + scrollRoot.scrollTop;
		scrollRoot.scrollTop = bodyTop + heights.offset(index) + anchor.offsetWithinBlock;
		pendingRestore.current = undefined;
	}, [count, heights, scrollRoot, version]);

	const recalculateWindow = useCallback(() => {
		if (count <= VIRTUALIZE_AFTER || !scrollRoot || !bodyRef.current) {
			setWindow(previous => (previous.start === 0 && previous.end === count ? previous : { start: 0, end: count }));
			return;
		}
		const rootRect = scrollRoot.getBoundingClientRect();
		const bodyRect = bodyRef.current.getBoundingClientRect();
		const bodyTop = bodyRect.top - rootRect.top + scrollRoot.scrollTop;
		const top = Math.max(0, scrollRoot.scrollTop - bodyTop - OVERSCAN);
		const bottom = Math.max(top + 1, scrollRoot.scrollTop - bodyTop + scrollRoot.clientHeight + OVERSCAN);
		const start = heights.indexAt(top);
		const end = Math.min(count, heights.indexAt(bottom) + 2);
		setWindow(previous => (previous.start === start && previous.end === end ? previous : { start, end }));
	}, [count, document, heights, measureVersion, scrollRoot, version]);

	useLayoutEffect(() => {
		recalculateWindow();
	}, [recalculateWindow]);

	useEffect(() => {
		if (!scrollRoot) return;
		let frame = 0;
		const onScroll = () => {
			pendingRestore.current = undefined;
			const reportPosition = positionChangeRef.current;
			if (reportPosition && count > 0) {
				const body = bodyRef.current;
				if (body) {
					const rootTop = scrollRoot.getBoundingClientRect().top;
					const bodyTop = body.getBoundingClientRect().top - rootTop + scrollRoot.scrollTop;
					const contentTop = Math.max(0, scrollRoot.scrollTop - bodyTop);
					const blockIndex = heights.indexAt(contentTop);
					reportPosition({
						blockIndex,
						offsetWithinBlock: contentTop - heights.offset(blockIndex),
					});
				}
			}
			if (frame) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				recalculateWindow();
			});
		};
		scrollRoot.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			scrollRoot.removeEventListener("scroll", onScroll);
			if (frame) cancelAnimationFrame(frame);
		};
	}, [count, heights, recalculateWindow, scrollRoot]);

	const measure = useCallback(
		(index: number, height: number) => {
			const previous = heights.height(index);
			if (!heights.update(index, height)) return;
			const root = scrollRoot;
			const body = bodyRef.current;
			const bodyTop =
				root && body ? body.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop : 0;
			if (root && body && index < heights.indexAt(Math.max(0, root.scrollTop - bodyTop))) {
				root.scrollTop += height - previous;
			}
			setMeasureVersion(value => value + 1);
		},
		[heights, scrollRoot],
	);

	const first = count <= VIRTUALIZE_AFTER || !scrollRoot ? 0 : window.start;
	const last = count <= VIRTUALIZE_AFTER || !scrollRoot ? count : Math.min(count, Math.max(window.end, first));
	const visibleBlocks: { index: number; block: MarkdownBlock; top: number }[] = [];
	for (let index = first; index < last; index++) {
		const block = document?.getBlock(index);
		if (block) visibleBlocks.push({ index, block, top: heights.offset(index) });
	}

	const onClick = useCallback(
		(event: MouseEvent<HTMLDivElement>) => {
			const target = event.target;
			if (!(target instanceof Element)) return;
			const anchor = target.closest("a[href]");
			const href = anchor?.getAttribute("href");
			if (!href) return;
			event.preventDefault();
			const fileTarget = parseThreadFileTarget(href);
			if (fileTarget) onOpenFile?.(fileTarget);
			else if (/^https?:\/\//i.test(href)) onOpenLink?.(href);
		},
		[onOpenFile, onOpenLink],
	);

	return (
		<div className="thread-markdown" ref={bodyRef} onClick={onClick}>
			{document?.error ? (
				<div className="thread-markdown-error">Markdown 预览不可用：{document.error}</div>
			) : (
				<div className="thread-markdown-track" style={{ height: heights.total }}>
					{visibleBlocks.map(({ index, block, top }) => (
						<BlockView key={index} block={block} index={index} top={top} onMeasure={measure} />
					))}
				</div>
			)}
		</div>
	);
}
