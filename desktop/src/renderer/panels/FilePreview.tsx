import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProjectFilePreview, ProjectFileTarget } from "../../bridge";
import { Icon } from "../Icon";
import { type RendererAPI, safeCodeFence, sourceLanguageForPath } from "../session";
import type { ThreadFileTarget } from "../thread/file-links";
import { MarkdownBody } from "../thread/MarkdownBody";
import { MarkdownDocument } from "../thread/markdown-client";
import {
	addressedSelection,
	formatBytes,
	highlightedLines,
	type SourcePage,
	type SourceSelection,
	sourcePages,
	sourceSelection,
} from "./file-source";
import { errorMessage } from "./report-shared";
import "./file-preview.css";

export type ReferenceFile = (file: ProjectFileTarget & { selectedText?: string }) => void;

export interface PreviewTarget extends ThreadFileTarget {
	openId: string;
}

// A second click on the same link is a new navigation, not a continuation of the previous page.
export function previewTarget(target: ThreadFileTarget): PreviewTarget {
	return { ...target, openId: crypto.randomUUID() };
}

interface PreviewProps {
	api: RendererAPI;
	projectId: string;
	target: PreviewTarget;
	onOpenFile: (target: ThreadFileTarget) => void;
	onReference?: ReferenceFile;
	onResolved?: (openId: string, relativePath: string) => void;
	onClose: () => void;
}

interface LoadedFile {
	file: ProjectFileTarget;
	preview: ProjectFilePreview;
}

function lineLabel(first: number, last = first) {
	return first === last ? `第 ${first} 行` : `第 ${first}–${last} 行`;
}

const SourceCode = memo(function SourceCode({
	page,
	file,
	language,
	wrap,
	onSelect,
}: {
	page: SourcePage;
	file: ProjectFileTarget;
	language?: string;
	wrap: boolean;
	onSelect: (value: SourceSelection | undefined) => void;
}) {
	const code = useRef<HTMLPreElement>(null);
	const viewport = useRef<HTMLDivElement>(null);
	const anchor = useRef<number | undefined>(undefined);
	const [highlighted, setHighlighted] = useState<string[]>();
	const first = Math.max(page.first, file.line ?? Infinity);
	const last = Math.min(page.last, file.endLine ?? file.line ?? 0);
	const lines = useMemo(() => page.text.split("\n"), [page]);

	useEffect(() => {
		if (!language || !page.text || page.clipped) return;
		const fence = safeCodeFence(page.text);
		const syntax = language === "tsx" ? "typescript" : language === "jsx" ? "javascript" : language;
		const doc = new MarkdownDocument(`${fence}${syntax}\n${page.text}\n${fence}`, false);
		doc.subscribe(() => {
			const block = doc.getBlock(0);
			// A late syntax pass must never invalidate an in-progress text selection.
			if (block?.kind !== "code" || block.code !== `${page.text}\n` || !code.current) return;
			if (!document.getSelection()?.containsNode(code.current, true))
				setHighlighted(highlightedLines(block.highlighted));
		});
		return () => doc.dispose();
	}, [language, page]);

	useLayoutEffect(() => {
		const root = viewport.current;
		if (!root || first > last) return;
		const start = root.querySelector<HTMLElement>(".source-band");
		const end = code.current?.children[last - page.first];
		if (!start || !(end instanceof HTMLElement)) return;
		const height = end.offsetTop + end.offsetHeight - start.offsetTop;
		root.scrollTop = start.offsetTop - Math.max(0, root.clientHeight - height) / 3;
	}, [page, first, last, wrap]);

	function selectLine(index: number, extend: boolean) {
		const block = code.current;
		if (!block) return;
		if (!extend || anchor.current === undefined) anchor.current = index;
		const from = block.children[Math.min(index, anchor.current)]?.firstElementChild;
		const to = block.children[Math.max(index, anchor.current)]?.firstElementChild;
		if (!from || !to) return;
		const range = document.createRange();
		range.setStart(from, 0);
		range.setEnd(to, to.childNodes.length);
		if (!viewport.current?.contains(document.activeElement)) viewport.current?.focus();
		const selection = document.getSelection();
		selection?.removeAllRanges();
		selection?.addRange(range);
	}

	useEffect(() => {
		function selectionChanged() {
			const selection = document.getSelection();
			const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
			if (!code.current || !range || range.collapsed || !code.current.contains(range.commonAncestorContainer)) {
				onSelect(undefined);
				return;
			}
			const prefix = range.cloneRange();
			prefix.selectNodeContents(code.current);
			prefix.setEnd(range.startContainer, range.startOffset);
			onSelect(sourceSelection(page, prefix.toString().length, range.toString()));
		}
		document.addEventListener("selectionchange", selectionChanged);
		return () => document.removeEventListener("selectionchange", selectionChanged);
	}, [onSelect, page]);

	return (
		<div className="source-scroll" tabIndex={0} ref={viewport} role="region" aria-label="文件原文" data-wrap={wrap}>
			<div className="thread-code source-sheet" style={{ gridTemplateRows: `repeat(${lines.length}, auto)` }}>
				<div className="source-numbers" role="group" aria-label="行号 · 按住 Shift 连续选择">
					{lines.map((_, index) => {
						const line = page.first + index;
						return (
							<button
								key={line}
								type="button"
								aria-label={`选择第 ${line} 行`}
								title="点击选行 · Shift + 点击选多行 · Ctrl+C 复制"
								tabIndex={line === (first <= last ? first : page.first) ? 0 : -1}
								className={line >= first && line <= last ? "is-addressed" : undefined}
								onMouseDown={event => event.preventDefault()}
								onClick={event => selectLine(index, event.shiftKey)}
								onKeyDown={event => {
									if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
									event.preventDefault();
									const next = index + (event.key === "ArrowUp" ? -1 : 1);
									const button = event.currentTarget.parentElement?.children[next];
									if (button instanceof HTMLButtonElement) {
										button.focus();
										selectLine(next, event.shiftKey);
									}
								}}
							>
								{line}
							</button>
						);
					})}
				</div>
				<pre ref={code}>
					{lines.map((text, index) => {
						const line = page.first + index;
						const markup = highlighted?.[index];
						return (
							<code key={line} className={line >= first && line <= last ? "source-band" : undefined}>
								{markup === undefined ? (
									<span>{text}</span>
								) : (
									<span dangerouslySetInnerHTML={{ __html: markup }} />
								)}
								{index < lines.length - 1 && "\n"}
							</code>
						);
					})}
				</pre>
			</div>
		</div>
	);
});

