import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import "./base.css";
import { Access, Dialog, Requests } from "./Access";
import { Activity, ActivitySummary, activityFor } from "./Activity";
import { Brand } from "./Brand";
import { Composer } from "./Composer";
import { Icon, type IconName } from "./Icon";
import { GitControl, QuotaControl } from "./Metrics";
import { FilesPanel, InstancesPanel, SettingsPanel, StatisticsPanel, UsagePanel } from "./panels";
import { FilePreview, type PreviewTarget, previewTarget, type ReferenceFile } from "./panels/FilePreview";
import { ProjectFiles } from "./panels/FilesPanel";
import { Questions } from "./Questions";
import { CommandPalette } from "./commands/CommandPalette";
import { CommandResult } from "./commands/CommandResult";
import { buildCommandCatalog, type CommandDeckProps, type DesktopCommandAvailability } from "./commands/catalog";
import { runDesktopCommand } from "./commands/execute";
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
	{ kind: "chat", icon: "chat", title: "会话" },
	{ kind: "files", icon: "files", title: "文件" },
	{ kind: "instances", icon: "devices", title: "实例" },
	{ kind: "usage", icon: "quota", title: "用量" },
	{ kind: "statistics", icon: "chart", title: "统计" },
	{ kind: "settings", icon: "settings", title: "设置" },
];

