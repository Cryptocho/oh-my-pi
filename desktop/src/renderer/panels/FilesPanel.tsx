import {
	type KeyboardEvent,
	memo,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { ProjectFileEntry, ProjectFilePage, ProjectRef } from "../../bridge";
import { Icon } from "../Icon";
import type { RendererAPI } from "../session";
import type { ThreadFileTarget } from "../thread/file-links";
import { FileGlyph } from "./FileGlyph";
import { dragFileReference, formatFileReference } from "./file-reference";
import { errorMessage } from "./report-shared";
import { computedLineHeight, scrollByDiscreteWheel } from "../wheel-scroll";
import "./tree.css";

interface ProjectFilesProps {
	api: RendererAPI;
	project: ProjectRef;
	activePath?: string;
	onOpenFile: (file: ThreadFileTarget) => void;
}

interface Folder extends ProjectFilePage {
	loading?: boolean;
	error?: string;
}

interface TreeRow {
	path: string;
	name: string;
	kind: ProjectFileEntry["kind"] | "page";
	parent: string;
	depth: number;
	expanded?: boolean;
	loading?: boolean;
	empty?: boolean;
	error?: string;
}

const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

function compareEntries(left: ProjectFileEntry, right: ProjectFileEntry) {
	if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
	return collator.compare(left.name, right.name);
}

// Keyboard navigation and rendering share one visible order. A collapsed branch keeps
// its pages and expansion state but never requests a page, even during a refresh.
export function projectFileRows(
	label: string,
	expanded: ReadonlySet<string>,
	folders: ReadonlyMap<string, Folder>,
	activePath?: string,
) {
	const rows: TreeRow[] = [];
	const requests: string[] = [];
	function visit(row: TreeRow) {
		rows.push(row);
		if (row.kind !== "directory") return;
		const parent = row.path;
		row.expanded = expanded.has(parent);
		if (!row.expanded) return;
		const page = folders.get(parent);
		if (!page) {
			row.loading = true;
			requests.push(parent);
			return;
		}
		const depth = row.depth + 1;
		row.loading = page.loading;
		row.empty = !page.loading && !page.error && !page.entries.length && page.nextOffset === null;
		for (const entry of page.entries) {
			visit({ path: entry.relativePath, name: entry.name, kind: entry.kind, parent, depth });
		}
		if (!page.error && (page.nextOffset === null || (page.loading && !page.entries.length))) return;
		// Only follow the active file's own chain, never unrelated siblings or subtrees.
		const prefix = parent ? `${parent}/` : "";
		if (activePath?.startsWith(prefix) && !page.error && !page.loading) {
			const child = activePath.slice(prefix.length).split("/", 1)[0];
			if (!page.entries.some(entry => entry.name === child)) requests.push(parent);
		}
		// Real relative paths never end in a slash. The page control survives retries.
		rows.push({
			path: `${parent}/`,
			parent,
			depth,
			kind: "page",
			loading: page.loading,
			error: page.error,
			name: page.error ? `重试 · ${page.error}` : page.loading ? "正在载入…" : "加载更多…",
		});
	}
	visit({ path: "", name: label, kind: "directory", parent: "", depth: 0 });
	return { rows, requests };
}

export const ProjectFiles = memo(function ProjectFiles(props: ProjectFilesProps) {
	return <ProjectTree key={props.project.id} {...props} />;
});

function ProjectTree({ api, project, activePath, onOpenFile }: ProjectFilesProps) {
	const tree = useRef<HTMLDivElement>(null);
	const id = useId();
	const [visible, setVisible] = useState(false);
	const [expanded, setExpanded] = useState(() => new Set([""]));
	const [{ folders, cursor }, setTree] = useState(() => ({ folders: new Map<string, Folder>(), cursor: "" }));
	const [feedback, setFeedback] = useState<{ path: string; copied: boolean }>();
	const { rows, requests } = useMemo(
		() => projectFileRows(project.label, expanded, folders, activePath),
		[project.label, expanded, folders, activePath],
	);
	const index = Math.max(
		0,
		rows.findIndex(row => row.path === cursor),
	);

	// The sidebar can switch to sessions without unmounting this tree.
	useLayoutEffect(() => {
		const element = tree.current!;
		const observer = new ResizeObserver(() => setVisible(element.clientHeight > 0));
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		const root = tree.current;
		if (!root) return;
		const onWheel = (event: WheelEvent) => {
			const rowHeight = root.querySelector<HTMLElement>(".project-tree-row")?.getBoundingClientRect().height;
			scrollByDiscreteWheel(event, root, rowHeight || computedLineHeight(root));
		};
		root.addEventListener("wheel", onWheel, { passive: false });
		return () => root.removeEventListener("wheel", onWheel);
	}, []);

	useEffect(() => {
		if (!activePath) return;
		setTree(previous => ({ ...previous, cursor: activePath }));
		setExpanded(previous => {
			const next = new Set(previous).add("");
			for (let i = activePath.indexOf("/"); i !== -1; i = activePath.indexOf("/", i + 1)) {
				next.add(activePath.slice(0, i));
			}
			return next;
		});
	}, [activePath]);

	useLayoutEffect(() => {
		if (visible && rows[index].path === cursor && (cursor || tree.current === document.activeElement)) {
			tree.current?.children[index]?.scrollIntoView({ block: "nearest" });
		}
	}, [visible, cursor, index, rows[index].path]);

	const load = useCallback(
		async (path: string, previous?: Folder) => {
			if (previous?.loading) return;
			const offset = previous?.nextOffset ?? 0;
			const pending = { entries: previous?.entries ?? [], nextOffset: offset, loading: true };
			setTree(state => ({ ...state, folders: new Map(state.folders).set(path, pending) }));
			let result: Folder;
			let first: string | undefined;
			try {
				const page = await api.projects.listFiles(project.id, path, offset);
				const entries = new Map([...pending.entries, ...page.entries].map(entry => [entry.relativePath, entry]));
				result = { entries: [...entries.values()].sort(compareEntries), nextOffset: page.nextOffset };
				first = page.entries[0]?.relativePath;
			} catch (cause) {
				result = { ...pending, loading: false, error: errorMessage(cause) };
			}
			setTree(state => {
				// Refresh may already have replaced this request, even for the same path.
				if (state.folders.get(path) !== pending) return state;
				return {
					folders: new Map(state.folders).set(path, result),
					cursor: state.cursor === `${path}/` && !result.error ? (first ?? path) : state.cursor,
				};
			});
		},
		[api, project.id],
	);

	useEffect(() => {
		if (visible) for (const path of requests) void load(path, folders.get(path));
	}, [visible, requests, folders, load]);

	const refresh = useCallback(() => {
		setTree(state => ({ ...state, folders: new Map() }));
	}, []);

	const copy = useCallback(async (path: string) => {
		try {
			await navigator.clipboard.writeText(formatFileReference(path));
			setFeedback({ path, copied: true });
		} catch {
			setFeedback({ path, copied: false });
		}
	}, []);
	useEffect(() => {
		if (!feedback) return;
		const timeout = window.setTimeout(() => setFeedback(undefined), 1400);
		return () => window.clearTimeout(timeout);
	}, [feedback]);

	const activate = useCallback(
		(row: TreeRow) => {
			tree.current?.focus();
			setTree(state => ({ ...state, cursor: row.path }));
			if (row.kind === "file") onOpenFile({ path: row.path });
			else if (row.kind === "page") void load(row.parent, folders.get(row.parent));
			else
				setExpanded(previous => {
					const next = new Set(previous);
					if (!next.delete(row.path)) next.add(row.path);
					return next;
				});
		},
		[folders, load, onOpenFile],
	);

	function navigate(event: KeyboardEvent<HTMLDivElement>) {
		if (event.target !== event.currentTarget || event.nativeEvent.isComposing || event.altKey || event.shiftKey)
			return;
		const row = rows[index];
		if (event.ctrlKey || event.metaKey) {
			if (event.key.toLowerCase() !== "c" || !row.path || row.kind === "page") return;
			event.preventDefault();
			void copy(row.path);
			return;
		}
		let next: string | undefined;
		switch (event.key) {
			case "Home":
				next = "";
				break;
			case "End":
				next = rows.at(-1)?.path;
				break;
			case "ArrowUp":
				next = rows[index - 1]?.path;
				break;
			case "ArrowDown":
				next = rows[index + 1]?.path;
				break;
			case "PageUp":
			case "PageDown": {
				const height = event.currentTarget.firstElementChild!.clientHeight;
				const jump = Math.max(1, Math.floor(event.currentTarget.clientHeight / height) - 1);
				const target = index + (event.key === "PageDown" ? jump : -jump);
				next = rows[Math.max(0, Math.min(rows.length - 1, target))].path;
				break;
			}
			case "ArrowLeft":
				if (row.expanded) activate(row);
				else next = row.parent;
				break;
			case "ArrowRight":
				if (row.kind === "directory" && !row.expanded) activate(row);
				else if (row.expanded && rows[index + 1]?.parent === row.path) next = rows[index + 1].path;
				break;
			case "Enter":
			case " ":
				if (!event.repeat) activate(row);
				break;
			case "F5":
				refresh();
				break;
			default:
				return;
		}
		event.preventDefault();
		if (next !== undefined) setTree(state => ({ ...state, cursor: next }));
	}

	return (
		<div
			className="project-tree"
			role="tree"
			aria-label="项目文件"
			aria-activedescendant={`${id}-${index}`}
			ref={tree}
			tabIndex={0}
			onKeyDown={navigate}
		>
			{rows.map((row, i) => (
				<TreeItem
					key={row.path}
					id={`${id}-${i}`}
					row={row}
					projectId={project.id}
					current={activePath === row.path}
					focused={i === index}
					copied={feedback?.path === row.path ? feedback.copied : undefined}
					onActivate={activate}
					onCopy={copy}
					onRefresh={refresh}
				/>
			))}
		</div>
	);
}

const TreeItem = memo(function TreeItem({
	row,
	id,
	projectId,
	current,
	focused,
	copied,
	onActivate,
	onCopy,
	onRefresh,
}: {
	row: TreeRow;
	id: string;
	projectId: string;
	current: boolean;
	focused: boolean;
	copied?: boolean;
	onActivate: (row: TreeRow) => void;
	onCopy: (path: string) => void;
	onRefresh: () => void;
}) {
	const root = !row.path;
	const action = root
		? "刷新文件树 · F5"
		: copied === undefined
			? "复制相对路径 · Ctrl+C"
			: copied
				? "已复制"
				: "复制失败";
	return (
		<div className="project-tree-row" role="none" data-focused={focused} data-current={current}>
			<div
				className="project-tree-entry"
				role="treeitem"
				id={id}
				aria-level={row.depth + 1}
				aria-expanded={row.expanded}
				aria-current={current}
				aria-selected={current}
				aria-busy={row.loading}
				aria-disabled={row.kind === "page" && row.loading}
				data-kind={row.kind}
				title={row.kind === "page" ? row.name : row.path || row.name}
				draggable={row.kind === "file"}
				onDragStart={event => dragFileReference(event.dataTransfer, projectId, row.path)}
				onClick={() => onActivate(row)}
			>
				<span className="project-tree-rails" style={{ width: `${row.depth}em` }} />
				<span className="project-tree-disclosure">
					{row.kind === "directory" && <Icon name={row.loading ? "loader" : "chevron-right"} size={13} />}
				</span>
				{row.kind === "page" ? (
					<Icon name={row.error ? "alert" : "more"} className={row.error ? "panel-text-error" : ""} />
				) : (
					<FileGlyph path={row.path} directory={row.kind === "directory"} expanded={row.expanded} />
				)}
				<span className="project-tree-name">{row.name}</span>
				{row.empty && <small>空</small>}
			</div>
			{row.kind !== "page" && (
				<button
					className="project-tree-action"
					type="button"
					tabIndex={-1}
					title={action}
					aria-label={action}
					data-copied={copied}
					onMouseDown={event => event.preventDefault()}
					onClick={event => {
						event.stopPropagation();
						if (root) onRefresh();
						else onCopy(row.path);
					}}
				>
					<Icon name={root ? "refresh" : copied === undefined ? "copy" : copied ? "check" : "alert"} size={15} />
				</button>
			)}
		</div>
	);
});
