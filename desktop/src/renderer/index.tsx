import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { desktopBridge, type ProjectRef } from "../bridge";
import { RemoteDataAdapter } from "./remote/adapter";
import {
	DraftStore,
	type AppRoute,
	type RendererAPI,
	type ReportRequest,
	type RemoteSessionTuple,
	type ReportSource,
	type SessionConnection,
	type SessionDescriptor,
	TranscriptStore,
} from "./session";
import { RendererSessionManager } from "./session-manager";
import { Shell } from "./Shell";

function createRendererAPI(onSessionOpened: () => void): RendererAPI {
	const transcript = new TranscriptStore();
	const sessions = new RendererSessionManager(desktopBridge, transcript);
	const remote = new RemoteDataAdapter(desktopBridge.remote, transcript);
	const drafts = new DraftStore();

	return {
		sessions,
		transcript,
		drafts,
		projects: desktopBridge.projects,
		app: {
			quit: () => desktopBridge.app.quit(),
			openExternal: url => desktopBridge.app.openExternal(url),
		},
		async getReportSources(): Promise<ReportSource[]> {
			const local = sessions.list().some(connection => connection.kind === "local" && connection.connected)
				? [{ id: "local", label: "本机 OMP", kind: "local" as const }]
				: [];
			try {
				return [...local, ...(await remote.getReportSources())];
			} catch {
				return local;
			}
		},
		async getReport(sourceId: string, options: ReportRequest) {
			if (sourceId !== "local") return remote.getReport(sourceId, options);
			const descriptor = sessions.list().find(connection => connection.kind === "local" && connection.connected);
			const local = descriptor ? sessions.get(descriptor.id) : undefined;
			if (!local?.getReport) throw new Error("本机会话尚未连接，无法读取本机报告。");
			return local.getReport(options);
		},
		async openRemoteSession(tuple: RemoteSessionTuple) {
			await sessions.openRemote(tuple, remote);
			onSessionOpened();
		},
		remote,
	};
}

interface StartupFailure {
	message: string;
	retry: () => void;
}

function App() {
	const [route, setRoute] = useState<AppRoute>({ kind: "chat" });
	const [startupFailure, setStartupFailure] = useState<StartupFailure | null>(null);
	const [api] = useState(() =>
		createRendererAPI(() => {
			setStartupFailure(null);
			setRoute({ kind: "chat" });
		}),
	);
	const [activeConnection, setActiveConnection] = useState<SessionConnection | null>(null);

	useEffect(() => {
		const activeId = api.sessions.activeId();
		setActiveConnection(activeId ? (api.sessions.get(activeId) ?? null) : null);
		return api.sessions.subscribe(() => {
			const id = api.sessions.activeId();
			setActiveConnection(id ? (api.sessions.get(id) ?? null) : null);
		});
	}, [api]);

	const reportStartupFailure = useCallback((error: unknown, retry: () => void) => {
		setStartupFailure({ message: error instanceof Error ? error.message : String(error), retry });
	}, []);

	const activateLocal = useCallback(
		(connection: SessionConnection, retry: () => void) => {
			const id = connection.descriptor.id;
			setStartupFailure(null);
			setRoute({ kind: "chat" });
			void api.sessions.select(id).catch(error => {
				reportStartupFailure(error, retry);
			});
			void connection.loadInitial().catch(error => {
				reportStartupFailure(error, retry);
				void api.sessions.close(id);
			});
		},
		[api, reportStartupFailure],
	);

	const openLaunchProject = useCallback(async () => {
		const retry = () => void openLaunchProject();
		setStartupFailure(null);
		try {
			const launchProject = await api.projects.getLaunchProject();
			if (!launchProject) return;
			const recent = api.sessions.recent().find(item => item.projectId === launchProject.id);
			const connection = await api.sessions.openLocal(
				launchProject,
				recent ? { sessionId: recent.sessionId } : undefined,
			);
			activateLocal(connection, retry);
		} catch (error) {
			reportStartupFailure(error, retry);
		}
	}, [api, activateLocal, reportStartupFailure]);

	useEffect(() => {
		void openLaunchProject();
	}, [openLaunchProject]);

	const openProject = useCallback(
		async (project: ProjectRef) => {
			const retry = () => void openProject(project);
			setStartupFailure(null);
			try {
				activateLocal(await api.sessions.openLocal(project), retry);
			} catch (error) {
				reportStartupFailure(error, retry);
			}
		},
		[api, activateLocal, reportStartupFailure],
	);

	const openRequestedProject = useCallback(
		async (project: ProjectRef) => {
			const retry = () => void openRequestedProject(project);
			setStartupFailure(null);
			try {
				const activeId = api.sessions.activeId();
				const active = activeId ? api.sessions.get(activeId) : undefined;
				const existing =
					active?.descriptor.kind === "local" && active.descriptor.projectId === project.id
						? active
						: api.sessions
								.list()
								.map(descriptor => api.sessions.get(descriptor.id))
								.find(
									connection =>
										connection?.descriptor.kind === "local" && connection.descriptor.projectId === project.id,
								);
				if (existing) {
					await api.sessions.select(existing.descriptor.id);
					setRoute({ kind: "chat" });
					return;
				}
				await openProject(project);
			} catch (error) {
				reportStartupFailure(error, retry);
			}
		},
		[api, openProject, reportStartupFailure],
	);

	useEffect(
		() =>
			api.projects.onLaunchRequested(project => {
				void openRequestedProject(project);
			}),
		[api, openRequestedProject],
	);

	const openDirectory = useCallback(async () => {
		const retry = () => void openDirectory();
		setStartupFailure(null);
		try {
			const project = await api.projects.choose();
			if (project) await openProject(project);
		} catch (error) {
			reportStartupFailure(error, retry);
		}
	}, [api, openProject, reportStartupFailure]);

	const newSession = useCallback(async () => {
		const active = activeConnection;
		if (active?.descriptor.kind === "local" && active.descriptor.project) {
			await openProject(active.descriptor.project);
			return;
		}
		await openDirectory();
	}, [activeConnection, openDirectory, openProject]);

	const openRecent = useCallback(
		async (descriptor: SessionDescriptor) => {
			const retry = () => void openRecent(descriptor);
			setStartupFailure(null);
			try {
				activateLocal(await api.sessions.openRecent(descriptor), retry);
			} catch (error) {
				reportStartupFailure(error, retry);
			}
		},
		[api, activateLocal, reportStartupFailure],
	);

	const selectSession = useCallback(
		async (id: string) => {
			const retry = () => void selectSession(id);
			setStartupFailure(null);
			try {
				await api.sessions.select(id);
				setRoute({ kind: "chat" });
			} catch (error) {
				reportStartupFailure(error, retry);
			}
		},
		[api, reportStartupFailure],
	);

	const closeSession = useCallback(
		(id: string) => {
			void api.sessions.close(id);
		},
		[api],
	);

	return (
		<Shell
			api={api}
			route={route}
			onRouteChange={setRoute}
			activeSessionId={activeConnection?.descriptor.id ?? null}
			onSelectSession={id => void selectSession(id)}
			onNewSession={newSession}
			onOpenDirectory={openDirectory}
			onOpenSession={openRecent}
			onCloseSession={closeSession}
			startupError={startupFailure?.message}
			onRetryStartup={startupFailure?.retry}
		/>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root");
createRoot(root).render(<App />);
