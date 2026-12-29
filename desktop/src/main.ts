import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, shell, Tray } from "electron";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type {
	ImportedDesktopFile,
	LocalSessionOptions,
	ProjectFileEntry,
	ProjectFilePage,
	ProjectFilePreview,
	ProjectFileSearchPage,
	ProjectFileTarget,
	ProjectRef,
	RpcDesktopFrame,
} from "./bridge";
import {
	importClipboardImage,
	importSelectedFiles,
	readProjectFile,
	resolveProjectTarget,
	searchProjectFiles,
} from "./native/project-files";
import type { RpcCommand, RpcExtensionUIResponse } from "../../packages/coding-agent/src/modes/rpc/rpc-types";

const fsConstants = nodeFs.constants;
const MAX_RPC_LINE_BYTES = 1024 * 1024;
const MAX_RPC_FRAME_BYTES = 64 * 1024 * 1024;
const RPC_CHUNK_BYTES = 256 * 1024;
const MAX_REMOTE_LINE_BYTES = 4 * 1024 * 1024;
const MAX_PROJECT_PAGE = 200;
const MAX_STORED_PROJECTS = 32;
const RPC_REQUEST_TIMEOUT_MS = 120_000;
const REMOTE_REQUEST_TIMEOUT_MS = 120_000;
const CLIPBOARD_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"] as const;
type ClipboardImageMimeType = (typeof CLIPBOARD_IMAGE_MIME_TYPES)[number];
const CSP = [
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"font-src 'self' data:",
	"worker-src 'self'",
	"connect-src 'none'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

interface StoredProject {
	id: string;
	label: string;
	rootPath: string;
	lastOpenedAt: number;
}

interface ProjectStore {
	version: 1;
	projects: StoredProject[];
}

interface PendingChunkSequence {
	chunkId: string;
	count: number;
	byteLength: number;
	nextIndex: number;
	receivedBytes: number;
	chunks: Buffer[];
}

interface LocalConnection {
	id: string;
	child: ChildProcessWithoutNullStreams;
	projectId: string;
	protocolVersion: 1 | 2;
	bufferedFrames: RpcDesktopFrame[];
	subscribed: boolean;
	closed: boolean;
	stopRequested: boolean;
	writeTail: Promise<void>;
	stdoutDecoder: StringDecoder;
	stdoutBuffer: string;
	pendingChunks?: PendingChunkSequence;
}

interface PendingRemoteRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

interface RemoteEvent {
	event: string;
	data: Record<string, unknown>;
}

interface RemoteResponse {
	id: string;
	ok: boolean;
	result?: unknown;
	error?: { code?: string; message?: string };
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let quitAllowed = false;
let projectStore: ProjectStore = { version: 1, projects: [] };
let launchProjectId: string | undefined;
const localConnections = new Map<string, LocalConnection>();
const remoteRequests = new Map<string, PendingRemoteRequest>();
const pendingProjectLaunches: ProjectRef[] = [];
let projectLaunchSubscribed = false;
let projectStoreLoad: Promise<void> | undefined;
let remoteChild: ChildProcessWithoutNullStreams | undefined;
let remoteStarting: Promise<ChildProcessWithoutNullStreams> | undefined;
let remoteDecoder = new StringDecoder("utf8");
let remoteBuffer = "";

const repoRoot = path.resolve(app.getAppPath(), "..");
const projectStorePath = path.join(app.getPath("userData"), "desktop-projects.json");
const rendererEntry = path.join(app.getAppPath(), "dist", "renderer", "index.html");

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", (_event, commandLine, workingDirectory) => {
		void app.whenReady().then(async () => {
			try {
				await ensureProjectStore();
				restoreWindow();
				const explicitPath = getExplicitProjectPath(commandLine, workingDirectory);
				if (!explicitPath) return;
				const project = await registerProjectPath(explicitPath);
				emitProjectLaunch(publicProject(project));
			} catch (error) {
				const message = error instanceof Error ? error.message : "无法打开指定项目目录。";
				dialog.showErrorBox("无法打开项目目录", message);
			}
		});
	});
	app.on("before-quit", event => {
		if (quitAllowed) return;
		event.preventDefault();
		if (isQuitting) return;
		isQuitting = true;
		stopAllProcesses();
		tray?.destroy();
		tray = null;
		void finishProcessShutdown();
	});

	void app.whenReady().then(async () => {
		try {
			await ensureProjectStore();
			const explicitPath = getExplicitProjectPath(process.argv);
			if (explicitPath) launchProjectId = (await registerProjectPath(explicitPath)).id;
		} catch (error) {
			const message = error instanceof Error ? error.message : "无法打开项目目录。";
			process.stderr.write(`OMP Desktop: ${message}\n`);
			dialog.showErrorBox("无法打开项目目录", message);
			app.quit();
			return;
		}
		tray = createTray();
		if (!mainWindow) createWindow();
		app.on("activate", () => restoreWindow());
		app.on("window-all-closed", () => {
			if (isQuitting) app.quit();
		});
	});
}

registerIpcHandlers();

function ensureProjectStore(): Promise<void> {
	projectStoreLoad ??= loadProjectStore();
	return projectStoreLoad;
}

