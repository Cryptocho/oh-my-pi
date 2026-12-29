import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type CSSProperties,
	type DragEvent,
	type PointerEvent,
} from "react";
import "./base.css";
import { Access, Dialog, Requests } from "./Access";
import { Activity, activityFor } from "./Activity";
import { isLive, workLabels, workPhase } from "./work-state";
import { revealInsertion, useIndicator, useMotionEnvironment, useReveal, useSidebarMotion } from "./motion";
import { Brand } from "./Brand";
import { Composer } from "./Composer";
import { Icon, type IconName } from "./Icon";
import { WindowControls } from "./WindowControls";
import { GitControl, QuotaControl } from "./Metrics";
import { InstancesPanel, SettingsPanel, StatisticsPanel, UsagePanel } from "./panels";
import {
	FilePreview,
	type PreviewTarget,
	type PreviewViewState,
	previewTarget,
	type ReferenceFile,
} from "./panels/FilePreview";
import { ProjectFiles } from "./panels/FilesPanel";
import { FileGlyph } from "./panels/FileGlyph";
import { insertFileReferenceAt, PROJECT_FILE_REFERENCE_MIME, readDraggedFileReference } from "./panels/file-reference";
import { Questions } from "./Questions";
import { CommandPalette } from "./commands/CommandPalette";
import { CommandResult } from "./commands/CommandResult";
import { buildCommandCatalog, type CommandDeckProps, type DesktopCommandAvailability } from "./commands/catalog";
import { runDesktopCommand } from "./commands/execute";
import type { ProjectRef } from "../bridge";
import {
	closeSourceTab as closeSourceTabState,
	EMPTY_SOURCE_TABS,
	openSourceTab,
	resolveSourceTab,
	selectSourceTab as selectSourceTabState,
	type SessionSourceTabs,
} from "./source-tabs";
import { sessionComposerKey, sessionDraftKey } from "./session";
import type {
	AppRoute,
	RendererAPI,
	SessionConnection,
	SessionDescriptor,
	SessionId,
	SessionSnapshot,
} from "./session";
import { Thread } from "./thread";
import type { ThreadFileTarget } from "./thread/file-links";
import "./shell.css";

export interface ShellProps {
	api: RendererAPI;
	route: AppRoute;
	onRouteChange: (route: AppRoute) => void;
	activeSessionId: SessionId | null;
	onSelectSession: (id: SessionId) => void;
	onNewSession: (cwd?: string) => void | Promise<void>;
	onOpenDirectory: () => void | Promise<void>;
	onOpenSession: (descriptor: SessionDescriptor) => void | Promise<void>;
	onCloseSession: (id: SessionId) => void;
	startupError?: string;
	onRetryStartup?: () => void;
}

const routes: { kind: AppRoute["kind"]; icon: IconName; title: string }[] = [
	{ kind: "instances", icon: "devices", title: "实例" },
	{ kind: "usage", icon: "quota", title: "用量" },
	{ kind: "statistics", icon: "chart", title: "统计" },
	{ kind: "settings", icon: "settings", title: "设置" },
];

function readPreference<T>(key: string, fallback: T, parse: (value: string) => T): T {
	try {
		const value = localStorage.getItem(`omp.desktop.${key}`);
		return value === null ? fallback : parse(value);
	} catch {
		return fallback;
	}
}

function storePreference(key: string, value: string) {
	try {
		localStorage.setItem(`omp.desktop.${key}`, value);
	} catch {
		// Preferences are optional; a locked-down profile should not block the shell.
	}
}

function boundedWidth(value: number) {
	return Math.max(224, Math.min(460, Math.round(value)));
}

function sourceTabViewKey(sessionId: string, projectId: string, openId: string) {
	return `${sessionId}\0${projectId}\0${openId}`;
}

function running(snapshot: SessionSnapshot | null) {
	if (!snapshot) return false;
	return snapshot.kind === "remote"
		? snapshot.status.state === "working"
		: snapshot.state.isStreaming || snapshot.state.isCompacting || snapshot.state.isSettled === false;
}

function useSession<T>(connection: SessionConnection | undefined, select: (snapshot: SessionSnapshot | null) => T) {
	const subscribe = useCallback(
		(notify: () => void) =>
			connection?.subscribe(event => {
				if (event.type !== "transcript.update" && event.type !== "transcript.append") notify();
			}) ?? (() => {}),
		[connection],
	);
	return useSyncExternalStore(subscribe, () => select(connection?.getSnapshot() ?? null));
}

function isCurrentComposerScope(connection: SessionConnection | undefined, key: string | undefined): boolean {
	if (!connection || !key || sessionComposerKey(connection.descriptor) !== key) return false;
	const snapshot = connection.getSnapshot();
	return snapshot?.kind !== "local" || snapshot.sessionSwitching !== true;
}

// Extensions can request a decision before the RPC handshake returns the first snapshot.
function StartingSession({ connection }: { connection: SessionConnection }) {
	const ask = useSession(connection, () => connection.getPendingAsks?.()[0]);
	return (
		<section className="desk-starting">
			{ask ? (
				<div className="composer-frame">
					<Questions
						key={"askId" in ask ? ask.askId : ask.id}
						ask={ask}
						commands={connection.commands}
						readOnly={false}
					/>
				</div>
			) : (
				<span role="status">
					<Icon name="loader" />
					正在启动本机会话…
				</span>
			)}
		</section>
	);
}

