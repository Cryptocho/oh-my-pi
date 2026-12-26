import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectFileEntry, ProjectRef } from "../../bridge";
import { Icon } from "../Icon";
import { type RendererAPI, sourceLanguageForPath } from "../session";
import type { ThreadFileTarget } from "../thread/file-links";
import { FilePreview, type PreviewTarget, previewTarget, type ReferenceFile } from "./FilePreview";
import { formatBytes } from "./file-source";
import { errorMessage } from "./report-shared";

interface FilesPanelProps {
	api: RendererAPI;
	activeProjectId?: string;
	onReference: ReferenceFile;
}

export function FilesPanel({ api, activeProjectId, onReference }: FilesPanelProps) {
	const [projects, setProjects] = useState<ProjectRef[]>([]);
	const [projectId, setProjectId] = useState(activeProjectId);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const project = projects.find(item => item.id === projectId);

	const loadProjects = useCallback(async () => {
		setLoading(true);
		setError("");
		try {
			const values = await api.projects.list();
			setProjects(values);
			setProjectId(previous => values.find(item => item.id === previous)?.id ?? values[0]?.id);
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setLoading(false);
		}
	}, [api]);

	useEffect(() => {
		void loadProjects();
	}, [loadProjects]);

	async function chooseProject() {
		setError("");
		try {
			const chosen = await api.projects.choose();
			if (!chosen) return;
			setProjects(previous => [chosen, ...previous.filter(item => item.id !== chosen.id)]);
			setProjectId(chosen.id);
		} catch (cause) {
			setError(errorMessage(cause));
		}
	}

	return (
		<section className="desk-page files-panel">
			<header className="files-toolbar">
				<Icon name="folder" />
				{project ? (
					<select
						className="ui-field"
						value={project.id}
						aria-label="浏览项目"
						onChange={event => setProjectId(event.target.value)}
					>
						{projects.map(item => (
							<option key={item.id} value={item.id}>
								{item.label}
								{item.id === activeProjectId ? " · 当前会话" : ""}
							</option>
						))}
					</select>
				) : (
					<span>{loading ? "正在读取项目…" : "尚未选择项目"}</span>
				)}
				<span>本地只读</span>
				<button className="ui-btn" type="button" disabled={loading} onClick={() => void chooseProject()}>
					<Icon name="folder-open" />
					打开目录
				</button>
				<button
					className="ui-icon-btn"
					type="button"
					onClick={() => void loadProjects()}
					disabled={loading}
					aria-label="刷新项目列表"
					title="刷新项目列表"
				>
					<Icon name="refresh" />
				</button>
			</header>
			{error && (
				<div className="panel-notice panel-notice-error" role="alert">
					<Icon name="alert" />
					{error}
				</div>
			)}
			{project ? (
				<ProjectBrowser
					key={project.id}
					api={api}
					project={project}
					onReference={project.id === activeProjectId ? onReference : undefined}
				/>
			) : (
				!loading && <div className="file-placeholder">选择本地项目目录后即可浏览文件。</div>
			)}
		</section>
	);
}

function ProjectBrowser({
	api,
	project,
	onReference,
}: {
	api: RendererAPI;
	project: ProjectRef;
	onReference?: ReferenceFile;
}) {
	const browser = useRef<HTMLDivElement>(null);
	const [target, setTarget] = useState<PreviewTarget>();
	function openFile(file: ThreadFileTarget) {
		setTarget(previewTarget(file));
	}

	function closePreview() {
		setTarget(undefined);
		browser.current?.querySelector<HTMLButtonElement>(".panel-file-entry[aria-current=true]")?.focus();
	}

	return (
		<div
			className="panel-file-browser"
			ref={browser}
			onKeyDown={event => {
				if (event.key === "Escape" && target && !event.nativeEvent.isComposing) {
					event.preventDefault();
					closePreview();
				}
			}}
		>
			<ProjectFiles
				api={api}
				project={project}
				activePath={target?.path}
				onOpenFile={openFile}
				onNavigate={() => setTarget(undefined)}
			/>
			{target ? (
				<FilePreview
					api={api}
					projectId={project.id}
					target={target}
					onOpenFile={openFile}
					onReference={onReference}
					onClose={closePreview}
				/>
			) : (
				<div className="file-placeholder">
					<Icon name="file-code" size={28} />
					{onReference ? "选择文件以预览，选中原文可引用到当前会话" : "选择文件以预览"}
				</div>
			)}
		</div>
	);
}