function createWindow(): void {
	const window = new BrowserWindow({
		title: "OMP Desktop",
		width: 1440,
		height: 960,
		minWidth: 840,
		minHeight: 560,
		show: false,
		...(process.platform === "linux"
			? {
					frame: false,
					backgroundColor: "#1e2030",
				}
			: {}),
		webPreferences: {
			preload: path.join(app.getAppPath(), "dist", "preload.cjs"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webviewTag: false,
			webSecurity: true,
		},
	});
	mainWindow = window;
	window.setMenu(null);

	window.webContents.setWindowOpenHandler(({ url }) => {
		void openExternalUrl(url).catch(() => {});
		return { action: "deny" };
	});
	window.webContents.on("will-navigate", (event, url) => {
		if (isRendererEntry(url)) return;
		event.preventDefault();
		if (isWebUrl(url)) void openExternalUrl(url).catch(() => {});
	});
	window.webContents.session.webRequest.onHeadersReceived((details, callback) => {
		if (details.webContentsId !== window.webContents.id) {
			callback({});
			return;
		}
		callback({
			responseHeaders: {
				...details.responseHeaders,
				"Content-Security-Policy": [CSP],
			},
		});
	});
	window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
		if (details.webContentsId !== window.webContents.id || isRendererAsset(details.url)) {
			callback({ cancel: false });
			return;
		}
		callback({ cancel: true });
	});
	window.on("close", event => {
		if (isQuitting) return;
		event.preventDefault();
		if (hasVisibleTray()) window.hide();
		else window.minimize();
	});
	window.on("maximize", () => publishMaximizedState(window));
	window.on("unmaximize", () => publishMaximizedState(window));
	window.webContents.on("did-start-loading", () => {
		projectLaunchSubscribed = false;
	});
	window.on("closed", () => {
		if (mainWindow === window) mainWindow = null;
	});
	window.once("ready-to-show", () => window.show());
	void window.loadFile(rendererEntry);
}

function createTray(): Tray | null {
	try {
		const icon = nativeImage.createFromPath(path.join(path.dirname(rendererEntry), "assets", "tray-icon.png"));
		if (icon.isEmpty()) return null;
		const createdTray = new Tray(icon);
		createdTray.setToolTip("OMP Desktop");
		createdTray.setContextMenu(
			Menu.buildFromTemplate([
				{ label: "显示 OMP Desktop", click: () => restoreWindow() },
				{ type: "separator" },
				{ label: "退出 OMP Desktop", click: () => app.quit() },
			]),
		);
		createdTray.on("click", () => restoreWindow());
		return createdTray;
	} catch {
		return null;
	}
}

function restoreWindow(): void {
	if (!mainWindow) {
		createWindow();
		return;
	}
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.show();
	mainWindow.focus();
}

function hasVisibleTray(): boolean {
	if (!tray || tray.isDestroyed()) return false;
	if (process.platform === "linux") return statusNotifierHostRegistered() ?? true;
	try {
		const bounds = tray.getBounds();
		return bounds.width > 0 && bounds.height > 0;
	} catch {
		return false;
	}
}