export function FilePreview(props: PreviewProps) {
	return <PreviewRequest key={props.target.openId} {...props} />;
}

function PreviewRequest({ api, projectId, target, onOpenFile, onResolved, onReference, onClose }: PreviewProps) {
	const body = useRef<HTMLElement>(null);
	const [loaded, setLoaded] = useState<LoadedFile>();
	const [error, setError] = useState("");
	const [wrap, setWrap] = useState(false);
	const [renderMarkdown, setRenderMarkdown] = useState(!target.line);
	const [pageIndex, setPageIndex] = useState(0);
	const [selection, setSelection] = useState<SourceSelection>();
	const [quoted, setQuoted] = useState<SourceSelection>();

	useEffect(() => {
		if (!quoted) return;
		const timer = window.setTimeout(() => setQuoted(undefined), 2400);
		return () => window.clearTimeout(timer);
	}, [quoted]);

	useLayoutEffect(() => {
		if (body.current) setWrap(body.current.clientWidth < 640);
	}, []);

	useEffect(() => {
		let current = true;
		async function load() {
			const file = await api.projects.resolveTarget(
				projectId,
				target.path,
				target.line,
				target.column,
				target.endLine,
			);
			if (!current) return;
			onResolved?.(target.openId, file.relativePath);
			const preview = await api.projects.readFile(file.projectId, file.relativePath, file.line);
			if (!current) return;
			setLoaded({ file, preview });
		}
		void load().catch(cause => {
			if (current) setError(errorMessage(cause));
		});
		return () => {
			current = false;
		};
	}, [api, projectId, target, onResolved]);

	const path = loaded?.file.relativePath ?? target.path;
	const name = loaded?.preview.name ?? path.split("/").at(-1);
	const directory = path.slice(0, path.lastIndexOf("/") + 1);
	const preview = loaded?.preview;
	const pages = useMemo(
		() => (preview ? sourcePages(preview.content, preview.startLine ?? 1, loaded?.file) : []),
		[preview, loaded],
	);
	const addressed = loaded?.file.line;
	const initial = addressed
		? Math.max(
				0,
				pages.findIndex(item => item.last >= addressed),
			)
		: 0;
	const index = initial + pageIndex;
	const page = pages[index];
	const language = sourceLanguageForPath(name ?? "");
	const markdown = language === "markdown" && renderMarkdown && pages.length === 1 && !page?.clipped;
	const location = useMemo(() => (loaded && page ? addressedSelection(page, loaded.file) : undefined), [loaded, page]);
	const quote = selection ?? location;
	const outside =
		addressed && (!pages.length || addressed < pages[0]!.first || addressed > pages.at(-1)!.last)
			? addressed
			: loaded?.file.endLine && loaded.file.endLine > (pages.at(-1)?.last ?? 0)
				? loaded.file.endLine
				: undefined;

	function attach(snippet?: SourceSelection) {
		if (!loaded || !onReference) return;
		try {
			onReference({ projectId, relativePath: loaded.file.relativePath, ...snippet });
			setQuoted(snippet);
			setError("");
		} catch (cause) {
			setError(errorMessage(cause));
		}
	}

	function changePage(offset: number) {
		setSelection(undefined);
		setQuoted(undefined);
		setPageIndex(pageIndex + offset);
	}

	return (
		<section className="file-preview" aria-label="文件预览" ref={body}>
			<header>
				<Icon name={language === "markdown" ? "file-markdown" : language ? "file-code" : "file"} size={18} />
				<div className="file-location" title={path}>
					<div>
						<strong>{name}</strong>
						{addressed && <small>定位 {lineLabel(addressed, loaded?.file.endLine)}</small>}
					</div>
					<span>{directory || "项目根目录"}</span>
				</div>
				{page && !markdown && (
					<button
						className="ui-btn source-wrap"
						type="button"
						aria-pressed={wrap}
						title={wrap ? "关闭自动换行" : "开启自动换行"}
						onClick={() => setWrap(!wrap)}
					>
						自动换行
					</button>
				)}
				{language === "markdown" && pages.length === 1 && !page?.clipped && (
					<button
						className="ui-btn"
						type="button"
						onClick={() => {
							setSelection(undefined);
							setRenderMarkdown(!markdown);
						}}
					>
						<Icon name={markdown ? "file-code" : "eye"} size={14} />
						{markdown ? "原文" : "预览"}
					</button>
				)}
				<button
					className="ui-icon-btn"
					type="button"
					onClick={onClose}
					aria-label="关闭文件预览"
					title="关闭预览 · Esc"
				>
					<Icon name="x" />
				</button>
			</header>
			{error && (
				<div className="file-warning" role="alert">
					{error}
				</div>
			)}
			{(preview?.truncated || page?.clipped || outside) && (
				<div className="file-warning" role="status">
					{outside ? `第 ${outside} 行不在预览范围内。` : ""}
					{preview?.truncated && `仅预览文件片段（${lineLabel(pages[0]?.first ?? 1, pages.at(-1)?.last)}）。`}
					{page?.clipped && "单行过长，仅显示此行的开头。"}
				</div>
			)}
			{!preview ? (
				<div className="file-placeholder" role="status">
					{error ? "无法预览此文件" : "正在读取文件…"}
				</div>
			) : !loaded || !page ? (
				<div className="file-placeholder">空文件</div>
			) : markdown ? (
				<div className="file-markdown">
					<MarkdownBody
						source={preview.content}
						onOpenLink={href => void api.app.openExternal(href).catch(cause => setError(errorMessage(cause)))}
						onOpenFile={next =>
							onOpenFile({ ...next, path: next.path.startsWith("/") ? next.path : directory + next.path })
						}
					/>
				</div>
			) : (
				<SourceCode
					key={index}
					page={page}
					file={loaded.file}
					language={language}
					wrap={wrap}
					onSelect={setSelection}
				/>
			)}
			{loaded && (
				<footer>
					{pages.length > 1 && page ? (
						<div className="file-pagination">
							<button
								className="ui-icon-btn"
								type="button"
								aria-label="上一段"
								disabled={!index}
								onClick={() => changePage(-1)}
							>
								<Icon name="chevron-left" />
							</button>
							<span title={lineLabel(page.first, page.last)}>
								{index + 1} / {pages.length}
							</span>
							<button
								className="ui-icon-btn"
								type="button"
								aria-label="下一段"
								disabled={index === pages.length - 1}
								onClick={() => changePage(1)}
							>
								<Icon name="chevron-right" />
							</button>
						</div>
					) : (
						<span className="file-size">{formatBytes(loaded.preview.sizeBytes)}</span>
					)}
					{onReference ? (
						<>
							<button
								className="ui-btn"
								type="button"
								onClick={() => attach()}
								title="将整个文件加入当前会话草稿"
							>
								<Icon name="plus" size={14} />
								引用文件
							</button>
							{!markdown && page && (
								<button
									className="ui-btn file-quote"
									type="button"
									disabled={!quote || (!!quoted && !selection)}
									title={
										selection
											? "将选中的原文和行号加入草稿"
											: location
												? "引用文件链接定位的原始行范围"
												: "在原文中选择要引用的内容"
									}
									onMouseDown={event => event.preventDefault()}
									onClick={() => attach(quote)}
								>
									{selection ? (
										`引用选区 ${lineLabel(selection.line, selection.endLine)}`
									) : quoted ? (
										<span role="status">
											<Icon name="check" size={14} />
											已引用{lineLabel(quoted.line, quoted.endLine)}
										</span>
									) : location ? (
										"引用定位行"
									) : (
										"引用选区"
									)}
								</button>
							)}
						</>
					) : (
						<span>请在此项目的本机会话中引用</span>
					)}
				</footer>
			)}
		</section>
	);
}
