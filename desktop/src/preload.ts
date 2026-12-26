import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
	DesktopBridge,
	ImportedDesktopFile,
	ProjectFilePage,
	ProjectFilePreview,
	ProjectFileSearchPage,
	ProjectFileTarget,
	ProjectRef,
	RpcDesktopFrame,
	WindowControlsBridge,
} from "./bridge";

type FrameHandler = (frame: RpcDesktopFrame) => void;
const localListeners = new Map<string, Set<FrameHandler>>();
let launchProjectSubscribed = false;

const windowControls: WindowControlsBridge | null =
	process.platform === "linux"
		? {
				isMaximized: async () => {
					const value: unknown = await ipcRenderer.invoke("window-controls:is-maximized");
					if (typeof value !== "boolean") throw new Error("Invalid window state.");
					return value;
				},
				onMaximizedChange: handler => {
					const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
						if (typeof value === "boolean") handler(value);
					};
					ipcRenderer.on("window-controls:maximized-changed", listener);
					return () => ipcRenderer.removeListener("window-controls:maximized-changed", listener);
				},
				minimize: () => ipcRenderer.invoke("window-controls:action", "minimize"),
				toggleMaximize: () => ipcRenderer.invoke("window-controls:action", "toggle-maximize"),
				close: () => ipcRenderer.invoke("window-controls:action", "close"),
			}
		: null;

ipcRenderer.on("local:frame", (_event, connectionId: unknown, frame: unknown) => {
	if (typeof connectionId !== "string" || !isRecord(frame) || typeof frame.type !== "string") return;
	for (const handler of localListeners.get(connectionId) ?? []) handler(frame as RpcDesktopFrame);
});

const bridge: DesktopBridge = {
	projects: {
		choose: () => invokeProject<ProjectRef | null>("projects:choose"),
		list: () => invokeProject<ProjectRef[]>("projects:list"),
		getLaunchProject: () => invokeProject<ProjectRef | null>("projects:get-launch-project"),
		onLaunchRequested: handler => {
			const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
				if (!isRecord(value) || typeof value.id !== "string" || typeof value.label !== "string") return;
				handler({ id: value.id, label: value.label });
			};
			ipcRenderer.on("projects:launch-requested", listener);
			if (!launchProjectSubscribed) {
				launchProjectSubscribed = true;
				void ipcRenderer.invoke("projects:subscribe-launch-requests").catch(() => {});
			}
			return () => ipcRenderer.removeListener("projects:launch-requested", listener);
		},
		resolveTarget: (projectId, targetPath, line, column, endLine) =>
			invokeProject<ProjectFileTarget>("projects:resolve-target", projectId, targetPath, line, column, endLine),
		searchFiles: (projectId, query, limit) =>
			invokeProject<ProjectFileSearchPage>("projects:search-files", projectId, query, limit),
		chooseFiles: projectId => invokeProject<ImportedDesktopFile[]>("projects:choose-files", projectId),
		importDropped: (projectId, files) => {
			if (!Array.isArray(files) || files.length > 12) {
				return Promise.reject(new Error("一次最多导入 12 个文件，请减少选择后重试。"));
			}
			const paths: string[] = [];
			for (const file of files) {
				const filePath = webUtils.getPathForFile(file);
				if (!filePath) {
					return Promise.reject(new Error("无法读取此拖入项目，请从文件管理器重新拖入原文件。"));
				}
				paths.push(filePath);
			}
			return invokeProject<ImportedDesktopFile[]>("projects:import-dropped", projectId, paths);
		},
		importClipboardImage: projectId =>
			invokeProject<ImportedDesktopFile | null>("projects:import-clipboard-image", projectId),
		listFiles: (projectId, relativePath, offset) =>
			invokeProject<ProjectFilePage>("projects:list-files", projectId, relativePath, offset),
		readFile: (projectId, relativePath, line) =>
			invokeProject<ProjectFilePreview>("projects:read-file", projectId, relativePath, line),
	},
	local: {
		start: options => ipcRenderer.invoke("local:start", options),
		send: (connectionId, frame) => ipcRenderer.invoke("local:send", connectionId, frame),
		onFrame: (connectionId, handler) => {
			let listeners = localListeners.get(connectionId);
			if (!listeners) {
				listeners = new Set();
				localListeners.set(connectionId, listeners);
				void ipcRenderer.invoke("local:subscribe", connectionId).catch(() => {});
			}
			listeners.add(handler);
			return () => {
				const current = localListeners.get(connectionId);
				if (!current?.delete(handler) || current.size > 0) return;
				localListeners.delete(connectionId);
				void ipcRenderer.invoke("local:unsubscribe", connectionId).catch(() => {});
			};
		},
		stop: connectionId => ipcRenderer.invoke("local:stop", connectionId),
	},
	remote: {
		request: (method, params) => ipcRenderer.invoke("remote:request", method, params),
		onEvent: handler => {
			const listener = (_event: Electron.IpcRendererEvent, event: unknown) => {
				if (!isRecord(event) || typeof event.event !== "string" || !isRecord(event.data)) return;
				handler({ event: event.event, data: event.data });
			};
			ipcRenderer.on("remote:event", listener);
			return () => ipcRenderer.removeListener("remote:event", listener);
		},
	},
	app: {
		version: () => ipcRenderer.invoke("app:version"),
		quit: () => ipcRenderer.invoke("app:quit"),
		openExternal: url => ipcRenderer.invoke("app:open-external", url),
	},
	windowControls,
};

contextBridge.exposeInMainWorld("omp", bridge);

function invokeProject<T>(channel: string, ...args: unknown[]): Promise<T> {
	return ipcRenderer.invoke(channel, ...args).then(
		(value: unknown) => value as T,
		(error: unknown) => {
			throw normalizeProjectError(error);
		},
	);
}

function normalizeProjectError(error: unknown): Error {
	const rawMessage = error instanceof Error
		? error.message
		: typeof error === "string"
			? error
			: "";
	const message = rawMessage
		.replace(/^Error invoking remote method '[^']+':\s*/u, "")
		.replace(/^(?:Error:\s*)+/u, "");
	const errorCode = /\b(ENOENT|EACCES|EPERM|ENOTDIR|EISDIR|EMFILE|ENFILE|ELOOP|ENAMETOOLONG)\b/u.exec(message)?.[1];
	switch (errorCode) {
		case "ENOENT":
			return new Error("文件或项目目录已不存在，请刷新后重试。");
		case "EACCES":
		case "EPERM":
			return new Error("没有权限访问该文件或项目目录，请检查访问权限后重试。");
		case "ENOTDIR":
		case "EISDIR":
			return new Error("所选路径不是普通文件或目录，请重新选择。");
		case "EMFILE":
		case "ENFILE":
			return new Error("当前打开的文件过多，请关闭其他应用后重试。");
		case "ELOOP":
			return new Error("文件路径包含循环符号链接，请选择项目内普通文件。");
		case "ENAMETOOLONG":
			return new Error("文件路径过长，请缩短路径后重试。");
		default:
			if (/^[\u3400-\u9fff]/u.test(message)) return new Error(message);
			return new Error("项目文件操作失败，请检查文件状态和访问权限后重试。");
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