function statusNotifierHostRegistered(): boolean | undefined {
	try {
		const result = execFileSync(
			"busctl",
			[
				"--user",
				"get-property",
				"org.kde.StatusNotifierWatcher",
				"/StatusNotifierWatcher",
				"org.kde.StatusNotifierWatcher",
				"IsStatusNotifierHostRegistered",
			],
			{ encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
		);
		return /^b\s+true$/.test(result.trim());
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") return undefined;
		return false;
	}
}

function emitProjectLaunch(project: ProjectRef): void {
	if (projectLaunchSubscribed) {
		mainWindow?.webContents.send("projects:launch-requested", project);
		return;
	}
	pendingProjectLaunches.push(project);
}

function registerIpcHandlers(): void {
	ipcMain.handle("projects:choose", async event => {
		assertTrustedRenderer(event);
		const options: Electron.OpenDialogOptions = {
			title: "选择项目目录",
			defaultPath: projectStore.projects[0]?.rootPath ?? repoRoot,
			properties: ["openDirectory", "createDirectory"],
		};
		const result = mainWindow
			? await dialog.showOpenDialog(mainWindow, options)
			: await dialog.showOpenDialog(options);
		const selected = result.filePaths[0];
		if (result.canceled || !selected) return null;
		return publicProject(await registerProjectPath(selected));
	});

	ipcMain.handle("projects:list", async event => {
		assertTrustedRenderer(event);
		const available: StoredProject[] = [];
		for (const project of projectStore.projects) {
			try {
				const stats = await fs.stat(project.rootPath);
				if (stats.isDirectory()) available.push(project);
			} catch {
				// Keep unavailable user-approved roots persisted, but don't offer them to the renderer.
			}
		}
		return available.map(publicProject);
	});
	ipcMain.handle("projects:get-launch-project", event => {
		assertTrustedRenderer(event);
		const project = projectStore.projects.find(item => item.id === launchProjectId);
		return project ? publicProject(project) : null;
	});
	ipcMain.handle("projects:subscribe-launch-requests", event => {
		assertTrustedRenderer(event);
		projectLaunchSubscribed = true;
		for (const project of pendingProjectLaunches) {
			event.sender.send("projects:launch-requested", project);
		}
		pendingProjectLaunches.length = 0;
	});

	ipcMain.handle(
		"projects:resolve-target",
		async (event, projectId: unknown, rawPath: unknown, line: unknown, column: unknown, endLine: unknown) => {
			assertTrustedRenderer(event);
			const project = await requireProject(projectId);
			return resolveProjectTarget(
				project.id,
				project.rootPath,
				requireString(rawPath, "path", 4096),
				normalizeOptionalLine(line, "行号"),
				normalizeOptionalLine(column, "列号"),
				normalizeOptionalLine(endLine, "结束行号"),
			) satisfies Promise<ProjectFileTarget>;
		},
	);

	ipcMain.handle("projects:search-files", async (event, projectId: unknown, query: unknown, limit: unknown) => {
		assertTrustedRenderer(event);
		const project = await requireProject(projectId);
		if (typeof query !== "string" || query.length > 256) {
			throw new Error("文件搜索最多支持 256 个字符，请缩短关键词。");
		}
		return searchProjectFiles(
			project.rootPath,
			query,
			limit === undefined ? undefined : normalizeSearchLimit(limit),
		) satisfies Promise<ProjectFileSearchPage>;
	});

	ipcMain.handle("projects:choose-files", async (event, rawProjectId: unknown) => {
		assertTrustedRenderer(event);
		const projectId = normalizeOptionalProjectId(rawProjectId);
		const project = projectId ? await requireProject(projectId) : undefined;
		const options: Electron.OpenDialogOptions = {
			title: "选择要引用或导入的文件",
			defaultPath: project?.rootPath ?? app.getPath("documents"),
			properties: ["openFile", "multiSelections"],
		};
		const result = mainWindow
			? await dialog.showOpenDialog(mainWindow, options)
			: await dialog.showOpenDialog(options);
		if (result.canceled) return [] satisfies ImportedDesktopFile[];
		return importSelectedFiles(project?.id, project?.rootPath, result.filePaths);
	});

	ipcMain.handle("projects:import-dropped", async (event, rawProjectId: unknown, rawPaths: unknown) => {
		assertTrustedRenderer(event);
		const projectId = normalizeOptionalProjectId(rawProjectId);
		const project = projectId ? await requireProject(projectId) : undefined;
		if (!Array.isArray(rawPaths) || rawPaths.length > 12) {
			throw new Error("一次最多导入 12 个文件，请减少选择后重试。");
		}
		const selectedPaths = rawPaths.map((value, index) => requireString(value, `files[${index}]`, 4096));
		return importSelectedFiles(project?.id, project?.rootPath, selectedPaths);
	});

	ipcMain.handle("projects:import-clipboard-image", async (event, rawProjectId: unknown) => {
		assertTrustedRenderer(event);
		const projectId = normalizeOptionalProjectId(rawProjectId);
		if (projectId) await requireProject(projectId);
		const items = await clipboard.read();
		for (const item of items) {
			const imageType = item.types.find(isClipboardImageMimeType);
			if (!imageType) continue;
			return importClipboardImage(await item.getType(imageType));
		}
		return null;
	});

	ipcMain.handle("projects:list-files", async (event, projectId: unknown, relativePath: unknown, offset: unknown) => {
		assertTrustedRenderer(event);
		const project = await requireProject(projectId);
		const normalizedPath = normalizeRelativePath(relativePath);
		const pageOffset = normalizeOffset(offset);
		const directoryPath = await resolveProjectPath(project, normalizedPath);
		const directoryStats = await fs.lstat(directoryPath);
		if (directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) {
			throw new Error("所选路径不是项目内的普通目录。");
		}

		const directoryEntries = await fs.readdir(directoryPath, { withFileTypes: true });
		const visible = directoryEntries
			.filter(item => !item.isSymbolicLink() && (item.isDirectory() || item.isFile()))
			.sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN", { numeric: true }));
		const selected = visible.slice(pageOffset, pageOffset + MAX_PROJECT_PAGE);
		const entries: ProjectFileEntry[] = [];
		for (const item of selected) {
			const itemPath = path.join(directoryPath, item.name);
			const stats = await fs.lstat(itemPath);
			if (stats.isSymbolicLink()) continue;
			entries.push({
				name: item.name,
				relativePath: normalizedPath ? `${normalizedPath}/${item.name}` : item.name,
				kind: item.isDirectory() ? "directory" : "file",
				sizeBytes: item.isFile() ? stats.size : null,
			});
		}
		const nextOffset = pageOffset + selected.length < visible.length ? pageOffset + selected.length : null;
		return { entries, nextOffset } satisfies ProjectFilePage;
	});

	ipcMain.handle("projects:read-file", async (event, projectId: unknown, relativePath: unknown, line: unknown) => {
		assertTrustedRenderer(event);
		const project = await requireProject(projectId);
		const normalizedPath = normalizeRelativePath(relativePath);
		if (!normalizedPath) throw new Error("请选择要预览的文件。");
		return readProjectFile(
			project.id,
			project.rootPath,
			normalizedPath,
			normalizeOptionalLine(line, "行号"),
		) satisfies Promise<ProjectFilePreview>;
	});

	ipcMain.handle("local:start", async (event, rawOptions: unknown) => {
		assertTrustedRenderer(event);
		const options = parseLocalSessionOptions(rawOptions);
		const project = await requireProject(options.projectId);
		project.lastOpenedAt = Date.now();
		await saveProjectStore();
		const args = ["--mode", "rpc-ui"];
		if (options.sessionId) args.push("--session-id", options.sessionId);
		if (options.provider) args.push("--provider", options.provider);
		if (options.modelId) args.push("--model", options.modelId);
		const connection = await startLocalConnection(project, args);
		return { connectionId: connection.id };
	});

	ipcMain.handle("local:send", async (event, connectionId: unknown, frame: unknown) => {
		assertTrustedRenderer(event);
		const connection = requireLocalConnection(connectionId);
		if (!isRecord(frame) || typeof frame.type !== "string") throw new Error("无效的 OMP RPC frame。");
		await writeLocalFrame(connection, frame as RpcExtensionUIResponse | RpcCommand);
	});

	ipcMain.handle("local:subscribe", (event, connectionId: unknown) => {
		assertTrustedRenderer(event);
		const connection = requireLocalConnection(connectionId);
		connection.subscribed = true;
		for (const frame of connection.bufferedFrames) event.sender.send("local:frame", connection.id, frame);
		connection.bufferedFrames = [];
		if (connection.closed) localConnections.delete(connection.id);
	});

	ipcMain.handle("local:unsubscribe", (event, connectionId: unknown) => {
		assertTrustedRenderer(event);
		requireLocalConnection(connectionId).subscribed = false;
	});

	ipcMain.handle("local:stop", (event, connectionId: unknown) => {
		assertTrustedRenderer(event);
		const id = requireString(connectionId, "connectionId", 128);
		const connection = localConnections.get(id);
		if (!connection) return;
		if (connection.closed) {
			localConnections.delete(connection.id);
			return;
		}
		connection.stopRequested = true;
		requestProcessStop(connection.child);
	});

	ipcMain.handle("remote:request", async (event, rawMethod: unknown, rawParams: unknown) => {
		assertTrustedRenderer(event);
		const method = requireString(rawMethod, "method", 128);
		if (!isRecord(rawParams ?? {})) throw new Error("Remote params must be an object.");
		return requestRemote(method, (rawParams ?? {}) as Record<string, unknown>);
	});

	ipcMain.handle("app:version", event => {
		assertTrustedRenderer(event);
		return app.getVersion();
	});
	ipcMain.handle("app:quit", event => {
		assertTrustedRenderer(event);
		app.quit();
	});
	ipcMain.handle("window-controls:is-maximized", event => {
		assertTrustedRenderer(event);
		return mainWindow!.isMaximized();
	});
	ipcMain.handle("window-controls:action", (event, rawAction: unknown) => {
		assertTrustedRenderer(event);
		if (process.platform !== "linux") throw new Error("Window controls are only available on Linux.");
		if (typeof rawAction !== "string") throw new Error("Invalid window action.");
		switch (rawAction) {
			case "minimize":
				mainWindow!.minimize();
				return;
			case "toggle-maximize":
				if (mainWindow!.isMaximized()) mainWindow!.unmaximize();
				else mainWindow!.maximize();
				return;
			case "close":
				mainWindow!.close();
				return;
			default:
				throw new Error("Invalid window action.");
		}
	});
	ipcMain.handle("app:open-external", async (event, rawUrl: unknown) => {
		assertTrustedRenderer(event);
		const url = requireString(rawUrl, "url", 4096);
		await openExternalUrl(url);
	});
}

function publishMaximizedState(window: BrowserWindow): void {
	if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
		window.webContents.send("window-controls:maximized-changed", window.isMaximized());
	}
}