function SessionRow({
	descriptor,
	currentProjectId,
	connection,
	active,
	select,
	close,
	archive,
	restore,
	showSessionId,
}: {
	descriptor: SessionDescriptor;
	currentProjectId?: string;
	connection?: SessionConnection;
	active: boolean;
	select?: () => void;
	close?: () => void;
	archive?: () => void;
	restore?: () => void;
	showSessionId?: boolean;
}) {
	const phase = useSession(connection, snapshot =>
		!connection
			? "idle"
			: !snapshot && connection.getPendingAsks?.().length
				? "waiting"
				: workPhase(snapshot, descriptor.connected),
	);
	const state = phase === "idle" ? "" : workLabels[phase];
	const icon = !connection ? "history" : descriptor.kind === "remote" ? "remote" : "chat";
	const title = descriptor.title.trim() || "新会话";
	const shortSessionId = showSessionId && descriptor.kind === "local" ? descriptor.sessionId.slice(-6) : undefined;
	const caption = [
		descriptor.project?.label === title || (currentProjectId && descriptor.projectId === currentProjectId)
			? undefined
			: descriptor.project?.label,
		state,
		descriptor.connected && connection?.getSnapshot()?.controlRequests?.length ? "控制申请待审批" : undefined,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<div className={`desk-session${active ? " is-active" : ""}`} data-phase={phase}>
			{active && <i className="desk-session-mark" aria-hidden="true" />}
			<button
				className="desk-session-main"
				type="button"
				aria-label={
					restore
						? `恢复到最近会话：${title}（${descriptor.sessionId.slice(-6)}）`
						: shortSessionId
							? `${title}（${descriptor.sessionId.slice(-6)}）`
							: undefined
				}
				aria-current={active ? "page" : undefined}
				onClick={restore ?? select}
				title={
					restore
						? `恢复到最近会话 · ID ${descriptor.sessionId.slice(-6)}`
						: [title, shortSessionId ? `ID ${shortSessionId}` : undefined, caption].filter(Boolean).join(" · ")
				}
			>
				{isLive(phase) ? (
					<i className="work-beacon" data-live="true" />
				) : (
					<Icon name={phase === "offline" ? "alert" : state ? "question" : icon} size={15} />
				)}
				<span>
					<span className="desk-session-title">
						{title}
						{shortSessionId && <small className="desk-session-id"> · ID {shortSessionId}</small>}
					</span>
					{caption && <small>{caption}</small>}
				</span>
			</button>
			{close && (
				<button
					type="button"
					className="ui-icon-btn"
					aria-label={`关闭 ${title}`}
					title="关闭活动会话；保留在最近会话"
					onClick={close}
				>
					<Icon name="x" size={14} />
				</button>
			)}
			{archive && (
				<button
					type="button"
					className="ui-icon-btn"
					aria-label={`归档 ${title}`}
					title="归档 · 仅从桌面隐藏"
					onClick={archive}
				>
					<Icon name="archive" size={14} />
				</button>
			)}
			{restore && (
				<button
					type="button"
					className="desk-session-action"
					aria-label={`恢复到最近会话：${title}（${descriptor.sessionId.slice(-6)}）`}
					title="恢复到最近会话"
					onClick={restore}
				>
					<Icon name="refresh" size={12} />
					恢复
				</button>
			)}
		</div>
	);
}

