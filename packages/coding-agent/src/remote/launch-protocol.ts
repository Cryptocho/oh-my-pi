/** Sessionless OMP Remote launcher frames. */
export interface RemoteLaunchActor {
	connectionId: string;
	identityId: string;
	deviceId: string;
	name: string;
}

export interface RemoteLaunchProject {
	projectId: string;
	label: string;
}

export interface RemoteLaunchProjectOptions extends RemoteLaunchProject {
	models: readonly string[];
	effortsByModel: Readonly<Record<string, readonly string[]>>;
}

export interface RemoteLaunchTrustedProject extends RemoteLaunchProjectOptions {
	directory: string;
	identity: { dev: number; ino: number };
}

export interface RemoteLaunchRegistration {
	directoryMode: "owner" | "restricted";
	projects: RemoteLaunchProjectOptions[];
}

export type RemoteLaunchResultState = "started" | "denied" | "expired" | "cancelled" | "rejected";

export interface RemoteLaunchDirectoryRequestPayload {
	type: "launch_directory_request";
	id: string;
	computerId: string;
	action: "list" | "mkdir" | "select";
	path?: string;
	name?: string;
	offset?: number;
	expiresAt: number;
}

export interface RemoteLaunchDirectoryEntry {
	name: string;
	path: string;
	isDirectory: true;
}

export interface RemoteLaunchCheckRequest {
	type: "launch_check";
	id: string;
	requestId: string;
}

export interface RemoteLaunchRequestPayload {
	type: "launch_request";
	id: string;
	computerId: string;
	projectId?: string;
	directoryId?: string;
	expiresAt: number;
	model?: string;
	effort?: string;
}

export interface RemoteLaunchDecisionPayload {
	type: "launch_decide";
	id: string;
	requestId: string;
	decision: "allow" | "deny";
}

export type RemoteLaunchDesktopFrame =
	| ({ v: 1; type: "launch_register"; id: string } & RemoteLaunchRegistration)
	| {
			v: 1;
			type: "launch_directory_result";
			requestId: string;
			computerId: string;
			action: RemoteLaunchDirectoryRequestPayload["action"];
			state: "ok" | "rejected" | "expired";
			path?: string;
			entries?: RemoteLaunchDirectoryEntry[];
			offset?: number;
			hasMore?: boolean;
			startingDirectories?: string[];
			directoryId?: string;
			models?: string[];
			effortsByModel?: Record<string, string[]>;
			message?: string;
	  }
	| {
			v: 1;
			type: "launch_notify";
			requestId: string;
			recipient: "owner";
			projectId: string;
			model?: string;
			effort?: string;
			expiresAt: number;
	  }
	| {
			v: 1;
			type: "launch_result";
			requestId: string;
			state: "started";
			projectId?: string;
			directoryId?: string;
			sessionId: string;
			instanceId: string;
			model?: string;
			effort?: string;
			message?: string;
	  }
	| {
			v: 1;
			type: "launch_result";
			requestId: string;
			state: Exclude<RemoteLaunchResultState, "started">;
			projectId?: string;
			directoryId?: string;
			model?: string;
			effort?: string;
			message?: string;
	  };

export type RemoteLaunchRelayFrame =
	| { v: 1; type: "launch_request"; from: RemoteLaunchActor; payload: RemoteLaunchRequestPayload }
	| {
			v: 1;
			type: "launch_directory_request";
			from: RemoteLaunchActor;
			payload: RemoteLaunchDirectoryRequestPayload;
	  }
	| { v: 1; type: "launch_decide"; from: RemoteLaunchActor; payload: RemoteLaunchDecisionPayload };

export interface RemoteLaunchManagedInstance {
	readonly instanceId: string;
	/** The instance ID committed to the Remote relay for this session. */
	readonly remoteInstanceId: string;
	readonly sessionId: string;
	waitUntilRegistered(): Promise<void>;
}

export interface RemoteLaunchCreateOptions {
	projectDir: string;
	projectIdentity: { dev: number; ino: number };
	model?: string;
	effort?: string;
	ownerRequestId: string;
	signal?: AbortSignal;
}

export type RemoteLaunchCreateManagedInstance = (
	options: RemoteLaunchCreateOptions,
) => Promise<RemoteLaunchManagedInstance>;

/** An in-process authorization lease granted by the local polkit action. */
export interface RemoteLaunchAuthorization {
	isActive(): boolean;
}

export interface RemoteLaunchRuntimeOptions {
	agentDir: string;
	projects: RemoteLaunchTrustedProject[];
	directoryMode: "owner" | "restricted";
	startingDirectories?: RemoteLaunchTrustedProject[];
	initialDirectory: string;
	resolveDirectoryOptions: (
		project: RemoteLaunchTrustedProject,
	) => Promise<Pick<RemoteLaunchTrustedProject, "models" | "effortsByModel">>;
	authorization: RemoteLaunchAuthorization;
	createManagedInstance: RemoteLaunchCreateManagedInstance;
	onStatus?: (message: string) => void;
}