async function loadProjectStore(): Promise<void> {
	try {
		const raw = await fs.readFile(projectStorePath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.projects)) return;
		const projects: StoredProject[] = [];
		for (const item of parsed.projects) {
			if (
				!isRecord(item) ||
				typeof item.id !== "string" ||
				typeof item.label !== "string" ||
				typeof item.rootPath !== "string" ||
				typeof item.lastOpenedAt !== "number"
			)
				continue;
			projects.push({
				id: item.id,
				label: item.label,
				rootPath: item.rootPath,
				lastOpenedAt: item.lastOpenedAt,
			});
		}
		projectStore = { version: 1, projects: projects.slice(0, MAX_STORED_PROJECTS) };
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

async function registerProjectPath(rawPath: string): Promise<StoredProject> {
	const canonicalPath = await fs.realpath(path.resolve(rawPath));
	const stats = await fs.stat(canonicalPath);
	if (!stats.isDirectory()) throw new Error("请选择一个有效的项目目录。");
	const existing = projectStore.projects.find(project => project.rootPath === canonicalPath);
	const project: StoredProject = existing
		? { ...existing, lastOpenedAt: Date.now() }
		: {
				id: randomUUID(),
				label: path.basename(canonicalPath) || canonicalPath,
				rootPath: canonicalPath,
				lastOpenedAt: Date.now(),
			};
	projectStore.projects = [
		project,
		...projectStore.projects.filter(item => item.id !== project.id).slice(0, MAX_STORED_PROJECTS - 1),
	];
	await saveProjectStore();
	return project;
}

async function saveProjectStore(): Promise<void> {
	await fs.mkdir(path.dirname(projectStorePath), { recursive: true, mode: 0o700 });
	const temporaryPath = `${projectStorePath}.${randomUUID()}.tmp`;
	await fs.writeFile(temporaryPath, `${JSON.stringify(projectStore, null, 2)}\n`, { mode: 0o600 });
	await fs.rename(temporaryPath, projectStorePath);
}

async function requireProject(idValue: unknown): Promise<StoredProject> {
	const id = requireString(idValue, "projectId", 128);
	const project = projectStore.projects.find(item => item.id === id);
	if (!project) throw new Error("项目权限已失效，请重新选择项目目录。");
	try {
		const rootStats = await fs.lstat(project.rootPath);
		if (rootStats.isSymbolicLink()) throw new Error("项目目录不能是符号链接。");
		const canonicalPath = await fs.realpath(project.rootPath);
		if (canonicalPath !== project.rootPath) throw new Error("项目目录目标已变化。");
		const stats = await fs.stat(canonicalPath);
		if (!stats.isDirectory()) throw new Error("项目目录不可用。");
		return project;
	} catch {
		throw new Error("项目目录不可用，请重新选择项目目录。");
	}
}

function publicProject(project: StoredProject): ProjectRef {
	return { id: project.id, label: project.label };
}

function normalizeRelativePath(value: unknown): string {
	if (typeof value !== "string" || value.length > 4096) {
		throw new Error("relativePath must be a string up to 4096 characters.");
	}
	const raw = value;
	if (!raw) return "";
	if (raw.includes("\0") || raw.includes("\\") || path.posix.isAbsolute(raw) || path.win32.isAbsolute(raw)) {
		throw new Error("文件路径必须是项目内的相对路径。");
	}
	const parts = raw.split("/");
	if (parts.some(part => part === "." || part === "..")) {
		throw new Error("文件路径不能跳出项目目录。");
	}
	return parts.filter(Boolean).join("/");
}

function normalizeOffset(value: unknown): number {
	if (value === undefined) return 0;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error("目录分页位置无效。");
	}
	return value;
}