function Sidebar({
	api,
	activeSessionId,
	route,
	onRouteChange,
	onOpenDirectory,
	onNewSession,
	onCloseSession,
	onOpenSession,
	onSelectSession,
	mode,
	onModeChange,
	project,
	activePath,
	onOpenFile,
	snapshot,
	report,
}: ShellProps & {
	mode: "sessions" | "project";
	onModeChange: (mode: "sessions" | "project") => void;
	project?: ProjectRef;
	activePath?: string;
	onOpenFile: (target: ThreadFileTarget, projectId: string) => void;
	snapshot: SessionSnapshot | null;
	report: (message: string) => void;
}) {
	const [search, setSearch] = useState<string>();
	const [archivedVisible, setArchivedVisible] = useState(false);
	const [closing, setClosing] = useState<SessionDescriptor>();
	const query = search?.trim().toLowerCase();
	const filter = (descriptor: SessionDescriptor) =>
		!query || `${descriptor.title} ${descriptor.project?.label ?? ""}`.toLowerCase().includes(query);
	const liveRecords = api.sessions.list();
	const recentRecords = api.sessions.recent();
	const archivedRecords = api.sessions.archived();
	const live = liveRecords.filter(filter);
	const recent = recentRecords.filter(filter);
	const archived = search === undefined ? archivedRecords : [];
	const archivedCount = archivedRecords.length;
	const showArchived = search === undefined && archivedVisible && archivedCount > 0;
	const titleCounts = new Map<string, number>();
	for (const item of [...liveRecords, ...recentRecords, ...archivedRecords]) {
		const title = item.title.trim() || "新会话";
		titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
	}
	const showSessionId = (item: SessionDescriptor) => (titleCounts.get(item.title.trim() || "新会话") ?? 0) > 1;
	const currentProjectId = activeSessionId ? api.sessions.get(activeSessionId)?.descriptor.projectId : undefined;
	const modeInk = useIndicator<HTMLDivElement>(mode, ".desk-mode-ink");
	const sessionInk = useIndicator<HTMLDivElement>(activeSessionId, ".desk-session-mark", true);
	const body = useReveal<HTMLDivElement>(mode, mode === "project" ? "8px 0" : "-8px 0");
	const treeProjectId = project?.id;
	const openProjectFile = useCallback(
		(target: ThreadFileTarget) => {
			if (treeProjectId) onOpenFile(target, treeProjectId);
		},
		[onOpenFile, treeProjectId],
	);
	return (
		<aside className="desk-sidebar" aria-label="工作区">
			<header>
				<Brand size={24} />
				<strong>OMP</strong>
				{mode === "project" && (
					<button
						className="ui-icon-btn"
						type="button"
						onClick={onOpenDirectory}
						title="打开或切换项目目录"
						aria-label="打开或切换项目目录"
					>
						<Icon name="folder-open" size={16} />
					</button>
				)}
			</header>
			<div ref={modeInk} className="desk-sidebar-switch" role="tablist" aria-label="侧栏内容">
				<button
					type="button"
					role="tab"
					aria-selected={mode === "sessions"}
					onClick={() => onModeChange("sessions")}
					title="会话"
				>
					{mode === "sessions" && <i aria-hidden="true" className="desk-mode-ink" />}
					<Icon name="chat" size={15} />
					会话
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={mode === "project"}
					onClick={() => onModeChange("project")}
					title="项目文件"
				>
					{mode === "project" && <i aria-hidden="true" className="desk-mode-ink" />}
					<Icon name="files" size={15} />
					项目
				</button>
			</div>
			<div ref={body} className="desk-sidebar-body">
				<div className="desk-sidebar-pane" hidden={mode !== "sessions"}>
					<div className="desk-create">
						<button type="button" onClick={() => onNewSession()}>
							<Icon name="plus" />
							新建会话<kbd>Ctrl+N</kbd>
						</button>
						<button
							type="button"
							aria-label="打开项目目录"
							title="打开或切换项目 · Ctrl+O"
							onClick={onOpenDirectory}
						>
							<Icon name="folder-open" size={17} />
						</button>
					</div>
					<div ref={sessionInk} className="desk-sessions">
						<div className="desk-list-head">
							{search === undefined ? (
								<>
									<span>当前会话</span>
									<button
										className="ui-icon-btn"
										type="button"
										title="查找会话"
										aria-label="查找会话"
										onClick={() => setSearch("")}
									>
										<Icon name="search" size={14} />
									</button>
								</>
							) : (
								<>
									<input
										autoFocus
										type="search"
										placeholder="标题或项目名"
										aria-label="搜索会话"
										value={search}
										onChange={event => setSearch(event.target.value)}
										onKeyDown={event => {
											if (event.key === "Escape" && !event.nativeEvent.isComposing) {
												event.stopPropagation();
												setSearch(undefined);
											}
										}}
									/>
									<button
										className="ui-icon-btn"
										type="button"
										aria-label="结束查找"
										onClick={() => setSearch(undefined)}
									>
										<Icon name="x" size={14} />
									</button>
								</>
							)}
						</div>
						{live.map(descriptor => {
							const connection = api.sessions.get(descriptor.id);
							return (
								<SessionRow
									key={descriptor.id}
									descriptor={descriptor}
									currentProjectId={currentProjectId}
									connection={connection}
									active={route.kind === "chat" && descriptor.id === activeSessionId}
									select={() => onSelectSession(descriptor.id)}
									close={() => {
										const snapshot = connection?.getSnapshot() ?? null;
										if (
											running(snapshot) ||
											(snapshot?.asks.length ?? connection?.getPendingAsks?.().length) ||
											api.drafts.hasContent(sessionDraftKey(descriptor))
										)
											setClosing(descriptor);
										else onCloseSession(descriptor.id);
									}}
								/>
							);
						})}
						{(recent.length > 0 || (archivedCount > 0 && search === undefined)) && (
							<div className="desk-list-head">
								<span>最近会话</span>
								{archivedCount > 0 && search === undefined && (
									<button
										className="desk-history-toggle"
										type="button"
										aria-expanded={showArchived}
										onClick={() => setArchivedVisible(value => !value)}
									>
										<Icon name="history" size={13} />
										已归档 {archivedCount}
									</button>
								)}
							</div>
						)}
						{recent.map(descriptor => (
							<SessionRow
								key={descriptor.id}
								descriptor={descriptor}
								currentProjectId={currentProjectId}
								active={false}
								showSessionId={showSessionId(descriptor)}
								select={() => onOpenSession(descriptor)}
								archive={() => {
									if (!api.sessions.archive(descriptor))
										report("归档未成功：会话已打开或记录状态已变化。活动会话不会被归档或关闭。");
								}}
							/>
						))}
						{showArchived && (
							<>
								<div className="desk-list-head desk-archived-head">已归档</div>
								{archived.map(descriptor => (
									<SessionRow
										key={descriptor.id}
										descriptor={descriptor}
										currentProjectId={currentProjectId}
										active={false}
										showSessionId={showSessionId(descriptor)}
										restore={() => {
											if (!api.sessions.restore(descriptor))
												report("恢复未保存；归档记录仍保留，请检查存储空间后重试。");
										}}
									/>
								))}
								{archived.length === 0 && <div className="desk-none">没有已归档会话</div>}
							</>
						)}
						{!live.length && !recent.length && (!showArchived || !archived.length) && (
							<div className="desk-none">{query ? "没有匹配的会话" : "还没有打开的会话"}</div>
						)}
					</div>
					{snapshot?.kind === "local" &&
						snapshot.desktopStatus.available &&
						snapshot.desktopStatus.facts.quota && (
							<QuotaControl key={activeSessionId} quota={snapshot.desktopStatus.facts.quota} />
						)}
				</div>
				<div className="desk-sidebar-pane desk-project-pane" hidden={mode !== "project"}>
					{project ? (
						<ProjectFiles
							key={project.id}
							api={api}
							project={project}
							activePath={activePath}
							onOpenFile={openProjectFile}
						/>
					) : (
						<div className="desk-project-empty">
							<Icon name="folder" size={24} />
							<strong>没有可浏览的项目</strong>
							<span>打开本地项目后，文件树会保留在侧栏中。</span>
							<button type="button" className="ui-btn primary" onClick={onOpenDirectory}>
								<Icon name="folder-open" size={15} />
								打开项目目录
							</button>
						</div>
					)}
				</div>
			</div>
			<nav>
				{routes.map(({ kind, title, icon }) => (
					<button
						type="button"
						key={kind}
						aria-current={route.kind === kind ? "page" : undefined}
						title={title}
						onClick={() => onRouteChange({ kind })}
					>
						<Icon name={icon} />
						{title}
					</button>
				))}
			</nav>
			{closing && (
				<Dialog title="关闭会话？" onClose={() => setClosing(undefined)}>
					<p>
						「{closing.title || "新会话"}」还有进行中的操作或未发送的草稿。
						{closing.kind === "local" ? "关闭将停止当前任务。" : "关闭仅断开当前查看。"}草稿不会保留。
					</p>
					<footer>
						<button className="ui-btn" onClick={() => setClosing(undefined)}>
							取消
						</button>
						<button
							className="ui-btn primary"
							onClick={() => {
								onCloseSession(closing.id);
								setClosing(undefined);
							}}
						>
							确认关闭
						</button>
					</footer>
				</Dialog>
			)}
		</aside>
	);
}