export function ProjectFiles({
	api,
	project,
	activePath,
	followFile,
	onOpenFile,
	onNavigate,
}: {
	api: RendererAPI;
	project: ProjectRef;
	activePath?: string;
	followFile?: boolean;
	onOpenFile: (file: ThreadFileTarget) => void;
	onNavigate?: () => void;
}) {
	const parent = followFile && activePath ? activePath.split("/").slice(0, -1).join("/") : "";
	const [directory, changeDirectory] = useState(parent);
	function setDirectory(path: string) {
		if (path !== directory) onNavigate?.();
		changeDirectory(path);
	}
	const [entries, setEntries] = useState<ProjectFileEntry[]>([]);
	const [nextOffset, setNextOffset] = useState<number | null>(null);
	const [listing, setListing] = useState(false);
	const [error, setError] = useState("");
	const listRequest = useRef(0);
	const list = useRef<HTMLDivElement>(null);
	const breadcrumbs = directory.split("/").filter(Boolean);

	const loadPage = useCallback(
		async (offset: number) => {
			const current = ++listRequest.current;
			setListing(true);
			setError("");
			try {
				const page = await api.projects.listFiles(project.id, directory, offset);
				if (current !== listRequest.current) return;
				setEntries(previous => {
					const next = offset ? [...previous, ...page.entries] : page.entries;
					const unique = new Map(next.map(entry => [entry.relativePath, entry]));
					return [...unique.values()].sort(compareEntries);
				});
				setNextOffset(page.nextOffset);
			} catch (cause) {
				if (current === listRequest.current) setError(errorMessage(cause));
			} finally {
				if (current === listRequest.current) setListing(false);
			}
		},
		[api, directory, project.id],
	);

	useEffect(() => {
		setEntries([]);
		setNextOffset(null);
		void loadPage(0);
		return () => {
			listRequest.current++;
		};
	}, [loadPage]);

	useEffect(() => {
		if (followFile && activePath) changeDirectory(parent);
	}, [activePath, parent, followFile]);
	useEffect(() => {
		if (followFile) list.current?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
	}, [activePath, entries, followFile]);
	return (
		<section className="panel-file-list" aria-label="项目文件">
			<nav className="panel-file-breadcrumbs" aria-label="路径">
				<button type="button" onClick={() => setDirectory("")} title={project.label} aria-label="项目根目录">
					<Icon name="home" size={15} />
				</button>
				{breadcrumbs.length ? (
					breadcrumbs.map((part, index) => (
						<span className="panel-breadcrumb-part" key={index}>
							<Icon name="chevron-right" size={12} />
							<button type="button" onClick={() => setDirectory(breadcrumbs.slice(0, index + 1).join("/"))}>
								{part}
							</button>
						</span>
					))
				) : (
					<span>项目根目录</span>
				)}
			</nav>
			<div className="panel-file-entries" ref={list}>
				{directory && (
					<button
						className="panel-file-entry"
						type="button"
						onClick={() => setDirectory(breadcrumbs.slice(0, -1).join("/"))}
					>
						<Icon name="chevron-left" size={15} />
						<span>返回上级</span>
					</button>
				)}
				{entries.map(entry => {
					const language = sourceLanguageForPath(entry.name);
					const icon =
						entry.kind === "directory"
							? "folder"
							: language === "markdown"
								? "file-markdown"
								: language
									? "file-code"
									: "file";
					return (
						<button
							className="panel-file-entry"
							key={entry.relativePath}
							type="button"
							title={entry.name}
							aria-current={entry.relativePath === activePath}
							onClick={() =>
								entry.kind === "directory"
									? setDirectory(entry.relativePath)
									: onOpenFile({ path: entry.relativePath })
							}
						>
							<Icon name={icon} size={15} />
							<span>{entry.name}</span>
							{entry.kind === "file" && entry.sizeBytes != null && <small>{formatBytes(entry.sizeBytes)}</small>}
						</button>
					);
				})}
				{listing && !entries.length && <div className="file-placeholder">正在载入目录…</div>}
				{error && (
					<div className="file-placeholder panel-text-error" role="alert">
						{error}
					</div>
				)}
				{!listing && !error && !entries.length && <div className="file-placeholder">此目录为空。</div>}
			</div>
			<div className="panel-files-controls">
				<span>{entries.length} 项</span>
				{nextOffset != null && (
					<button className="ui-btn" type="button" onClick={() => void loadPage(nextOffset)} disabled={listing}>
						{listing ? "载入中…" : "加载更多"}
					</button>
				)}
			</div>
		</section>
	);
}

function compareEntries(left: ProjectFileEntry, right: ProjectFileEntry): number {
	if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
	return left.name.localeCompare(right.name, "zh-CN", { numeric: true, sensitivity: "base" });
}