function normalizeOptionalLine(value: unknown, label: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new Error(`文件链接${label}无效。`);
	}
	return value;
}

function normalizeSearchLimit(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new Error("文件搜索结果数量无效。");
	}
	return Math.min(value, 50);
}

function normalizeOptionalProjectId(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	return requireString(value, "projectId", 128);
}

function isClipboardImageMimeType(value: string): value is ClipboardImageMimeType {
	return CLIPBOARD_IMAGE_MIME_TYPES.some(type => type === value);
}

async function resolveProjectPath(project: StoredProject, relativePath: string): Promise<string> {
	let directoryPath = project.rootPath;
	for (const part of relativePath.split("/").filter(Boolean)) {
		directoryPath = path.join(directoryPath, part);
		const stats = await fs.lstat(directoryPath);
		if (stats.isSymbolicLink()) throw new Error("文件路径不能通过符号链接访问。");
		if (!stats.isDirectory()) throw new Error("所选路径不是项目内的普通目录。");
	}
	return directoryPath;
}

function isPathInside(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function parseLocalSessionOptions(value: unknown): LocalSessionOptions {
	if (!isRecord(value)) throw new Error("Local session options must be an object.");
	const options: LocalSessionOptions = {
		projectId: requireString(value.projectId, "projectId", 128),
	};
	if (value.sessionId !== undefined) options.sessionId = validateSessionId(value.sessionId);
	if (value.provider !== undefined) options.provider = requireString(value.provider, "provider", 128);
	if (value.modelId !== undefined) options.modelId = requireString(value.modelId, "modelId", 256);
	return options;
}

function validateSessionId(value: unknown): string {
	const id = requireString(value, "sessionId", 128);
	if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid session ID.");
	return id;
}

function requireLocalConnection(value: unknown): LocalConnection {
	const id = requireString(value, "connectionId", 128);
	const connection = localConnections.get(id);
	if (!connection) throw new Error("Local session connection is no longer available.");
	return connection;
}

async function startLocalConnection(project: StoredProject, args: string[]): Promise<LocalConnection> {
	const launcher = await resolveOmpLauncher();
	const child = spawn(launcher.command, [...launcher.args, ...args], {
		cwd: project.rootPath,
		env: process.env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	const connection: LocalConnection = {
		id: randomUUID(),
		child,
		projectId: project.id,
		protocolVersion: 1,
		bufferedFrames: [],
		subscribed: false,
		closed: false,
		stopRequested: false,
		writeTail: Promise.resolve(),
		stdoutDecoder: new StringDecoder("utf8"),
		stdoutBuffer: "",
	};
	localConnections.set(connection.id, connection);

	child.stdout.on("data", (chunk: Buffer) => appendLocalOutput(connection, chunk));
	child.stdout.on("end", () => {
		connection.stdoutBuffer += connection.stdoutDecoder.end();
		if (connection.stdoutBuffer.trim()) receiveLocalLine(connection, connection.stdoutBuffer);
	});
	child.stderr.on("data", () => {});
	child.stdin.on("error", error => {
		emitLocalFrame(connection, { type: "process_error", message: error.message });
	});
	child.on("error", error => {
		emitLocalFrame(connection, {
			type: "process_error",
			message: error.message,
			...("code" in error && typeof error.code === "string" ? { code: error.code } : {}),
		});
	});
	child.on("close", (exitCode, signal) => {
		if (connection.closed) return;
		connection.closed = true;
		emitLocalFrame(connection, { type: "process_exit", exitCode, signal });
		if (connection.stopRequested || connection.subscribed) localConnections.delete(connection.id);
	});
	return connection;
}

function appendLocalOutput(connection: LocalConnection, chunk: Buffer): void {
	connection.stdoutBuffer += connection.stdoutDecoder.write(chunk);
	if (
		Buffer.byteLength(connection.stdoutBuffer, "utf8") > MAX_RPC_LINE_BYTES &&
		!connection.stdoutBuffer.includes("\n")
	) {
		emitLocalFrame(connection, { type: "process_error", message: "OMP RPC frame exceeded the transport limit." });
		requestProcessStop(connection.child);
		connection.stdoutBuffer = "";
		return;
	}
	let newline: number;
	while ((newline = connection.stdoutBuffer.indexOf("\n")) >= 0) {
		const line = connection.stdoutBuffer.slice(0, newline);
		connection.stdoutBuffer = connection.stdoutBuffer.slice(newline + 1);
		if (Buffer.byteLength(line, "utf8") > MAX_RPC_LINE_BYTES) {
			emitLocalFrame(connection, { type: "process_error", message: "OMP RPC frame exceeded the transport limit." });
			requestProcessStop(connection.child);
			return;
		}
		if (line.trim()) receiveLocalLine(connection, line);
	}
}

function receiveLocalLine(connection: LocalConnection, line: string): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		emitLocalFrame(connection, { type: "process_error", message: "OMP returned invalid RPC JSON." });
		requestProcessStop(connection.child);
		return;
	}
	if (!isRecord(parsed) || typeof parsed.type !== "string") {
		emitLocalFrame(connection, { type: "process_error", message: "OMP returned an invalid RPC frame." });
		requestProcessStop(connection.child);
		return;
	}
	try {
		const frame = reassembleRpcChunk(connection, parsed);
		if (!frame) return;
		if (
			frame.type === "response" &&
			frame.command === "negotiate_protocol" &&
			frame.success &&
			isRecord(frame.data)
		) {
			if (frame.data.protocolVersion === 2) connection.protocolVersion = 2;
		}
		emitLocalFrame(connection, frame as RpcDesktopFrame);
	} catch (error) {
		emitLocalFrame(connection, {
			type: "process_error",
			message: error instanceof Error ? error.message : "OMP returned an invalid chunked RPC frame.",
		});
		requestProcessStop(connection.child);
	}
}

function reassembleRpcChunk(
	connection: LocalConnection,
	frame: Record<string, unknown>,
): Record<string, unknown> | undefined {
	if (frame.type !== "rpc_chunk") {
		if (connection.pendingChunks) throw new Error("OMP interrupted an RPC chunk sequence.");
		return frame;
	}
	const { chunkId, index, count, byteLength, data } = frame;
	if (
		typeof chunkId !== "string" ||
		!chunkId ||
		chunkId.length > 128 ||
		!isSafeInteger(index) ||
		!isSafeInteger(count) ||
		!isSafeInteger(byteLength) ||
		index < 0 ||
		count < 2 ||
		count > Math.ceil(MAX_RPC_FRAME_BYTES / RPC_CHUNK_BYTES) ||
		index >= count ||
		byteLength < MAX_RPC_LINE_BYTES ||
		byteLength > MAX_RPC_FRAME_BYTES ||
		typeof data !== "string" ||
		!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)
	)
		throw new Error("OMP sent invalid RPC chunk metadata.");
	const bytes = Buffer.from(data, "base64");
	if (bytes.toString("base64") !== data || bytes.byteLength > RPC_CHUNK_BYTES) {
		throw new Error("OMP sent invalid RPC chunk data.");
	}
	let pending = connection.pendingChunks;
	if (!pending) {
		if (index !== 0) throw new Error("OMP RPC chunk sequence did not start at zero.");
		pending = { chunkId, count, byteLength, nextIndex: 0, receivedBytes: 0, chunks: [] };
		connection.pendingChunks = pending;
	}
	if (
		pending.chunkId !== chunkId ||
		pending.count !== count ||
		pending.byteLength !== byteLength ||
		pending.nextIndex !== index
	)
		throw new Error("OMP sent an out-of-order RPC chunk.");
	pending.chunks.push(bytes);
	pending.receivedBytes += bytes.byteLength;
	pending.nextIndex++;
	if (pending.receivedBytes > pending.byteLength) throw new Error("OMP RPC chunk exceeded its declared size.");
	if (pending.nextIndex < pending.count) return undefined;
	if (pending.receivedBytes !== pending.byteLength)
		throw new Error("OMP RPC chunk size did not match its declaration.");
	connection.pendingChunks = undefined;
	const reassembled = Buffer.concat(pending.chunks, pending.byteLength).toString("utf8");
	const value: unknown = JSON.parse(reassembled);
	if (!isRecord(value) || typeof value.type !== "string") throw new Error("OMP reassembled an invalid RPC frame.");
	return value;
}

