import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectFileEntry, ProjectFilePreview, ProjectRef } from "../../bridge";
import { Icon } from "../Icon";
import type { RendererAPI } from "../session";
import { MarkdownBody } from "../thread/MarkdownBody";
import { errorMessage } from "./report-shared";

export function FilesPanel({ api }: { api: RendererAPI }) {
	const [projects, setProjects] = useState<ProjectRef[]>([]);
	const [projectId, setProjectId] = useState("");
	const [relativePath, setRelativePath] = useState("");
	const [entries, setEntries] = useState<ProjectFileEntry[]>([]);
	const [nextOffset, setNextOffset] = useState<number | null>(null);
	const [selectedPath, setSelectedPath] = useState("");
	const [preview, setPreview] = useState<ProjectFilePreview | null>(null);
	const [projectsLoading, setProjectsLoading] = useState(true);
	const [listing, setListing] = useState(false);
	const [previewing, setPreviewing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [listError, setListError] = useState<string | null>(null);
	const listRequest = useRef(0);
	const previewRequest = useRef(0);
	const project = projects.find(item => item.id === projectId) ?? null;

	const loadProjects = useCallback(async () => {
		setProjectsLoading(true);
		setError(null);
		try {
			const values = await api.projects.list();
			setProjects(values);
			setProjectId(previous => {
				if (values.some(item => item.id === previous)) return previous;
				const activeId = api.sessions.activeId();
				const activeProjectId = activeId ? api.sessions.get(activeId)?.descriptor.project?.id : undefined;
				const preferred = values.find(item => item.id === activeProjectId)
					?? (values.length === 1 ? values[0] : undefined);
				return preferred?.id ?? "";
			});
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setProjectsLoading(false);
		}
	}, [api]);

	useEffect(() => {
		void loadProjects();
	}, [loadProjects]);

	const loadPage = useCallback(
		async (offset: number, append: boolean) => {
			if (!projectId) return;
			const current = ++listRequest.current;
			setListing(true);
			setListError(null);
			try {
				const page = await api.projects.listFiles(projectId, relativePath, offset);
				if (current !== listRequest.current) return;
				setEntries(previous => {
					const next = append ? [...previous, ...page.entries] : page.entries;
					const unique = new Map<string, ProjectFileEntry>();
					for (const entry of next) unique.set(entry.relativePath, entry);
					return [...unique.values()].sort(compareEntries);
				});
				setNextOffset(page.nextOffset);
			} catch (cause) {
				if (current !== listRequest.current) return;
				setListError(errorMessage(cause));
				if (!append) setEntries([]);
				setNextOffset(null);
			} finally {
				if (current === listRequest.current) setListing(false);
			}
		},
		[api, projectId, relativePath],
	);

	useEffect(() => {
		listRequest.current++;
		previewRequest.current++;
		setEntries([]);
		setNextOffset(null);
		setSelectedPath("");
		setPreview(null);
		setPreviewing(false);
		setListing(false);
		setListError(null);
		setError(null);
		if (projectId) void loadPage(0, false);
		return () => {
			listRequest.current++;
			previewRequest.current++;
		};
	}, [projectId, relativePath, loadPage]);

	const openFile = useCallback(
		async (entry: ProjectFileEntry) => {
			if (entry.kind !== "file") return;
			setSelectedPath(entry.relativePath);
			setPreview(null);
			setPreviewing(true);
			setError(null);
			const current = ++previewRequest.current;
			try {
				const result = await api.projects.readFile(projectId, entry.relativePath);
				if (current !== previewRequest.current) return;
				setPreview(result);
			} catch (cause) {
				if (current !== previewRequest.current) return;
				setError(errorMessage(cause));
			} finally {
				if (current === previewRequest.current) setPreviewing(false);
			}
		},
		[api, projectId],
	);
	const openExternalLink = useCallback(
		(href: string) => {
			if (!/^(?:https?:|mailto:)/i.test(href)) return;
			void api.app.openExternal(href).catch(cause => setError(errorMessage(cause)));
		},
		[api],
	);

	const breadcrumbs = useMemo(() => relativePath.split("/").filter(Boolean), [relativePath]);
	const chooseProject = async () => {
		setError(null);
		try {
			const chosen = await api.projects.choose();
			if (!chosen) return;
			setProjects(previous => [chosen, ...previous.filter(item => item.id !== chosen.id)]);
			setProjectId(chosen.id);
			setRelativePath("");
		} catch (cause) {
			setError(errorMessage(cause));
		}
	};

	const enterDirectory = (entry: ProjectFileEntry) => {
		if (entry.kind === "directory") setRelativePath(entry.relativePath);
		else void openFile(entry);
	};

	return (
		<section className="desk-page panel-page">
			<header className="panel-heading">
				<div>
					<p className="panel-eyebrow">FILES</p>
					<h1>文件</h1>
					<p className="panel-lead">只读浏览所选项目；文件预览最多读取 1 MiB。</p>
				</div>
				<div className="panel-settings-actions">
					<button className="ui-btn" type="button" onClick={() => void chooseProject()}>
						<Icon name="folder" /> {project ? "更换项目" : "选择项目"}
					</button>
					<button className="ui-icon-btn" type="button" onClick={() => void loadProjects()} disabled={projectsLoading} title="刷新项目列表">
						<Icon name="refresh" />
					</button>
				</div>
			</header>

			<div className="panel-toolbar">
				<span className="panel-project-context">
					<Icon name="folder" size={14} />
					{project ? project.label : projectsLoading ? "正在读取已选项目…" : projects.length > 1 ? "选择项目根目录" : "尚未选择项目"}
				</span>
				{project && <span className="panel-updated">本地只读 · {project.label}</span>}
			</div>

			{error && <div className="panel-notice panel-notice-error" role="alert"><Icon name="alert" />{error}</div>}

			{project ? (
				<div className="panel-file-browser">
					<section className="panel-file-list" aria-label="项目文件">
						<nav className="panel-file-breadcrumbs" aria-label="路径">
							<button type="button" onClick={() => setRelativePath("")} title={project.label}>
								<Icon name="home" size={14} /> {project.label}
							</button>
							{breadcrumbs.map((part, index) => (
								<span className="panel-breadcrumb-part" key={`${part}-${index}`}>
									<Icon name="chevron-right" size={12} />
									<button type="button" onClick={() => setRelativePath(breadcrumbs.slice(0, index + 1).join("/"))}>
										{part}
									</button>
								</span>
							))}
						</nav>
						<div className="panel-file-entries">
							{relativePath && (
								<button className="panel-file-entry" type="button" onClick={() => setRelativePath(parentPath(relativePath))}>
									<Icon name="chevron-left" size={15} />
									<span>返回上级</span>
								</button>
							)}
							{entries.map(entry => {
								const selected = entry.relativePath === selectedPath;
								const icon = entry.kind === "directory"
									? "folder"
									: entry.name.toLowerCase().endsWith(".md") || entry.name.toLowerCase().endsWith(".markdown")
										? "file-markdown"
										: isSourceFile(entry.name) ? "file-code" : "file";
								return (
									<button
										className={`panel-file-entry ${selected ? "selected" : ""}`}
										key={entry.relativePath}
										type="button"
										onClick={() => enterDirectory(entry)}
									>
										<Icon name={icon} size={15} />
										<span>{entry.name}</span>
										{entry.kind === "file" && entry.sizeBytes != null && (
											<small>{formatBytes(entry.sizeBytes)}</small>
										)}
									</button>
								);
							})}
							{listing && entries.length === 0 && <div className="panel-file-empty">正在载入目录…</div>}
							{listError && <div className="panel-file-empty panel-text-error">{listError}</div>}
							{!listing && !listError && entries.length === 0 && <div className="panel-file-empty">此目录为空。</div>}
						</div>
						<div className="panel-files-controls">
							<span>{entries.length} 项已载入</span>
							{nextOffset != null && (
								<button className="ui-btn" type="button" onClick={() => void loadPage(nextOffset, true)} disabled={listing}>
									{listing ? "载入中…" : "加载更多"}
								</button>
							)}
						</div>
					</section>
					<section className="panel-file-preview" aria-label="文件预览">
						<div className="panel-file-preview-header">
							<span>{preview?.name ?? selectedPath.split("/").at(-1) ?? "预览"}</span>
							{preview && <span>{formatBytes(preview.sizeBytes)}</span>}
						</div>
						<div className="panel-file-preview-body">
							{previewing ? (
								<div className="panel-file-empty">正在读取文件…</div>
							) : preview ? (
								<>
									{preview.truncated && (
										<div className="panel-notice panel-file-truncated" role="status">
											<Icon name="alert" /> 文件超过 1 MiB，仅显示开头部分。
										</div>
									)}
									{isMarkdown(preview.name) ? (
										<MarkdownBody source={preview.content} onOpenLink={openExternalLink} />
									) : isSourceFile(preview.name) ? (
										<MarkdownBody source={sourcePreview(preview.name, preview.content)} onOpenLink={openExternalLink} />
									) : (
										<pre>{preview.content || "（空文件）"}</pre>
									)}
								</>
							) : selectedPath ? (
								<div className="panel-file-empty panel-text-error">无法读取文件。</div>
							) : (
								<div className="panel-file-empty">选择一个文件以查看内容；此页面不会修改项目。</div>
							)}
						</div>
					</section>
				</div>
			) : (
				<div className="panel-state panel-muted">
					{projectsLoading
						? "正在读取已选项目…"
						: projects.length === 0
							? "尚未选择项目；选择一个目录后即可只读浏览。"
							: "当前没有活动会话项目；选择一个已批准的项目目录以浏览文件。"}
				</div>
			)}
		</section>
	);
}

function compareEntries(left: ProjectFileEntry, right: ProjectFileEntry): number {
	if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
	return left.name.localeCompare(right.name, "zh-CN", { numeric: true, sensitivity: "base" });
}

function parentPath(value: string): string {
	const parts = value.split("/").filter(Boolean);
	parts.pop();
	return parts.join("/");
}

function isMarkdown(name: string): boolean {
	return /\.(md|markdown)$/i.test(name);
}

function isSourceFile(name: string): boolean {
	return /\.(c|cc|cpp|css|go|h|hpp|html|java|js|json|jsx|kt|kts|py|rs|sh|sql|toml|ts|tsx|xml|yaml|yml)$/i.test(name);
}

function sourcePreview(name: string, content: string): string {
	const language = sourceLanguage(name);
	let longestBackticks = 0;
	let backtickRun = 0;
	for (const character of content) {
		if (character === "`") {
			backtickRun++;
			longestBackticks = Math.max(longestBackticks, backtickRun);
		} else {
			backtickRun = 0;
		}
	}
	const fence = "`".repeat(Math.max(3, longestBackticks + 1));
	return `${fence}${language}\n${content}${content.endsWith("\n") ? "" : "\n"}${fence}`;
}

function sourceLanguage(name: string): string {
	const extension = name.split(".").at(-1)?.toLowerCase();
	const languages: Record<string, string> = {
		c: "c",
		cc: "cpp",
		cpp: "cpp",
		css: "css",
		go: "go",
		h: "c",
		hpp: "cpp",
		html: "html",
		java: "java",
		js: "javascript",
		json: "json",
		jsx: "jsx",
		kt: "kotlin",
		kts: "kotlin",
		py: "python",
		rs: "rust",
		sh: "bash",
		sql: "sql",
		toml: "toml",
		ts: "typescript",
		tsx: "tsx",
		xml: "xml",
		yaml: "yaml",
		yml: "yaml",
	};
	return extension ? languages[extension] ?? "" : "";
}

function formatBytes(value: number): string {
	if (!Number.isFinite(value) || value < 0) return "大小未知";
	if (value < 1024) return `${value} B`;
	if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
	return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}