function useWidth(query: string) {
	const [matches, setMatches] = useState(() => matchMedia(query).matches);
	useEffect(() => {
		const media = matchMedia(query);
		const update = () => setMatches(media.matches);
		media.addEventListener("change", update);
		return () => media.removeEventListener("change", update);
	}, [query]);
	return matches;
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
}: {
	descriptor: SessionDescriptor;
	currentProjectId?: string;
	connection?: SessionConnection;
	active: boolean;
	select: () => void;
	close?: () => void;
}) {
	const state = useSession(connection, snapshot =>
		(snapshot?.asks.length ?? connection?.getPendingAsks?.().length)
			? "等待回答"
			: snapshot?.controlRequests?.length
				? "待审批"
				: running(snapshot)
					? "工作中"
					: "",
	);
	const icon = !connection ? "history" : descriptor.kind === "remote" ? "remote" : "chat";
	const title = descriptor.title.trim() || "新会话";
	const caption = [
		descriptor.project?.label === title || (currentProjectId && descriptor.projectId === currentProjectId)
			? undefined
			: descriptor.project?.label,
		!descriptor.connected && connection && state !== "等待回答" ? "未连接" : state,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<div className={`desk-session${active ? " is-active" : ""}`}>
			<button
				className="desk-session-main"
				type="button"
				aria-current={active ? "page" : undefined}
				onClick={select}
				title={title}
			>
				<Icon
					name={state === "工作中" ? "loader" : state ? "question" : icon}
					className={state ? "is-live" : ""}
					size={15}
				/>
				<span>
					<span>{title}</span>
					{caption && <small>{caption}</small>}
				</span>
			</button>
			{close && (
				<button type="button" className="ui-icon-btn" aria-label={`关闭 ${title}`} title="关闭会话" onClick={close}>
					<Icon name="x" size={14} />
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
	hide,
	inert,
	snapshot,
}: ShellProps & { hide: () => void; inert: boolean; snapshot: SessionSnapshot | null }) {
	const [search, setSearch] = useState<string>();
	const [closing, setClosing] = useState<SessionDescriptor>();
	const query = search?.trim().toLowerCase();
	const filter = (descriptor: SessionDescriptor) =>
		!query || `${descriptor.title} ${descriptor.project?.label ?? ""}`.toLowerCase().includes(query);
	const live = api.sessions.list().filter(filter);
	const recent = api.sessions.recent().filter(filter);
	const currentProjectId = activeSessionId ? api.sessions.get(activeSessionId)?.descriptor.projectId : undefined;
	return (
		<aside className="desk-sidebar" aria-label="工作区" inert={inert}>
			<header>
				<Brand size={24} />
				<strong>OMP</strong>
				<button
					className="ui-icon-btn"
					type="button"
					onClick={hide}
					title="收起侧栏 · Ctrl+B"
					aria-label="收起侧栏"
				>
					<Icon name="sidebar" />
				</button>
			</header>
			<div className="desk-create">
				<button type="button" onClick={() => onNewSession()}>
					<Icon name="plus" />
					新建会话<kbd>Ctrl+N</kbd>
				</button>
				<button type="button" aria-label="打开项目目录" title="打开项目目录 · Ctrl+O" onClick={onOpenDirectory}>
					<Icon name="folder-open" size={17} />
				</button>
			</div>
			<div className="desk-sessions">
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
									api.drafts.hasContent(descriptor.id)
								)
									setClosing(descriptor);
								else onCloseSession(descriptor.id);
							}}
						/>
					);
				})}
				{recent.length > 0 && <div className="desk-list-head">最近会话</div>}
				{recent.map(descriptor => (
					<SessionRow
						key={descriptor.id}
						descriptor={descriptor}
						currentProjectId={currentProjectId}
						active={false}
						select={() => onOpenSession(descriptor)}
					/>
				))}
				{!live.length && !recent.length && (
					<div className="desk-none">{query ? "没有匹配的会话" : "还没有打开的会话"}</div>
				)}
			</div>
			{snapshot?.kind === "local" && snapshot.desktopStatus.available && snapshot.desktopStatus.facts.quota && (
				<QuotaControl key={activeSessionId} quota={snapshot.desktopStatus.facts.quota} />
			)}
			<nav>
				{routes.slice(1).map(({ kind, title, icon }) => (
					<button
						type="button"
						key={kind}
						aria-current={route.kind === kind ? "page" : undefined}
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
	const compact = useWidth("(max-width: 920px)");
	const fileOverlay = useWidth("(max-width: 999px)");
	const foldNavigation = useWidth("(max-width: 1360px)");
	const wide = useWidth("(min-width: 1440px)");
	const spacious = useWidth("(min-width: 2200px)");
	const editor = useRef<HTMLTextAreaElement>(null);
	const [inspection, setInspection] = useState<{
		owner: SessionConnection;
		target: PreviewTarget;
		relativePath?: string;
		keepActivity: boolean;
	}>();
	const [sidebar, setSidebar] = useState(true);
	const [openDrawer, setOpenDrawer] = useState(false);
	const [activity, setActivity] = useState<boolean>();
	const [notice, setNotice] = useState("");
	const [commandOutput, setCommandOutput] = useState("");
	const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
	const [pickerRequest, setPickerRequest] = useState<{ sessionId: SessionId; picker: "model" | "effort" }>();
	const [, refresh] = useState(0);
	const chat = route.kind === "chat";
	const connection = activeSessionId ? api.sessions.get(activeSessionId) : undefined;
	const descriptor = connection?.descriptor;
	const projectId = descriptor?.kind === "local" ? descriptor.projectId : undefined;
	const file = chat && inspection && inspection.owner === connection && projectId ? inspection.target : undefined;
	const narrow = compact || (!!file && foldNavigation);
	const snapshot = useSession(connection, value => value);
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
	const view = useMemo(() => (snapshot ? activityFor(snapshot) : null), [snapshot]);
	const hasActivity = chat && !!view && !!(view.total || view.agents.length);
	const showActivity = hasActivity && (activity ?? (wide && (!file || !!inspection?.keepActivity)));
	const showSidebar = !(file && fileOverlay) && (narrow ? openDrawer : sidebar);
	const fileContext = file && spacious && descriptor?.kind === "local" ? descriptor.project : undefined;
	const fresh =
		chat &&
		snapshot?.kind === "local" &&
		descriptor?.connected &&
		noMessages &&
		!snapshot.state.messageCount &&
		!pendingAskCount &&
		!snapshot.controlRequests?.length &&
		!running(snapshot) &&
		!hasActivity &&
		!file;
	const toggleSidebar = narrow ? setOpenDrawer : setSidebar;
	const drawer =
		showActivity && !wide
			? ".work-panel"
			: showSidebar && narrow
				? ".desk-sidebar"
				: file && fileOverlay
					? ".file-preview"
					: undefined;
	const facts =
		snapshot?.kind === "local" && snapshot.desktopStatus.available ? snapshot.desktopStatus.facts : undefined;
	const title = chat
		? descriptor
			? descriptor.title || "新会话"
			: "工作区"
		: routes.find(item => item.kind === route.kind)?.title;
	const nav = () => {
		if (narrow) setOpenDrawer(false);
	};
	const openCommands = () => {
		if (pendingAskCount) {
			setNotice("请先完成当前审批或问题，再运行命令。");
			return;
		}
		nav();
		setCommandPaletteOpen(true);
	};
	const recentSessions = api.sessions.recent().filter(item => item.kind === "local");
	const previous = fresh && projectId ? recentSessions.find(item => item.projectId === projectId) : undefined;
	const commandAvailability: DesktopCommandAvailability = {
		...(snapshot ? { sessionKind: snapshot.kind } : {}),
		connected: descriptor?.connected ?? false,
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
			setCommandOutput("");
			await runDesktopCommand(name, args, {
				catalog: commandCatalog,
				commands: connection?.commands,
				snapshot,
				recentSessions,
				onRouteChange: routeChange => {
					nav();
					props.onRouteChange(routeChange);
				},
				confirmed,
				onNewSession: props.onNewSession,
				onOpenDirectory: props.onOpenDirectory,
				onOpenSession: props.onOpenSession,
				onOpenPicker: picker => {
					if (!activeSessionId) throw new Error("当前没有可操作的活动会话。");
					setPickerRequest({ sessionId: activeSessionId, picker });
					props.onRouteChange({ kind: "chat" });
				},
				report: setCommandOutput,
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
				if (api.sessions.activeId() !== activeSessionId || !editor.current) return;
				const input = editor.current;
				input.focus();
				if (append) input.setSelectionRange(input.value.length, input.value.length);
			});
		},
		[api, activeSessionId],
	);
	const closeFile = useCallback(() => {
		setInspection(undefined);
		focusDraft(false);
	}, [focusDraft]);
	const openFile = useCallback(
		(target: ThreadFileTarget) => {
			if (!connection || !projectId) {
				setNotice("远程会话不能打开本机项目文件。");
				return;
			}
			setInspection({ owner: connection, target: previewTarget(target), keepActivity: !!showActivity });
		},
		[connection, projectId, showActivity],
	);
	const resolvedFile = useCallback((openId: string, relativePath: string) => {
		setInspection(current => (current?.target.openId === openId ? { ...current, relativePath } : current));
	}, []);
	const openLink = useCallback(
		(href: string) => {
			void api.app.openExternal(href).catch(() => setNotice("无法打开此链接。"));
		},
		[api],
	);
	const quoteMessage = useCallback(
		(text: string) => {
			if (!connection || api.sessions.activeId() !== connection.descriptor.id) return;
			const current = connection.getSnapshot();
			if (
				!current ||
				!connection.descriptor.connected ||
				(current.kind === "remote" && current.rights.mode === "read")
			) {
				setNotice("此会话当前只读，无法引用消息。");
				return;
			}
			const id = connection.descriptor.id;
			const draft = api.drafts.get(id);
			const gap = !draft || draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
			api.drafts.setText(id, `${draft}${gap}${text.replace(/^/gm, "> ")}\n\n`);
			focusDraft(true);
		},
		[api, connection, focusDraft],
	);

	const referenceFile: ReferenceFile = ({ selectedText, ...target }) => {
		if (
			!connection ||
			!activeSessionId ||
			api.sessions.activeId() !== activeSessionId ||
			api.sessions.get(activeSessionId) !== connection ||
			target.projectId !== projectId
		)
			throw new Error("会话或项目已切换，请回到原会话引用。");
		api.drafts.addReference(activeSessionId, target, { selectedText });
		if (!chat) onRouteChange({ kind: "chat" });
		if (fileOverlay) setInspection(undefined);
		focusDraft(false);
	};

	useEffect(() => api.sessions.subscribe(() => refresh(value => value + 1)), [api]);
	useEffect(() => {
		const sync = () => document.documentElement.classList.toggle("desk-hidden", document.hidden);
		sync();
		document.addEventListener("visibilitychange", sync);
		return () => document.removeEventListener("visibilitychange", sync);
	}, []);
	useEffect(() => setInspection(undefined), [connection, chat]);
	useEffect(() => setOpenDrawer(false), [narrow]);
	useEffect(() => {
		if (chat) setOpenDrawer(false);
	}, [chat]);
	useEffect(() => setActivity(undefined), [wide, activeSessionId]);
	useEffect(() => {
		setCommandPaletteOpen(false);
		setPickerRequest(undefined);
		setCommandOutput("");
	}, [activeSessionId]);
	useEffect(() => {
		if (pendingAskCount) setCommandPaletteOpen(false);
	}, [pendingAskCount]);
	useEffect(() => {
		if (!drawer) return;
		document.querySelector<HTMLButtonElement>(`${drawer} > header button`)?.focus();
		return () => {
			if (document.activeElement === document.body) editor.current?.focus();
		};
	}, [drawer]);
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
			if (
				(event.key !== "Escape" && !event.ctrlKey && !event.metaKey) ||
				event.isComposing ||
				event.keyCode === 229 ||
				event.defaultPrevented ||
				document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')
			)
				return;
			if (event.key === "Escape") {
				if (showActivity && !wide) setActivity(false);
				else if (narrow && showSidebar) setOpenDrawer(false);
				else if (file) closeFile();
				else if (route.kind === "files") onRouteChange({ kind: "chat" });
				return;
			}
			if (event.key.toLowerCase() === "k" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
				event.preventDefault();
				openCommands();
				return;
			}
			if (!event.ctrlKey || event.altKey || event.shiftKey) return;
			switch (event.key.toLowerCase()) {
				case "b":
					if (file && fileOverlay) return;
					if (!wide) setActivity(false);
					toggleSidebar(!showSidebar);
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
		showActivity,
		wide,
		narrow,
		showSidebar,
		toggleSidebar,
		props,
		file,
		fileOverlay,
		closeFile,
		route,
		onRouteChange,
		openCommands,
	]);

	function panel() {
		switch (route.kind) {
			case "files":
				return (
					<FilesPanel key={activeSessionId} api={api} activeProjectId={projectId} onReference={referenceFile} />
				);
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

	const activityPanel = showActivity && view && (
		<Activity key={activeSessionId} view={view} onToggle={() => setActivity(false)} />
	);
	return (
		<div className="desk" data-inspecting={!!file} data-folded={narrow} data-file-context={!!fileContext}>
			{showSidebar && narrow && <button type="button" aria-label="收起侧栏" className="desk-scrim" onClick={nav} />}
			{showSidebar && (
				<Sidebar
					{...props}
					snapshot={snapshot}
					inert={showActivity && !wide}
					hide={() => toggleSidebar(false)}
					onRouteChange={target => {
						nav();
						props.onRouteChange(target);
					}}
					onNewSession={() => {
						nav();
						props.onNewSession();
					}}
					onOpenDirectory={() => {
						nav();
						props.onOpenDirectory();
					}}
					onSelectSession={id => {
						nav();
						props.onSelectSession(id);
					}}
					onOpenSession={item => {
						nav();
						props.onOpenSession(item);
					}}
					onCloseSession={id => {
						api.drafts.clear(id);
						props.onCloseSession(id);
					}}
				/>
			)}
			{fileContext && (
				<aside className="desk-context" aria-label="当前文件工作区">
					<ProjectFiles
						key={fileContext.id}
						api={api}
						project={fileContext}
						activePath={inspection?.relativePath}
						onOpenFile={openFile}
						followFile
					/>
					{activityPanel}
				</aside>
			)}
			<main className="desk-main" data-start={!!fresh} inert={!!drawer}>
				<header className="desk-bar">
					{!showSidebar && (
						<button
							type="button"
							className="ui-icon-btn"
							onClick={() => toggleSidebar(true)}
							title="展开侧栏 · Ctrl+B"
							aria-label="展开侧栏"
						>
							<Brand size={22} />
						</button>
					)}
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
					{chat && descriptor && (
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
					{!showSidebar && facts?.quota && (
						<QuotaControl key={`quota:${activeSessionId}`} quota={facts.quota} compact />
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
							key={activeSessionId}
							snapshot={snapshot}
							commands={connection.commands}
							disabled={!descriptor?.connected}
							report={setNotice}
						/>
					)}
					{hasActivity && !showActivity && (
						<button
							type="button"
							className="ui-icon-btn"
							title="展开会话活动"
							aria-label="展开会话活动"
							onClick={() => setActivity(true)}
						>
							<Icon name="activity" />
						</button>
					)}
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
						snapshot={snapshot}
						commands={connection.commands}
						disabled={!descriptor?.connected}
						report={setNotice}
					/>
				)}
				<div className="desk-page">
					{!chat ? (
						panel()
					) : connection && connection.descriptor.kind === "local" && !snapshot ? (
						<StartingSession key={activeSessionId} connection={connection} />
					) : fresh ? null : activeSessionId ? (
						<Thread
							sessionId={activeSessionId}
							transcript={api.transcript}
							getAttachment={connection?.getAttachment}
							onOpenLink={openLink}
							onOpenFile={openFile}
							onQuote={quoteMessage}
						/>
					) : (
						<section className="desk-welcome">
							<Brand size={54} />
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
				{chat && connection && snapshot && (
					<Composer
						key={activeSessionId}
						connection={connection}
						snapshot={snapshot}
						start={!!fresh}
						resume={previous ? { title: previous.title, open: () => props.onOpenSession(previous) } : undefined}
						running={running(snapshot)}
						drafts={api.drafts}
						projects={api.projects}
						editorRef={editor}
						isInspecting={!!file}
						onOpenFile={openFile}
						report={setNotice}
						commandDeck={commandDeck}
						onOpenCommands={openCommands}
						openPicker={pickerRequest?.sessionId === activeSessionId ? pickerRequest.picker : undefined}
						onPickerOpened={() =>
							setPickerRequest(current => (current?.sessionId === activeSessionId ? undefined : current))
						}
						activity={
							hasActivity && !showActivity && view ? (
								<ActivitySummary view={view} onToggle={() => setActivity(true)} />
							) : null
						}
					/>
				)}
			</main>
			{commandPaletteOpen && !pendingAskCount && <CommandPalette key={activeSessionId ?? "none"} {...commandDeck} />}
			{showActivity && !wide && (
				<button type="button" aria-label="收起活动" className="desk-scrim" onClick={() => setActivity(false)} />
			)}
			{file && fileOverlay && (
				<button type="button" aria-label="返回会话" className="desk-scrim" onClick={closeFile} />
			)}
			{(file || showActivity) && (
				<div className="desk-dock" inert={drawer === ".desk-sidebar"}>
					{file && projectId && (
						<div className="desk-inspector" inert={drawer === ".work-panel"}>
							<FilePreview
								api={api}
								projectId={projectId}
								target={file}
								onResolved={resolvedFile}
								onOpenFile={openFile}
								onReference={referenceFile}
								onClose={closeFile}
							/>
						</div>
					)}
					{!fileContext && activityPanel}
				</div>
			)}
		</div>
	);
}