function emitLocalFrame(connection: LocalConnection, frame: RpcDesktopFrame): void {
	if (connection.subscribed) {
		mainWindow?.webContents.send("local:frame", connection.id, frame);
		return;
	}
	// Preserve all startup frames: an ask emitted before renderer subscription must
	// still be surfaced and answered once the first `onFrame` listener attaches.
	connection.bufferedFrames.push(frame);
}

function writeLocalFrame(connection: LocalConnection, frame: RpcExtensionUIResponse | RpcCommand): Promise<void> {
	const write = connection.writeTail.then(() => writeLocalFrameNow(connection, frame));
	connection.writeTail = write.catch(() => {});
	return write;
}

async function writeLocalFrameNow(
	connection: LocalConnection,
	frame: RpcExtensionUIResponse | RpcCommand,
): Promise<void> {
	if (connection.closed || !connection.child.stdin.writable) throw new Error("Local session process is not running.");
	const json = JSON.stringify(frame);
	const byteLength = Buffer.byteLength(json, "utf8");
	if (byteLength + 1 <= MAX_RPC_LINE_BYTES) {
		await writeProcessLine(connection.child, json);
		return;
	}
	if (byteLength > MAX_RPC_FRAME_BYTES) throw new Error("RPC frame exceeds the 64 MiB limit.");
	if (connection.protocolVersion !== 2) throw new Error("Large RPC frames require protocol version 2.");
	const bytes = Buffer.from(json, "utf8");
	const chunkId = randomUUID();
	const count = Math.ceil(bytes.byteLength / RPC_CHUNK_BYTES);
	for (let index = 0; index < count; index++) {
		const chunk = {
			type: "rpc_chunk",
			chunkId,
			index,
			count,
			byteLength: bytes.byteLength,
			data: bytes.subarray(index * RPC_CHUNK_BYTES, (index + 1) * RPC_CHUNK_BYTES).toString("base64"),
		};
		await writeProcessLine(connection.child, JSON.stringify(chunk));
	}
}

