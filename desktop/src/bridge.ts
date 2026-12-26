import type {
	RpcBtwDeltaFrame,
	RpcBtwRecordFrame,
	RpcCommand,
	RpcControlOpenStateFrame,
	RpcControlRequestsUpdateFrame,
	RpcDictationFrame,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcHostToolResult,
	RpcHostToolUpdate,
	RpcHostUriCancelRequest,
	RpcHostUriRequest,
	RpcHostUriResult,
	RpcLiveFrame,
	RpcPromptResultFrame,
	RpcProjectedSessionEventFrame,
	RpcReadyFrame,
	RpcResponse,
	RpcSessionSettledFrame,
	RpcAvailableCommandsUpdateFrame,
	RpcSubagentFrame,
} from "../../packages/coding-agent/src/modes/rpc/rpc-types";

export interface ProjectRef {
	id: string;
	label: string;
}

export interface ProjectFileEntry {
	name: string;
	relativePath: string;
	kind: "file" | "directory";
	sizeBytes: number | null;
}

export interface ProjectFilePage {
	entries: ProjectFileEntry[];
	nextOffset: number | null;
}

export interface ProjectFilePreview {
	name: string;
	content: string;
	truncated: boolean;
	sizeBytes: number;
	startLine?: number;
	targetLine?: number;
}

export interface ProjectFileTarget {
	projectId: string;
	relativePath: string;
	line?: number;
	column?: number;
	endLine?: number;
}

export interface ProjectFileSearchResult {
	name: string;
	relativePath: string;
	kind: "file" | "directory";
}

export interface ProjectFileSearchPage {
	results: ProjectFileSearchResult[];
	truncated: boolean;
}

export type ImportedDesktopFile =
	| {
			kind: "reference";
			target: ProjectFileTarget;
			name: string;
			sizeBytes: number;
	  }
	| {
			kind: "text";
			name: string;
			content: string;
			sizeBytes: number;
	  }
	| {
			kind: "image";
			name: string;
			mimeType: string;
			bytes: Uint8Array;
			sizeBytes: number;
	  };

export type RpcHostFrame =
	| RpcHostToolResult
	| RpcHostToolUpdate
	| RpcHostUriResult
	| RpcExtensionUIResponse;

export type RpcDesktopFrame =
	| RpcReadyFrame
	| RpcResponse
	| RpcProjectedSessionEventFrame
	| RpcSubagentFrame
	| RpcExtensionUIRequest
	| RpcHostToolCallRequest
	| RpcHostToolCancelRequest
	| RpcHostUriRequest
	| RpcHostUriCancelRequest
	| RpcPromptResultFrame
	| RpcSessionSettledFrame
	| RpcLiveFrame
	| RpcDictationFrame
	| RpcBtwDeltaFrame
	| RpcBtwRecordFrame
	| RpcControlOpenStateFrame
	| RpcControlRequestsUpdateFrame
	| RpcAvailableCommandsUpdateFrame
	| { type: "command_output"; text: string }
	| { type: "process_error"; message: string; code?: string }
	| { type: "process_exit"; exitCode: number | null; signal: string | null };

export interface LocalSessionOptions {
	projectId: string;
	sessionId?: string;
	provider?: string;
	modelId?: string;
}

export interface LocalBridge {
	start(options: LocalSessionOptions): Promise<{ connectionId: string }>;
	send(connectionId: string, frame: RpcCommand | RpcHostFrame): Promise<void>;
	onFrame(connectionId: string, handler: (frame: RpcDesktopFrame) => void): () => void;
	stop(connectionId: string): Promise<void>;
}

export interface RemoteBridge {
	request(method: string, params?: Record<string, unknown>): Promise<unknown>;
	onEvent(handler: (event: { event: string; data: Record<string, unknown> }) => void): () => void;
}

export interface DesktopAppBridge {
	version(): Promise<string>;
	quit(): Promise<void>;
	openExternal(url: string): Promise<void>;
}

export interface WindowControlsBridge {
	isMaximized(): Promise<boolean>;
	onMaximizedChange(handler: (maximized: boolean) => void): () => void;
	minimize(): Promise<void>;
	toggleMaximize(): Promise<void>;
	close(): Promise<void>;
}

export interface ProjectBridge {
	choose(): Promise<ProjectRef | null>;
	list(): Promise<ProjectRef[]>;
	getLaunchProject(): Promise<ProjectRef | null>;
	onLaunchRequested(handler: (project: ProjectRef) => void): () => void;
	resolveTarget(
		projectId: string,
		path: string,
		line?: number,
		column?: number,
		endLine?: number,
	): Promise<ProjectFileTarget>;
	searchFiles(projectId: string, query: string, limit?: number): Promise<ProjectFileSearchPage>;
	chooseFiles(projectId?: string): Promise<ImportedDesktopFile[]>;
	importDropped(projectId: string | undefined, files: File[]): Promise<ImportedDesktopFile[]>;
	importClipboardImage(projectId?: string): Promise<ImportedDesktopFile | null>;
	listFiles(projectId: string, relativePath: string, offset?: number): Promise<ProjectFilePage>;
	readFile(projectId: string, relativePath: string, line?: number): Promise<ProjectFilePreview>;
}

export interface DesktopBridge {
	projects: ProjectBridge;
	local: LocalBridge;
	remote: RemoteBridge;
	app: DesktopAppBridge;
	windowControls?: WindowControlsBridge | null;
}

declare global {
	interface Window {
		omp: DesktopBridge;
	}
}

export const desktopBridge: DesktopBridge = window.omp;
