import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { desktopBridge, type ProjectRef } from "../bridge";
import { RemoteDataAdapter } from "./remote/adapter";
import { Thread } from "./thread";
import {
	DraftStore,
	type AppRoute,
	type RendererAPI,
	type ReportRequest,
	type RemoteSessionTuple,
	type ReportSource,
	type SessionConnection,
	TranscriptStore,
} from "./session";
import { RendererSessionManager } from "./session-manager";
import {
	FilesPanel,
	InstancesPanel,
	SettingsPanel,
	StatisticsPanel,
	UsagePanel,
} from "./panels";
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
		projects: {
			choose: () => desktopBridge.projects.choose(),
			list: () => desktopBridge.projects.list(),
			getLaunchProject: () => desktopBridge.projects.getLaunchProject(),
			onLaunchRequested: handler => desktopBridge.projects.onLaunchRequested(handler),
			listFiles: (projectId, relativePath, offset) =>
				desktopBridge.projects.listFiles(projectId, relativePath, offset),
			readFile: (projectId, relativePath) => desktopBridge.projects.readFile(projectId, relativePath),
		},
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
			const descriptor = sessions.list().find(connection => connection.kind === "local");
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

function App() {
	const [route, setRoute] = useState<AppRoute>({ kind: "chat" });
	const [startupError, setStartupError] = useState("");
	const [api] = useState(() =>
		createRendererAPI(() => {
			setStartupError("");
			setRoute({ kind: "chat" });
		}),
	);
	const [activeConnection, setActiveConnection] = useState<SessionConnection | null>(null);

	useEffect(() => {
		const activeId = api.sessions.activeId();
		setActiveConnection(activeId ? api.sessions.get(activeId) ?? null : null);
		return api.sessions.subscribe(() => {
			const id = api.sessions.activeId();
			setActiveConnection(id ? api.sessions.get(id) ?? null : null);
		});
	}, [api]);

	const activateLocal = useCallback(
		(connection: SessionConnection) => {
			const id = connection.descriptor.id;
			setStartupError("");
			setRoute({ kind: "chat" });
			void api.sessions.select(id).catch(error => {
				setStartupError(error instanceof Error ? error.message : String(error));
			});
			void connection.loadInitial().catch(error => {
				setStartupError(error instanceof Error ? error.message : String(error));
				void api.sessions.close(id);
			});
		},
		[api],
	);

	const startDefaultSession = useCallback(async () => {
		setStartupError("");
		try {
			const launchProject = await api.projects.getLaunchProject();
			if (launchProject) {
				const recent = api.sessions.recent().find(item => item.projectId === launchProject.id);
				const connection = await api.sessions.openLocal(
					launchProject,
					recent ? { sessionId: recent.sessionId } : undefined,
				);
				activateLocal(connection);
				return;
			}
			const recent = api.sessions.recent()[0];
			if (recent) {
				activateLocal(await api.sessions.openRecent(recent));
				return;
			}
			const projects = await api.projects.list();
			const project = projects[0];
			if (!project) return;
			activateLocal(await api.sessions.openLocal(project));
		} catch (error) {
			setStartupError(error instanceof Error ? error.message : String(error));
		}
	}, [api, activateLocal]);

	useEffect(() => {
		void startDefaultSession();
	}, [startDefaultSession]);

	const openProject = useCallback(
		async (project: ProjectRef) => {
			try {
				activateLocal(await api.sessions.openLocal(project));
			} catch (error) {
				setStartupError(error instanceof Error ? error.message : String(error));
			}
		},
		[api, activateLocal],
	);

	const openRequestedProject = useCallback(
		async (project: ProjectRef) => {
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
									connection?.descriptor.kind === "local" &&
									connection.descriptor.projectId === project.id,
							);
			if (existing) {
				setStartupError("");
				await api.sessions.select(existing.descriptor.id);
				setRoute({ kind: "chat" });
				return;
			}
			await openProject(project);
		},
		[api, openProject],
	);

	useEffect(
		() =>
			api.projects.onLaunchRequested(project => {
				void openRequestedProject(project);
			}),
		[api, openRequestedProject],
	);

	const openDirectory = useCallback(async () => {
		try {
			const project = await api.projects.choose();
			if (project) await openProject(project);
		} catch (error) {
			setStartupError(error instanceof Error ? error.message : String(error));
		}
	}, [api, openProject]);

	const newSession = useCallback(async () => {
		const active = activeConnection;
		if (active?.descriptor.kind === "local" && active.descriptor.project) {
			await openProject(active.descriptor.project);
			return;
		}
		await openDirectory();
	}, [activeConnection, openDirectory, openProject]);

	const openRecent = useCallback(
		async (descriptor: Parameters<RendererAPI["sessions"]["openRecent"]>[0]) => {
			try {
				activateLocal(await api.sessions.openRecent(descriptor));
			} catch (error) {
				setStartupError(error instanceof Error ? error.message : String(error));
			}
		},
		[api, activateLocal],
	);

	const selectSession = useCallback(
		async (id: string) => {
			setStartupError("");
			try {
				await api.sessions.select(id);
				setRoute({ kind: "chat" });
			} catch (error) {
				setStartupError(error instanceof Error ? error.message : String(error));
			}
		},
		[api],
	);

	const closeSession = useCallback(
		(id: string) => {
			void api.sessions.close(id);
		},
		[api],
	);

	const panel = (() => {
		switch (route.kind) {
			case "files":
				return <FilesPanel api={api} />;
			case "instances":
				return <InstancesPanel api={api} />;
			case "settings":
				return <SettingsPanel api={api} />;
			case "statistics":
				return <StatisticsPanel api={api} />;
			case "usage":
				return <UsagePanel api={api} />;
			case "chat":
				return null;
		}
	})();
	const activeId = activeConnection?.descriptor.id ?? null;

	return (
		<Shell
			api={api}
			route={route}
			onRouteChange={setRoute}
			activeSessionId={activeId}
			onSelectSession={id => void selectSession(id)}
			onNewSession={() => void newSession()}
			onOpenDirectory={() => void openDirectory()}
			onOpenSession={descriptor => void openRecent(descriptor)}
			onCloseSession={closeSession}
			startupError={startupError}
			onRetryStartup={() => void startDefaultSession()}
			panel={panel}
		>
			{activeConnection ? (
				<Thread
					sessionId={activeConnection.descriptor.id}
					transcript={api.transcript}
					onOpenLink={href => void api.app.openExternal(href)}
				/>
			) : null}
		</Shell>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root");
createRoot(root).render(<App />);