async function writeProcessLine(child: ChildProcessWithoutNullStreams, json: string): Promise<void> {
	const pending = Promise.withResolvers<void>();
	child.stdin.write(`${json}\n`, error => {
		if (error) pending.reject(error);
		else pending.resolve();
	});
	await pending.promise;
}

function requestProcessStop(child: ChildProcessWithoutNullStreams): void {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	const killTimer = setTimeout(() => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}, 2_000);
	killTimer.unref();
}

async function requestRemote(method: string, params: Record<string, unknown>): Promise<unknown> {
	const child = await ensureRemoteProcess();
	const id = randomUUID();
	const payload = JSON.stringify({ id, method, params });
	if (Buffer.byteLength(payload, "utf8") + 1 > MAX_REMOTE_LINE_BYTES) {
		throw new Error("Remote IPC request exceeds the 4 MiB limit.");
	}
	const deferred = Promise.withResolvers<unknown>();
	const timer = setTimeout(() => {
		remoteRequests.delete(id);
		deferred.reject(new Error("Remote request timed out."));
	}, REMOTE_REQUEST_TIMEOUT_MS);
	remoteRequests.set(id, { resolve: deferred.resolve, reject: deferred.reject, timer });
	try {
		await writeProcessLine(child, payload);
	} catch (error) {
		settleRemoteRequest(id, undefined, error instanceof Error ? error : new Error(String(error)));
	}
	return deferred.promise;
}