export function Shell(props: ShellProps) {
	const { api, route, activeSessionId, onRouteChange } = props;
	const editor = useRef<HTMLTextAreaElement>(null);
	const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
		readPreference("sidebar-collapsed", false, value => value === "true"),
	);
	const [sidebarWidth, setSidebarWidth] = useState(() =>
		boundedWidth(readPreference("sidebar-width", 288, value => Number(value) || 288)),
	);
	const [draggingReferenceOverTab, setDraggingReferenceOverTab] = useState(false);
	const [sidebarMode, setSidebarMode] = useState<"sessions" | "project">(() =>
		readPreference("sidebar-mode", "sessions", value => (value === "project" ? "project" : "sessions")),
	);
	const [sourceTabs, setSourceTabs] = useState<Record<string, SessionSourceTabs>>({});
	const sourceTabsRef = useRef(sourceTabs);
	const activeSourceTabRef = useRef<HTMLDivElement>(null);
	const viewStates = useRef(new Map<string, PreviewViewState>());
	const previousSessionId = useRef(activeSessionId);
	const resizing = useRef(false);
	const resizingWidth = useRef(sidebarWidth);
	const [activityOpen, setActivityOpen] = useState(false);
	const dismissActivityOnEscape = useCallback(() => {
		setActivityOpen(false);
		return true;
	}, []);
	const [notice, setNotice] = useState("");
	const [commandOutput, setCommandOutput] = useState("");
	const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
	const [pickerRequest, setPickerRequest] = useState<{ composerKey: string; picker: "model" | "effort" }>();
	const [, refresh] = useState(0);
	const chat = route.kind === "chat" || route.kind === "files";
	const connection = activeSessionId ? api.sessions.get(activeSessionId) : undefined;
	const descriptor = connection?.descriptor;
	const composerKey = descriptor ? sessionComposerKey(descriptor) : undefined;
	const projectId = descriptor?.kind === "local" ? descriptor.projectId : undefined;
	const browseProject = descriptor?.kind === "local" ? descriptor.project : undefined;
	const snapshot = useSession(connection, value => value);
	const sessionSwitching = snapshot?.kind === "local" && snapshot.sessionSwitching === true;
	const connected = !!descriptor?.connected && !sessionSwitching;
	const phase = workPhase(snapshot, connected);
	const noMessages = useSyncExternalStore(
		useCallback(
			(notify: () => void) =>
				activeSessionId ? api.transcript.subscribeMessageIds(activeSessionId, notify) : () => {},
			[api, activeSessionId],
		),
		() =>
			!!activeSessionId &&
			!api.transcript.getMessageIds(activeSessionId).length &&
			!api.transcript.hasOlder(activeSessionId),
	);
	const pendingAskCount = snapshot?.asks.length ?? connection?.getPendingAsks?.().length ?? 0;
	// A control request is a separate, non-blocking banner. Only a real question replaces the editor.
	const hasPendingDecision = pendingAskCount > 0 && phase !== "offline";
	const view = useMemo(() => (snapshot ? activityFor(snapshot, connected) : null), [snapshot, connected]);
	const hasActivity = chat && !!view && !!(view.total || view.agents.length || view.goal);
	const sourceKey = activeSessionId ?? "workspace";
	const currentTabs = sourceTabs[sourceKey] ?? EMPTY_SOURCE_TABS;
	const effectiveTabId = previousSessionId.current === activeSessionId ? currentTabs.activeId : null;
	const activeFile = chat ? currentTabs.items.find(item => item.target.openId === effectiveTabId) : undefined;
	useMotionEnvironment();
	const workbench = useSidebarMotion(sidebarCollapsed);
	const page = useReveal<HTMLDivElement>(
		chat ? `${sourceKey}:${effectiveTabId ?? "chat"}` : route.kind,
		activeFile ? "7px 0" : "-5px 0",
	);
	const dropHint = useReveal<HTMLElement>(draggingReferenceOverTab || null, "-5px 0");
	useLayoutEffect(() => {
		if (effectiveTabId) activeSourceTabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [effectiveTabId, sourceKey]);
	const tabInk = useIndicator<HTMLElement>(effectiveTabId, ".desk-tab-ink");
	const fresh =
		chat &&
		snapshot?.kind === "local" &&
		connected &&
		noMessages &&
		!snapshot.state.messageCount &&
		!pendingAskCount &&
		!running(snapshot) &&
		!hasActivity &&
		!activeFile;
	const facts =
		snapshot?.kind === "local" && snapshot.desktopStatus.available ? snapshot.desktopStatus.facts : undefined;
	const title = chat
		? descriptor
			? descriptor.title || "新会话"
			: "工作区"
		: routes.find(item => item.kind === route.kind)?.title;
	const openCommands = () => {
		if (hasPendingDecision) {
			setNotice("请先完成当前审批或问题，再运行命令。");
			return;
		}
		setCommandPaletteOpen(true);
	};
	const recentSessions = api.sessions.recent().filter(item => item.kind === "local");
	const previous = fresh && projectId ? recentSessions.find(item => item.projectId === projectId) : undefined;
	const commandAvailability: DesktopCommandAvailability = {
		...(snapshot ? { sessionKind: snapshot.kind } : {}),
		connected,
		readOnly: snapshot?.kind === "remote" && snapshot.rights.mode === "read",
		running: running(snapshot),
		fastModeEnabled: snapshot?.kind === "local" ? snapshot.state.fastModeEnabled : undefined,
		fastModeSupported: snapshot?.kind === "local" ? snapshot.state.fastModeSupported : undefined,
		slowModeSupported: snapshot?.kind === "local" ? snapshot.state.slowModeSupported : undefined,
		modelsAvailable:
			snapshot?.kind === "local"
				? snapshot.models.length > 0
				: snapshot?.kind === "remote"
					? (snapshot.models?.length ?? 0) > 0
					: false,
		effortsAvailable:
			snapshot?.kind === "local"
				? (snapshot.state.thinkingLevels ?? snapshot.thinkingLevels).length > 0
				: snapshot?.kind === "remote"
					? (snapshot.efforts?.length ?? 0) > 0
					: false,
		hasProject: !!projectId,
		hasAssistantMessage:
			!!activeSessionId &&
			api.transcript.getMessageIds(activeSessionId).some(messageId => {
				const message = api.transcript.getMessage(activeSessionId, messageId)?.message;
				return message !== undefined && "role" in message && message.role === "assistant";
			}),
		recentSessions: recentSessions.map(item => ({
			id: item.id,
			title: item.title,
			project: item.project?.label,
		})),
	};
	const commandCatalog = buildCommandCatalog(snapshot?.kind === "local" ? snapshot.commands : [], commandAvailability);
	const commandDeck: CommandDeckProps = {
		commands: commandCatalog,
		running: running(snapshot),
		onRun: async (name, args, confirmed) => {
			if (composerKey && !isCurrentComposerScope(connection, composerKey)) return;
			setCommandOutput("");
			await runDesktopCommand(name, args, {
				catalog: commandCatalog,
				commands: connection?.commands,
				snapshot,
				recentSessions,
				onRouteChange: routeChange => {
					if (routeChange.kind === "files") setSidebarMode("project");
					props.onRouteChange(routeChange);
				},
				confirmed,
				onNewSession: props.onNewSession,
				onOpenDirectory: props.onOpenDirectory,
				onOpenSession: props.onOpenSession,
				onOpenPicker: picker => {
					if (!activeSessionId || !connection || !composerKey || !isCurrentComposerScope(connection, composerKey))
						return;
					updateSourceTabs(activeSessionId, current => selectSourceTabState(current, null));
					setPickerRequest({ composerKey, picker });
					props.onRouteChange({ kind: "chat" });
				},
				report: message => {
					if (!composerKey || isCurrentComposerScope(connection, composerKey)) setCommandOutput(message);
				},
				writeClipboard: async text => {
					try {
						await navigator.clipboard.writeText(text);
					} catch {
						throw new Error("无法访问系统剪贴板。");
					}
				},
			});
		},
		onClose: () => setCommandPaletteOpen(false),
	};

	const focusDraft = useCallback(
		(append: boolean) => {
			requestAnimationFrame(() => {
				if (
					api.sessions.activeId() !== activeSessionId ||
					!editor.current ||
					!isCurrentComposerScope(connection, composerKey)
				)
					return;
				const input = editor.current;
				input.focus();
				if (append) input.setSelectionRange(input.value.length, input.value.length);
			});
		},
		[api, activeSessionId, composerKey, connection],
	);
	const updateSourceTabs = useCallback((key: string, update: (current: SessionSourceTabs) => SessionSourceTabs) => {
		const previous = sourceTabsRef.current[key] ?? EMPTY_SOURCE_TABS;
		const next = update(previous);
		const all = { ...sourceTabsRef.current, [key]: next };
		sourceTabsRef.current = all;
		setSourceTabs(all);
	}, []);
	const openSourceFile = useCallback(
		(target: ThreadFileTarget, ownerProjectId = projectId) => {
			if (!ownerProjectId) {
				setNotice("当前文件不属于可浏览的本机项目。");
				return;
			}
			const nextTarget = previewTarget(target);
			updateSourceTabs(sourceKey, current => {
				const result = openSourceTab(current, nextTarget, ownerProjectId);
				if (result.replacedId)
					viewStates.current.delete(sourceTabViewKey(sourceKey, ownerProjectId, result.replacedId));
				return hasPendingDecision ? { ...result.tabs, activeId: null } : result.tabs;
			});
			if (hasPendingDecision) setNotice("请先完成当前审批或问题，再打开文件标签。");
			else if (route.kind !== "chat") onRouteChange({ kind: "chat" });
		},
		[hasPendingDecision, onRouteChange, projectId, route.kind, sourceKey, updateSourceTabs],
	);
	const selectSourceTab = useCallback(
		(openId: string | null) => {
			if (openId && hasPendingDecision) {
				setNotice("请先完成当前审批或问题，再切换到文件标签。");
				return;
			}
			updateSourceTabs(sourceKey, current => selectSourceTabState(current, openId));
			if (route.kind !== "chat") onRouteChange({ kind: "chat" });
		},
		[hasPendingDecision, onRouteChange, route.kind, sourceKey, updateSourceTabs],
	);
	const closeSourceTab = useCallback(
		(openId: string) => {
			let returnsToChat = false;
			const closingProjectId = (sourceTabsRef.current[sourceKey] ?? EMPTY_SOURCE_TABS).items.find(
				item => item.target.openId === openId,
			)?.projectId;
			updateSourceTabs(sourceKey, current => {
				const result = closeSourceTabState(current, openId);
				returnsToChat = result.returnsToChat;
				return result.tabs;
			});
			if (closingProjectId) viewStates.current.delete(sourceTabViewKey(sourceKey, closingProjectId, openId));
			if (returnsToChat) focusDraft(false);
		},
		[focusDraft, sourceKey, updateSourceTabs],
	);
	const resolvedFile = useCallback(
		(openId: string, relativePath: string) => {
			updateSourceTabs(sourceKey, current => resolveSourceTab(current, openId, relativePath));
		},
		[sourceKey, updateSourceTabs],
	);
	const onThreadOpenFile = useCallback(
		(target: ThreadFileTarget) => openSourceFile(target, projectId),
		[openSourceFile, projectId],
	);
	const onTreeOpenFile = useCallback(
		(target: ThreadFileTarget, ownerProjectId: string) => openSourceFile(target, ownerProjectId),
		[openSourceFile],
	);
	const openNestedFile = useCallback(
		(target: ThreadFileTarget) => activeFile && openSourceFile(target, activeFile.projectId),
		[activeFile, openSourceFile],
	);
	const previewStateKey = activeFile
		? sourceTabViewKey(sourceKey, activeFile.projectId, activeFile.target.openId)
		: "";
	const previewViewState = activeFile ? viewStates.current.get(previewStateKey) : undefined;
	const updatePreviewViewState = useCallback(
		(next: PreviewViewState) => {
			if (activeFile) viewStates.current.set(previewStateKey, next);
		},
		[activeFile, previewStateKey],
	);
	const openLink = useCallback(
		(href: string) => {
			void api.app.openExternal(href).catch(() => setNotice("无法打开此链接。"));
		},
		[api],
	);
	const quoteMessage = useCallback(
		(text: string) => {
			if (
				!isCurrentComposerScope(connection, composerKey) ||
				!connection ||
				api.sessions.activeId() !== connection.descriptor.id
			)
				return;
			const current = connection.getSnapshot();
			if (
				!current ||
				!connection.descriptor.connected ||
				(current.kind === "remote" && current.rights.mode === "read")
			) {
				setNotice("此会话当前只读，无法引用消息。");
				return;
			}
			const id = sessionDraftKey(connection.descriptor);
			const draft = api.drafts.get(id);
			const gap = !draft || draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
			api.drafts.setText(id, `${draft}${gap}${text.replace(/^/gm, "> ")}\n\n`);
			focusDraft(true);
		},
		[api, composerKey, connection, focusDraft],
	);

	const referenceFile = useCallback<ReferenceFile>(
		({ selectedText, ...target }) => {
			if (
				!connection ||
				!activeSessionId ||
				!isCurrentComposerScope(connection, composerKey) ||
				api.sessions.activeId() !== activeSessionId ||
				api.sessions.get(activeSessionId) !== connection ||
				target.projectId !== projectId
			)
				throw new Error("会话或项目已切换，请回到原会话引用。");
			if (hasPendingDecision) throw new Error("请先完成当前审批或问题，再引用文件。");
			api.drafts.addReference(sessionDraftKey(connection.descriptor), target, { selectedText });
			updateSourceTabs(sourceKey, current => ({ ...current, activeId: null }));
			setActivityOpen(false);
			if (!chat) onRouteChange({ kind: "chat" });
			focusDraft(false);
		},
		[
			activeSessionId,
			api.drafts,
			api.sessions,
			chat,
			composerKey,
			connection,
			focusDraft,
			hasPendingDecision,
			onRouteChange,
			projectId,
			sourceKey,
			updateSourceTabs,
		],
	);

	useEffect(() => api.sessions.subscribe(() => refresh(value => value + 1)), [api]);
	useEffect(() => {
		if (route.kind === "files") {
			setSidebarMode("project");
			setSidebarCollapsed(false);
			if (activeSessionId) updateSourceTabs(activeSessionId, current => selectSourceTabState(current, null));
			onRouteChange({ kind: "chat" });
		}
	}, [activeSessionId, onRouteChange, route.kind, updateSourceTabs]);
	useEffect(() => {
		storePreference("sidebar-collapsed", String(sidebarCollapsed));
		storePreference("sidebar-width", String(sidebarWidth));
		storePreference("sidebar-mode", sidebarMode);
	}, [sidebarCollapsed, sidebarMode, sidebarWidth]);
	useEffect(() => {
		if (previousSessionId.current === activeSessionId) return;
		previousSessionId.current = activeSessionId;
		if (activeSessionId)
			updateSourceTabs(activeSessionId, current => (current.activeId ? { ...current, activeId: null } : current));
		setActivityOpen(false);
	}, [activeSessionId, updateSourceTabs]);
	useEffect(() => {
		if (hasPendingDecision) {
			setCommandPaletteOpen(false);
			setActivityOpen(false);
			if (activeSessionId)
				updateSourceTabs(activeSessionId, current => (current.activeId ? { ...current, activeId: null } : current));
		}
	}, [activeSessionId, hasPendingDecision, updateSourceTabs]);
	useEffect(() => {
		setCommandPaletteOpen(false);
		setPickerRequest(undefined);
		setCommandOutput("");
	}, [activeSessionId, composerKey]);
	useEffect(() => {
		if (!hasActivity) setActivityOpen(false);
	}, [hasActivity]);
	useEffect(() => {
		const activeTitle = activeFile
			? `${activeFile.relativePath ?? activeFile.target.path} — ${title}`
			: `${title} — OMP Desktop`;
		document.title = activeTitle;
	}, [activeFile, title]);
	useEffect(() => {
		setNotice("");
		return connection?.subscribe(event => {
			if (event.type === "connection" && event.error) setNotice(event.error);
			if (event.type === "command.output") {
				setCommandOutput(current => (current ? `${current}\n${event.text}` : event.text));
			}
			if (event.type === "prompt.result" && event.result.error && !commandPaletteOpen) {
				const { httpStatus, message } = event.result.error;
				setNotice(
					httpStatus === 401 && connection.descriptor.kind === "local"
						? `模型登录已失效，请在终端运行 omp login 重新登录。${message}`
						: message,
				);
			}
			if (event.type === "extension.request" && event.request.method === "notify") setNotice(event.request.message);
		});
	}, [connection, commandPaletteOpen]);
	useEffect(() => {
		function shortcut(event: globalThis.KeyboardEvent) {
			if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
			const key = event.key.toLowerCase();
			if ((event.ctrlKey || event.metaKey) && key === "w" && !event.altKey && !event.shiftKey) {
				event.preventDefault();
				if (!document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]') && activeFile)
					closeSourceTab(activeFile.target.openId);
				return;
			}
			if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
			if ((event.ctrlKey || event.metaKey) && key === "tab" && !event.altKey) {
				event.preventDefault();
				const ids = [null, ...currentTabs.items.map(item => item.target.openId)];
				if (ids.length < 2) return;
				const index = ids.indexOf(effectiveTabId);
				const offset = event.shiftKey ? -1 : 1;
				selectSourceTab(ids[(index + offset + ids.length) % ids.length] ?? null);
				return;
			}
			if (event.key === "Escape") {
				if (activityOpen) setActivityOpen(false);
				else if (activeFile) selectSourceTab(null);
				return;
			}
			if (key === "k" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
				event.preventDefault();
				openCommands();
				return;
			}
			if (!event.ctrlKey || event.altKey || event.shiftKey) return;
			switch (key) {
				case "b":
					setSidebarCollapsed(value => !value);
					break;
				case "o":
					props.onOpenDirectory();
					break;
				case "n":
					props.onNewSession();
					break;
				default:
					return;
			}
			event.preventDefault();
		}
		window.addEventListener("keydown", shortcut);
		return () => window.removeEventListener("keydown", shortcut);
	}, [
		activeFile,
		activityOpen,
		closeSourceTab,
		currentTabs.items,
		effectiveTabId,
		openCommands,
		props.onNewSession,
		props.onOpenDirectory,
		selectSourceTab,
	]);

	const closeSession = useCallback(
		(id: SessionId) => {
			const connection = api.sessions.get(id);
			if (connection) api.drafts.clear(sessionDraftKey(connection.descriptor));
			updateSourceTabs(id, () => EMPTY_SOURCE_TABS);
			const prefix = `${id}\0`;
			for (const key of viewStates.current.keys()) if (key.startsWith(prefix)) viewStates.current.delete(key);
			props.onCloseSession(id);
		},
		[api.drafts, api.sessions, props.onCloseSession, updateSourceTabs],
	);

	const resizeSidebar = (event: PointerEvent<HTMLDivElement>) => {
		if (!resizing.current) return;
		resizingWidth.current = boundedWidth(event.clientX);
		event.currentTarget.parentElement?.style.setProperty("--sidebar-width", `${resizingWidth.current}px`);
	};

	const finishSidebarResize = (event: PointerEvent<HTMLDivElement>) => {
		if (resizing.current) setSidebarWidth(resizingWidth.current);
		resizing.current = false;
		if (event.currentTarget.hasPointerCapture(event.pointerId))
			event.currentTarget.releasePointerCapture(event.pointerId);
	};

	const activeSourcePath =
		activeFile && activeFile.projectId === browseProject?.id ? activeFile.relativePath : undefined;
	const dropFileReference = useCallback(
		(event: DragEvent<HTMLButtonElement>) => {
			if (!Array.from(event.dataTransfer.types).includes(PROJECT_FILE_REFERENCE_MIME)) return;
			event.preventDefault();
			event.stopPropagation();
			setDraggingReferenceOverTab(false);
			const location = readDraggedFileReference(event.dataTransfer, projectId);
			if (!location) {
				setNotice("文件位置只能拖入同一项目的本机会话。");
				return;
			}
			if (
				!activeSessionId ||
				!isCurrentComposerScope(connection, composerKey) ||
				api.sessions.activeId() !== activeSessionId ||
				descriptor?.kind !== "local" ||
				!connected ||
				snapshot?.kind !== "local"
			) {
				setNotice("文件位置只能拖入已连接的本机会话。");
				return;
			}
			if (hasPendingDecision) {
				setNotice("请先完成当前审批或问题，再插入文件位置。");
				return;
			}
			const input = editor.current;
			const draftId = sessionDraftKey(descriptor);
			const draft = api.drafts.get(draftId);
			const start = input?.selectionStart ?? draft.length;
			const end = input?.selectionEnd ?? start;
			const inserted = insertFileReferenceAt(draft, start, end, location);
			api.drafts.setText(draftId, inserted.text);
			setActivityOpen(false);
			selectSourceTab(null);
			revealInsertion(input, inserted.text, inserted.caret, location);
		},
		[
			activeSessionId,
			api.drafts,
			api.sessions,
			composerKey,
			connected,
			connection,
			descriptor,
			hasPendingDecision,
			projectId,
			selectSourceTab,
			snapshot,
		],
	);

	function panel() {
		switch (route.kind) {
			case "instances":
				return <InstancesPanel api={api} />;
			case "settings":
				return <SettingsPanel api={api} />;
			case "statistics":
				return <StatisticsPanel api={api} />;
			case "usage":
				return <UsagePanel api={api} />;
		}
	}

	return (
		<div
			ref={workbench}
			className="desk"
			data-sidebar-collapsed={sidebarCollapsed}
			style={{ "--sidebar-width": sidebarCollapsed ? "58px" : `${sidebarWidth}px` } as CSSProperties}
		>
			<Sidebar
				{...props}
				snapshot={snapshot}
				mode={sidebarMode}
				onModeChange={setSidebarMode}
				project={browseProject}
				activePath={activeSourcePath}
				onOpenFile={onTreeOpenFile}
				report={setNotice}
				onRouteChange={target => {
					if (target.kind === "files") setSidebarMode("project");
					props.onRouteChange(target);
				}}
				onNewSession={props.onNewSession}
				onOpenDirectory={props.onOpenDirectory}
				onSelectSession={props.onSelectSession}
				onOpenSession={props.onOpenSession}
				onCloseSession={closeSession}
			/>
			<div
				className="desk-splitter"
				role="separator"
				aria-label="调整侧栏宽度"
				aria-orientation="vertical"
				aria-valuemin={224}
				aria-valuemax={460}
				aria-valuenow={sidebarWidth}
				tabIndex={sidebarCollapsed ? -1 : 0}
				onPointerDown={event => {
					if (sidebarCollapsed || event.button !== 0) return;
					resizing.current = true;
					resizingWidth.current = sidebarWidth;
					event.currentTarget.setPointerCapture(event.pointerId);
					event.preventDefault();
				}}
				onPointerMove={resizeSidebar}
				onPointerUp={finishSidebarResize}
				onPointerCancel={finishSidebarResize}
				onDoubleClick={() => setSidebarCollapsed(value => !value)}
				onKeyDown={event => {
					if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
						event.preventDefault();
						setSidebarWidth(value => boundedWidth(value + (event.key === "ArrowRight" ? 16 : -16)));
					} else if (event.key === "Home") {
						event.preventDefault();
						setSidebarWidth(224);
					} else if (event.key === "End") {
						event.preventDefault();
						setSidebarWidth(460);
					}
				}}
			/>
			<main className="desk-main" data-start={!!fresh}>
				<header className="desk-bar">
					<button
						type="button"
						className="ui-icon-btn desk-sidebar-toggle"
						onClick={() => setSidebarCollapsed(value => !value)}
						title={`${sidebarCollapsed ? "展开" : "收起"}侧栏 · Ctrl+B`}
						aria-label={`${sidebarCollapsed ? "展开" : "收起"}侧栏`}
					>
						<Icon name="sidebar" size={16} />
					</button>
					{!chat && (
						<button
							type="button"
							className="ui-icon-btn"
							onClick={() => props.onRouteChange({ kind: "chat" })}
							title="返回会话"
							aria-label="返回会话"
						>
							<Icon name="chevron-left" />
						</button>
					)}
					{chat && descriptor && sidebarMode !== "project" && (
						<span className="desk-origin" title={descriptor.project?.label}>
							<Icon name={descriptor.kind === "remote" ? "remote" : "folder"} size={15} />
							{descriptor.project?.label !== title && (
								<>
									<span>{descriptor.project?.label || (descriptor.kind === "remote" ? "远程" : "本机")}</span>
									<Icon name="chevron-right" size={12} />
								</>
							)}
						</span>
					)}
					<strong title={title}>{title}</strong>
					{chat && snapshot && <GitControl key={`git:${activeSessionId}`} snapshot={snapshot} />}
					<div className="desk-spacer" />
					{facts?.quota && (sidebarCollapsed || sidebarMode === "project") && (
						<QuotaControl key={`quota:${activeSessionId}`} quota={facts.quota} compact />
					)}
					{activeFile && hasActivity && (
						<button
							type="button"
							className="ui-icon-btn"
							title={activityOpen ? "收起会话活动" : "展开会话活动"}
							aria-label={activityOpen ? "收起会话活动" : "展开会话活动"}
							aria-expanded={activityOpen}
							onClick={() => setActivityOpen(value => !value)}
						>
							<Icon name="activity" size={16} />
						</button>
					)}
					<button
						type="button"
						className="desk-commands"
						title="命令面板 · Ctrl/Cmd+K"
						aria-label="打开命令面板"
						aria-expanded={commandPaletteOpen}
						onClick={openCommands}
					>
						<Icon name="search" size={15} />
						命令<kbd>Ctrl K</kbd>
					</button>
					{chat && snapshot && connection && (
						<Access
							key={composerKey}
							snapshot={snapshot}
							commands={connection.commands}
							disabled={!connected}
							report={setNotice}
						/>
					)}
					<WindowControls />
				</header>
				{activeSessionId && props.startupError && (
					<div className="desk-notice" role="status">
						<Icon name="alert" />
						<span>{props.startupError}</span>
						{props.onRetryStartup && (
							<button className="ui-btn" onClick={props.onRetryStartup}>
								重试
							</button>
						)}
					</div>
				)}
				{notice && (
					<div className="desk-notice" role="status">
						<Icon name="alert" />
						<span>{notice}</span>
						<button className="ui-icon-btn" onClick={() => setNotice("")} aria-label="关闭通知">
							<Icon name="x" />
						</button>
					</div>
				)}
				<CommandResult text={commandOutput} onClose={() => setCommandOutput("")} />
				{chat && snapshot && connection && (
					<Requests
						key={composerKey}
						snapshot={snapshot}
						commands={connection.commands}
						disabled={!connected}
						report={setNotice}
					/>
				)}
				{chat ? (
					<>
						<nav ref={tabInk} className="desk-tabs" role="tablist" aria-label="会话与文件">
							<button
								type="button"
								role="tab"
								className={`desk-tab desk-conversation-tab${draggingReferenceOverTab ? " is-drop-target" : ""}`}
								data-phase={phase}
								aria-selected={!effectiveTabId}
								onClick={() => selectSourceTab(null)}
								title={descriptor?.title ? `对话 · ${descriptor.title}` : "对话"}
								onDragEnter={event => {
									if (!Array.from(event.dataTransfer.types).includes(PROJECT_FILE_REFERENCE_MIME)) return;
									event.preventDefault();
									setDraggingReferenceOverTab(true);
								}}
								onDragOver={event => {
									if (!Array.from(event.dataTransfer.types).includes(PROJECT_FILE_REFERENCE_MIME)) return;
									event.preventDefault();
									event.dataTransfer.dropEffect =
										projectId && descriptor?.kind === "local" && descriptor.connected && !hasPendingDecision
											? "copy"
											: "none";
									setDraggingReferenceOverTab(true);
								}}
								onDragLeave={event => {
									if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
										return;
									setDraggingReferenceOverTab(false);
								}}
								onDrop={dropFileReference}
							>
								{!effectiveTabId && <i className="desk-tab-ink" aria-hidden="true" />}
								{isLive(phase) ? (
									<i className="work-beacon" data-live="true" title={workLabels[phase]} />
								) : (
									<Icon
										name={
											phase === "waiting" ? "question" : descriptor?.kind === "remote" ? "remote" : "chat"
										}
										size={15}
									/>
								)}
								<span>对话</span>
								{activeFile && !!view?.running.length && !draggingReferenceOverTab && (
									<span className="desk-tab-workers" title={`${view.running.length} 个子 Agent 运行中`}>
										<Icon name="agents" size={14} />
										{view.running.length}
									</span>
								)}
								{draggingReferenceOverTab && <small ref={dropHint}>插入文件位置</small>}
							</button>
							{currentTabs.items.map(item => {
								const path = item.relativePath ?? item.target.path;
								const name = path.split("/").at(-1) || path;
								const selected = effectiveTabId === item.target.openId;
								return (
									<div
										className={`desk-tab-wrap${selected ? " is-active" : ""}`}
										key={item.target.openId}
										ref={selected ? activeSourceTabRef : undefined}
									>
										<button
											type="button"
											role="tab"
											className="desk-tab"
											aria-selected={selected}
											title={path}
											onClick={() => selectSourceTab(item.target.openId)}
										>
											{selected && <i className="desk-tab-ink" aria-hidden="true" />}
											<FileGlyph path={path} />
											<span>{name}</span>
										</button>
										<button
											type="button"
											className="ui-icon-btn desk-tab-close"
											aria-label={`关闭 ${name}`}
											title={`关闭 ${name} · Ctrl+W`}
											onClick={event => {
												event.stopPropagation();
												closeSourceTab(item.target.openId);
											}}
										>
											<Icon name="x" size={13} />
										</button>
									</div>
								);
							})}
						</nav>
						<div className="desk-page" ref={page}>
							<div className="desk-chat-view" hidden={!!activeFile}>
								{connection && connection.descriptor.kind === "local" && !snapshot ? (
									<StartingSession key={activeSessionId} connection={connection} />
								) : fresh ? null : activeSessionId ? (
									<Thread
										sessionId={activeSessionId}
										transcript={api.transcript}
										getAttachment={connection?.getAttachment}
										onOpenLink={openLink}
										onOpenFile={onThreadOpenFile}
										onQuote={quoteMessage}
									/>
								) : (
									<section className="desk-welcome">
										<Brand size={54} animate={!props.startupError} />
										<h1>{props.startupError ? "未能打开会话" : "从哪里开始？"}</h1>
										{props.startupError ? (
											<p role="status" className="desk-startup-error">
												{props.startupError}
											</p>
										) : (
											<p>打开本地项目，或继续远程电脑上的会话。</p>
										)}
										<div>
											{props.startupError && props.onRetryStartup && (
												<button type="button" className="ui-btn" onClick={props.onRetryStartup}>
													<Icon name="refresh" />
													重试
												</button>
											)}
											<button type="button" className="ui-btn primary" onClick={props.onOpenDirectory}>
												<Icon name="folder-open" />
												打开项目目录
											</button>
											<button
												type="button"
												className="ui-btn"
												onClick={() => props.onRouteChange({ kind: "instances" })}
											>
												<Icon name="devices" />
												查看远程实例
											</button>
										</div>
									</section>
								)}
							</div>
							{activeFile && (
								<div className="desk-source-view">
									<FilePreview
										key={activeFile.target.openId}
										api={api}
										projectId={activeFile.projectId}
										target={activeFile.target}
										onResolved={resolvedFile}
										onOpenFile={openNestedFile}
										onReference={activeFile.projectId === projectId ? referenceFile : undefined}
										viewState={previewViewState}
										onViewState={updatePreviewViewState}
									/>
								</div>
							)}
							{activeFile && activityOpen && view && (
								<div className="desk-source-activity">
									<Activity
										key={activeSessionId}
										phase={phase}
										view={view}
										onToggle={() => setActivityOpen(false)}
									/>
								</div>
							)}
						</div>
					</>
				) : (
					<div className="desk-page" ref={page}>
						{panel()}
					</div>
				)}
				{chat && connection && snapshot && (
					<div className="desk-composer-slot" hidden={!!activeFile}>
						<Composer
							key={composerKey}
							connection={connection}
							snapshot={snapshot}
							start={!!fresh}
							phase={phase}
							hasMessages={!noMessages}
							resume={
								previous ? { title: previous.title, open: () => props.onOpenSession(previous) } : undefined
							}
							running={connected && running(snapshot)}
							drafts={api.drafts}
							projects={api.projects}
							editorRef={editor}
							isInspecting={!!activeFile}
							onOpenFile={onThreadOpenFile}
							report={setNotice}
							commandDeck={commandDeck}
							onOpenCommands={openCommands}
							onEscape={activityOpen ? dismissActivityOnEscape : undefined}
							openPicker={pickerRequest?.composerKey === composerKey ? pickerRequest?.picker : undefined}
							onPickerOpened={() =>
								setPickerRequest(current => (current?.composerKey === composerKey ? undefined : current))
							}
							activity={
								hasActivity && view
									? { view, open: activityOpen, onToggle: () => setActivityOpen(value => !value) }
									: undefined
							}
						/>
					</div>
				)}
			</main>
			{commandPaletteOpen && !hasPendingDecision && (
				<CommandPalette key={composerKey ?? activeSessionId ?? "none"} {...commandDeck} />
			)}
		</div>
	);
}
