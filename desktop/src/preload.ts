import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge, RpcDesktopFrame } from "./bridge";

type FrameHandler = (frame: RpcDesktopFrame) => void;
const localListeners = new Map<string, Set<FrameHandler>>();
let launchProjectSubscribed = false;

ipcRenderer.on("local:frame", (_event, connectionId: unknown, frame: unknown) => {
	if (typeof connectionId !== "string" || !isRecord(frame) || typeof frame.type !== "string") return;
	for (const handler of localListeners.get(connectionId) ?? []) handler(frame as RpcDesktopFrame);
});

const bridge: DesktopBridge = {
	projects: {
		choose: () => ipcRenderer.invoke("projects:choose"),
		list: () => ipcRenderer.invoke("projects:list"),
		getLaunchProject: () => ipcRenderer.invoke("projects:get-launch-project"),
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
		listFiles: (projectId, relativePath, offset) =>
			ipcRenderer.invoke("projects:list-files", projectId, relativePath, offset),
		readFile: (projectId, relativePath) => ipcRenderer.invoke("projects:read-file", projectId, relativePath),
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
};

contextBridge.exposeInMainWorld("omp", bridge);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