async function ensureRemoteProcess(): Promise<ChildProcessWithoutNullStreams> {
	if (remoteChild && remoteChild.exitCode === null && remoteChild.signalCode === null) return remoteChild;
	if (remoteStarting) return remoteStarting;
	remoteStarting = (async () => {
		const launcher = await resolveOmpLauncher();
		const child = spawn(launcher.command, [...launcher.args, "__desktop-remote"], {
			cwd: repoRoot,
			env: process.env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		remoteChild = child;
		remoteDecoder = new StringDecoder("utf8");
		remoteBuffer = "";
		child.stdout.on("data", (chunk: Buffer) => appendRemoteOutput(chunk));
		child.stdout.on("end", () => {
			remoteBuffer += remoteDecoder.end();
			if (remoteBuffer.trim()) receiveRemoteLine(remoteBuffer);
		});
		child.stderr.on("data", () => {});
		child.stdin.on("error", error => failRemoteRequests(error));
		child.on("error", error => {
			failRemoteRequests(error);
			if (remoteChild === child) remoteChild = undefined;
		});
		child.on("close", (code, signal) => {
			failRemoteRequests(new Error(`OMP Remote process exited (${code ?? signal ?? "unknown"}).`));
			if (remoteChild === child) remoteChild = undefined;
		});
		const spawned = Promise.withResolvers<void>();
		child.once("spawn", () => spawned.resolve());
		child.once("error", error => spawned.reject(error));
		await spawned.promise;
		return child;
	})();
	try {
		return await remoteStarting;
	} finally {
		remoteStarting = undefined;
	}
}

function appendRemoteOutput(chunk: Buffer): void {
	remoteBuffer += remoteDecoder.write(chunk);
	if (Buffer.byteLength(remoteBuffer, "utf8") > MAX_REMOTE_LINE_BYTES && !remoteBuffer.includes("\n")) {
		const child = remoteChild;
		if (child) requestProcessStop(child);
		failRemoteRequests(new Error("OMP Remote response exceeded the 4 MiB limit."));
		remoteBuffer = "";
		return;
	}
	let newline: number;
	while ((newline = remoteBuffer.indexOf("\n")) >= 0) {
		const line = remoteBuffer.slice(0, newline);
		remoteBuffer = remoteBuffer.slice(newline + 1);
		if (Buffer.byteLength(line, "utf8") > MAX_REMOTE_LINE_BYTES) {
			const child = remoteChild;
			if (child) requestProcessStop(child);
			failRemoteRequests(new Error("OMP Remote response exceeded the 4 MiB limit."));
			return;
		}
		if (line.trim()) receiveRemoteLine(line);
	}
}

function receiveRemoteLine(line: string): void {
	let frame: unknown;
	try {
		frame = JSON.parse(line);
	} catch {
		failRemoteRequests(new Error("OMP Remote returned invalid JSON."));
		return;
	}
	if (!isRecord(frame)) return;
	if (typeof frame.event === "string" && isRecord(frame.data)) {
		mainWindow?.webContents.send("remote:event", { event: frame.event, data: frame.data } satisfies RemoteEvent);
		return;
	}
	if (typeof frame.id !== "string" || typeof frame.ok !== "boolean") return;
	const response = frame as unknown as RemoteResponse;
	if (response.ok) settleRemoteRequest(response.id, response.result);
	else {
		const code = response.error?.code;
		const message = response.error?.message ?? "Remote request failed.";
		settleRemoteRequest(response.id, undefined, new Error(code ? `${code}: ${message}` : message));
	}
}

function settleRemoteRequest(id: string, value?: unknown, error?: Error): void {
	const pending = remoteRequests.get(id);
	if (!pending) return;
	clearTimeout(pending.timer);
	remoteRequests.delete(id);
	if (error) pending.reject(error);
	else pending.resolve(value);
}

function failRemoteRequests(error: Error): void {
	for (const id of remoteRequests.keys()) settleRemoteRequest(id, undefined, error);
}

async function resolveOmpLauncher(): Promise<{ command: string; args: string[] }> {
	const scriptPath = path.join(repoRoot, "scripts", "omp");
	try {
		await fs.access(scriptPath, fsConstants.X_OK);
		return { command: scriptPath, args: [] };
	} catch {
		// This checkout may not provide the development wrapper.
	}
	const pathCommand = await findExecutable("omp");
	if (pathCommand) return { command: pathCommand, args: [] };

	const sourceEntry = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");
	try {
		await fs.access(sourceEntry);
		const bun = await findExecutable("bun");
		if (bun) return { command: bun, args: [sourceEntry] };
	} catch {
		// Fall through to PATH launch so the process error is surfaced normally.
	}
	return { command: "omp", args: [] };
}

async function findExecutable(name: string): Promise<string | undefined> {
	const pathValue = process.env.PATH ?? "";
	const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
	for (const directory of pathValue.split(path.delimiter)) {
		if (!directory) continue;
		for (const extension of extensions) {
			const candidate = path.join(directory, `${name}${extension}`);
			try {
				await fs.access(candidate, process.platform === "win32" ? undefined : fsConstants.X_OK);
				return candidate;
			} catch {
				// Continue through PATH.
			}
		}
	}
	return undefined;
}

function assertTrustedRenderer(event: Electron.IpcMainInvokeEvent): void {
	if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Untrusted renderer.");
}

async function openExternalUrl(value: string): Promise<void> {
	const url = new URL(value);
	if (!isWebUrl(url.href) || url.username || url.password) throw new Error("Only safe HTTP(S) links can be opened.");
	await shell.openExternal(url.href);
}

function isWebUrl(value: string): boolean {
	try {
		const protocol = new URL(value).protocol;
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

function isRendererEntry(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "file:" && path.resolve(fileURLToPath(url)) === path.resolve(rendererEntry);
	} catch {
		return false;
	}
}

function isRendererAsset(value: string): boolean {
	try {
		const url = new URL(value);
		if (url.protocol !== "file:") return false;
		return isPathInside(path.dirname(rendererEntry), path.resolve(fileURLToPath(url)));
	} catch {
		return false;
	}
}

function stopAllProcesses(): void {
	for (const connection of localConnections.values()) {
		if (!connection.closed) requestProcessStop(connection.child);
	}
	if (remoteChild) requestProcessStop(remoteChild);
	failRemoteRequests(new Error("OMP Desktop is quitting."));
}

async function finishProcessShutdown(): Promise<void> {
	const children = [
		...new Set([
			...Array.from(localConnections.values(), connection => connection.child),
			...(remoteChild ? [remoteChild] : []),
		]),
	];
	await Promise.all(children.map(child => waitForProcessClose(child, 1_500)));
	for (const child of children) {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}
	await Promise.all(children.map(child => waitForProcessClose(child, 500)));
	quitAllowed = true;
	app.quit();
}

function waitForProcessClose(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	const closed = Promise.withResolvers<void>();
	const timeout = setTimeout(closed.resolve, timeoutMs);
	child.once("close", () => closed.resolve());
	return closed.promise.finally(() => clearTimeout(timeout));
}

function requireString(value: unknown, name: string, maxLength: number): string {
	if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
		throw new Error(`${name} must be a non-empty string up to ${maxLength} characters.`);
	}
	return value;
}

function isSafeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnoent(error: unknown): boolean {
	return isRecord(error) && error.code === "ENOENT";
}

function getExplicitProjectPath(args: readonly string[], workingDirectory = process.cwd()): string | undefined {
	const flagIndex = args.indexOf("--omp-project-dir");
	if (flagIndex === -1) return undefined;
	if (args.lastIndexOf("--omp-project-dir") !== flagIndex) {
		throw new Error("只能指定一个 --omp-project-dir。");
	}
	const value = args[flagIndex + 1];
	if (!value || value.startsWith("--")) throw new Error("--omp-project-dir 需要一个目录路径。");
	return path.resolve(workingDirectory, value);
}
