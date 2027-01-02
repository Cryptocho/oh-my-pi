import type { RemoteReportReply, RemoteReportRequest } from "./report-provider";
import type { TodoStatus } from "../tools/details/todo";

/** OMP Remote v1 payloads used by the desktop session controller. */
export interface RemoteActor {
	connectionId: string;
	identityId: string;
	deviceId: string;
	name: string;
}

export interface RemoteInstanceStatus {
	sessionId: string;
	project: string;
	title: string;
	state: "working" | "waiting" | "idle";
	model?: string;
	effort?: string;
	elapsedMs?: number;
	contextUsed?: number;
	contextLimit?: number;
	tokenRate?: number;
	subagentCount?: number;
	gitBranch?: string;
	/** CLI status-line change counts. */
	gitStatus?: { staged: number; unstaged: number; untracked: number } | null;
	/** ModelDial current-window anomaly rate (0–1); full-power rate is its complement. */
	modelDialRate?: number;
	inputTokens?: number;
	outputTokens?: number;
	cacheRead?: number;
	cacheWrite?: number;
	/** Inclusive session token total, including the descendant tree. */
	sessionTokens?: number;
	/** Child portion of `sessionTokens`, including cache reads and writes. */
	subagentTokens?: number;
	/** Session-wide equivalent API cost in USD, including subagents. */
	sessionCost?: number;
	cost?: number;
	timeSpentMs?: number;
}

export interface RemoteGrant {
	grantId: string;
	deviceId: string;
	name: string;
	expiresAt?: number;
	/** Only present when access was granted by the owner's open-session setting. */
	source?: "open";
}

export type RemoteRights =
	| { mode: "owner"; grant?: RemoteGrant }
	| { mode: "read" }
	| { mode: "control"; grant: RemoteGrant };

export interface RemoteBlock {
	blockId: string;
	kind: "user" | "assistant" | "tool" | "diff" | "system";
	text: string;
	title?: string;
	intent?: string;
	summary?: string;
	state?: "running" | "done" | "error" | "timeout";
	attachments?: { attachmentId: string; mime: string; size: number; name?: string }[];
	/** Username of the sender of this user-input block only. */
	sender?: string;
	/** Stable identity ID of the sender of this user-input block only. */
	senderIdentityId?: string;
	/** Exact user-authored text suitable for restoring into a composer. */
	editableText?: string;
	/** Full UTF-8 byte length when `text` is sent as a bounded prefix. */
	textBytes?: number;
	/** Full UTF-8 byte length when `editableText` is sent as a bounded prefix. */
	editableTextBytes?: number;
	/** True when the attachment list exceeds the bounded wire projection. */
	attachmentsTruncated?: boolean;
}

export interface RemoteAsk {
	askId: string;
	title?: string;
	questions: {
		id: string;
		label: string;
		kind: "text" | "single" | "multiple";
		choices?: { value: string; label: string }[];
		default?: string | string[];
		required?: boolean;
		allowOther?: boolean;
		inputType?: "text" | "search" | "tel" | "email" | "url" | "number" | "range";
		placeholder?: string;
		multiline?: boolean;
		min?: number;
		max?: number;
		minLength?: number;
		maxLength?: number;
		pattern?: string;
	}[];
	unsupported?: boolean;
}

export interface RemoteAgent {
	id: string;
	/** Legacy role-like label; keep for older mobile peers. */
	title: string;
	status: "running" | "idle" | "parked" | "aborted";
	activity?: string;
	result?: string;
	/** Unique child name; the role-like label remains in `title`. */
	name?: string;
	role?: string;
	model?: string;
	effort?: string;
	/** Live tool name and its `i` intent only; never tool arguments. */
	tool?: string;
	intent?: string;
}

export interface RemoteTodo {
	id: string;
	text: string;
	status: TodoStatus;
	phase?: string;
}

export interface RemoteGoal {
	text: string;
	status: string;
	tokensUsed?: number;
	tokenBudget?: number;
	timeUsedSeconds?: number;
}

export interface RemoteTransientEvent {
	id: string;
	kind: "irc";
	direction: "incoming" | "relay";
	text: string;
	originLabel: string;
	recipientLabel: string;
	createdAt: number;
	expiresAt: number;
}

export interface RemoteRewindPoint {
	blockId: string;
	pointId: string;
	preview: string;
	targetKind: "user" | "assistant" | "tool" | "system";
	contentKinds?: ("text" | "image" | "code" | "diff")[];
	navigable: boolean;
	reason?: string;
}

export interface RemoteRewindTreeNode {
	pointId: string;
	parentPointId?: string;
	label?: string;
	preview: string;
	targetKind: RemoteRewindPoint["targetKind"];
	contentKinds?: RemoteRewindPoint["contentKinds"];
	navigable: boolean;
	reason?: string;
}

export interface RemoteRewindTreePage {
	nodes: RemoteRewindTreeNode[];
	before?: string;
}

export interface RemoteBtwTurn {
	question: string;
	answer: string;
	status: "running" | "complete" | "cancelled" | "error" | "interrupted";
	error?: string;
}

export interface RemoteBtwTopic {
	topicId: string;
	title?: string;
	status: RemoteBtwTurn["status"];
	turns: RemoteBtwTurn[];
}

export interface RemoteOperation {
	operationId: string;
	kind: "btw" | "compact" | "rewind";
	state: "running" | "complete" | "failed" | "cancelled";
	actor?: { name: string };
	message?: string;
	code?: string;
	result?: {
		topicId?: string;
		blockId?: string;
		pointId?: string;
		restoredTo?: "desktop_composer";
		tree?: RemoteRewindTreePage;
	};
}

export interface RemoteControlRequest {
	requestId: string;
	deviceId: string;
	name: string;
	action: string;
	expiresAt: number;
}

export interface RemoteQuotaResetOption {
	selectionId?: string;
	provider: string;
	providerLabel: string;
	label: string;
	availableCount: number;
	redeemableCount: number;
	active: boolean;
	expiresAt?: number;
	error?: string;
	unavailableReason?: string;
}

export type RemoteQuotaResetRequest =
	| {
			type: "quota_reset";
			id: string;
			computerId: string;
			instanceId: string;
			action: "list";
	  }
	| {
			type: "quota_reset";
			id: string;
			computerId: string;
			instanceId: string;
			action: "redeem";
			selectionId: string;
	  };

export type RemoteQuotaResetReply =
	| {
			type: "quota_reset";
			id: string;
			instanceId: string;
			action: "list";
			options: RemoteQuotaResetOption[];
	  }
	| {
			type: "quota_reset";
			id: string;
			instanceId: string;
			action: "redeem";
			ok: boolean;
			code: string;
	  };

export interface RemoteSessionProjection {
	blocks: RemoteBlock[];
	before?: string;
	branchRevision?: number;
	queuedMessages?: RemoteQueuedMessages;
	imagineModeEnabled?: boolean;
	canCloseInstance?: boolean;
	promptPreset?: string;
	promptPresets?: string[];
	ask?: RemoteAsk;
	agents: RemoteAgent[];
	todos: RemoteTodo[];
	goal?: RemoteGoal;
	models?: string[];
	efforts?: string[];
	rewindPoints?: RemoteRewindPoint[];
	btwTopics?: RemoteBtwTopic[];
	operations?: RemoteOperation[];
	compactModes?: string[];
	branchSummaryEnabled?: boolean;
	transients?: RemoteTransientEvent[];
	fastModeActive?: boolean;
	globalFastModeEnabled?: boolean;
}

/** Owner-only resume-picker metadata; deliberately contains no filesystem path. */
export interface RemoteResumeSession {
	id: string;
	modifiedAt: number;
	title: string;
	preview: string;
}

export interface RemoteProjectFileEntry {
	name: string;
	directory: boolean;
}

export interface RemoteProjectFilesResult {
	path: string;
	entries: RemoteProjectFileEntry[];
	nextCursor?: string;
}

/** Displayable user messages that have not yet appeared in the transcript. */
export interface RemoteQueuedMessages {
	steering: string[];
	followUp: string[];
	liveSteered: number;
}

export type RemoteGoalAction =
	| { kind: "goal"; op: "set"; objective: string }
	| { kind: "goal"; op: "pause" | "resume" }
	| { kind: "goal"; op: "drop"; confirmed: true };

export type RemoteAction =
	| {
			kind: "send" | "steer" | "queue";
			text: string;
			images?: { transferId: string }[];
			files?: { transferId: string }[];
	  }
	| { kind: "interrupt" }
	| { kind: "new_session" }
	| { kind: "close_instance" }
	| { kind: "prompt_preset"; preset: string }
	| { kind: "ask"; askId: string; answers: Record<string, string | string[]> }
	| { kind: "model"; model: string }
	| { kind: "effort"; effort: string }
	| RemoteGoalAction
	| { kind: "set_imagine"; enabled: boolean }
	| { kind: "global_fast"; enabled?: boolean }
	| { kind: "btw"; operation: "history" }
	| {
			kind: "btw";
			operation: "ask" | "follow_up";
			operationId: string;
			question: string;
			topicId?: string;
			images?: { transferId: string }[];
	  }
	| { kind: "btw"; operation: "cancel"; operationId: string; topicId: string }
	| { kind: "compact"; operationId: string; mode?: string; focus?: string }
	| {
			kind: "rewind";
			operation: "tree";
			operationId: string;
			before?: string;
	  }
	| {
			kind: "rewind";
			operation: "select";
			operationId: string;
			pointId: string;
			blockId?: string;
			confirmed: true;
			summarize?: boolean;
	  };

export interface RemoteImage {
	mime: string;
	bytes: Uint8Array;
}

export interface RemoteFile {
	mime: string;
	name: string;
	bytes: Uint8Array;
}

export type RemoteSessionAction =
	| { kind: "send" | "steer" | "queue"; text: string; images?: RemoteImage[]; files?: RemoteFile[] }
	| { kind: "interrupt" }
	| { kind: "new_session" }
	| { kind: "prompt_preset"; preset: string }
	| { kind: "ask"; askId: string; answers: Record<string, string | string[]> }
	| { kind: "model"; model: string }
	| { kind: "effort"; effort: string }
	| RemoteGoalAction
	| { kind: "set_imagine"; enabled: boolean }
	| { kind: "global_fast"; enabled?: boolean }
	| { kind: "btw"; operation: "history" }
	| {
			kind: "btw";
			operation: "ask" | "follow_up";
			operationId: string;
			question: string;
			topicId?: string;
			images?: RemoteImage[];
	  }
	| { kind: "btw"; operation: "cancel"; operationId: string; topicId: string }
	| { kind: "compact"; operationId: string; mode?: string; focus?: string }
	| { kind: "rewind"; operation: "tree"; operationId: string; before?: string }
	| {
			kind: "rewind";
			operation: "select";
			operationId: string;
			pointId: string;
			blockId?: string;
			confirmed: true;
			summarize?: boolean;
	  };

export type RemoteRequest =
	| RemoteReportRequest
	| RemoteQuotaResetRequest
	| { type: "subscribe"; id: string; sessionId: string; afterSeq?: number; recoverActionIds?: string[] }
	| { type: "unsubscribe"; sessionId?: string }
	| { type: "history"; id: string; sessionId: string; before?: string; limit?: number }
	| {
			type: "block_text";
			id: string;
			sessionId: string;
			blockId: string;
			field: "text" | "editableText";
			offset: number;
			limit: number;
			branchRevision?: number;
	  }
	| { type: "attachment"; id: string; sessionId: string; attachmentId: string; offset: number }
	| { type: "file_download"; id: string; sessionId: string; path: string; offset: number }
	| { type: "project_files"; id: string; sessionId: string; path: string; cursor?: string }
	| { type: "resume_sessions"; id: string; sessionId: string; cursor?: string }
	| { type: "resume_session"; id: string; sessionId: string; targetSessionId: string }
	| { type: "image_begin"; id: string; sessionId: string; mime: string; size: number; name?: string }
	| { type: "image_chunk"; id: string; sessionId: string; transferId: string; offset: number; data: string }
	| { type: "image_cancel"; id: string; sessionId: string; transferId: string }
	| { type: "file_begin"; id: string; sessionId: string; mime: string; name: string; size: number }
	| { type: "file_chunk"; id: string; sessionId: string; transferId: string; offset: number; data: string }
	| { type: "file_cancel"; id: string; sessionId: string; transferId: string }
	| { type: "control_request"; id: string; sessionId: string; action: string }
	| { type: "control_open"; id: string; sessionId: string; open: boolean }
	| {
			type: "control_decide";
			id: string;
			sessionId: string;
			requestId: string;
			decision: "allow_10m" | "allow_session" | "deny";
	  }
	| { type: "control_revoke"; id: string; sessionId: string; grantId: string }
	| { type: "action"; id: string; sessionId: string; action: RemoteAction };

export type RemoteSessionResponse =
	| RemoteReportReply
	| RemoteQuotaResetReply
	| { type: "ack"; id: string; accepted: boolean; code?: string; message?: string }
	| { type: "error"; id?: string; code: string; message: string }
	| {
			type: "snapshot";
			sessionId: string;
			seq: number;
			blocks: RemoteBlock[];
			before?: string;
			branchRevision?: number;
			queuedMessages?: RemoteQueuedMessages;
			imagineModeEnabled?: boolean;
			canCloseInstance?: boolean;
			promptPreset?: string;
			promptPresets?: string[];
			rights: RemoteRights;
			status: RemoteInstanceStatus;
			ask?: RemoteAsk;
			controlOpen?: boolean;
			agents: RemoteAgent[];
			todos: RemoteTodo[];
			goal?: RemoteGoal;
			models?: string[];
			efforts?: string[];
			rewindPoints?: RemoteRewindPoint[];
			btwTopics?: RemoteBtwTopic[];
			operations?: RemoteOperation[];
			compactModes?: string[];
			branchSummaryEnabled?: boolean;
			fastModeActive?: boolean;
			globalFastModeEnabled?: boolean;
			transients?: RemoteTransientEvent[];
			controlRequests?: RemoteControlRequest[];
	  }
	| {
			type: "subscribed";
			id: string;
			sessionId: string;
			seq: number;
			rights: RemoteRights;
			recoveringActionIds?: string[];
	  }
	| {
			type: "history";
			id: string;
			sessionId: string;
			blocks: RemoteBlock[];
			rewindPoints?: RemoteRewindPoint[];
			before?: string;
			branchRevision?: number;
	  }
	| {
			type: "block_text";
			id: string;
			sessionId: string;
			blockId: string;
			field: "text" | "editableText";
			offset: number;
			totalBytes: number;
			text: string;
	  }
	| {
			type: "attachment_chunk";
			id: string;
			sessionId: string;
			attachmentId: string;
			mime: string;
			size: number;
			offset: number;
			data: string;
	  }
	| {
			type: "file_download_chunk";
			id: string;
			sessionId: string;
			path: string;
			name: string;
			mime: string;
			size: number;
			version: string;
			offset: number;
			data: string;
	  }
	| ({ type: "project_files_result"; id: string; sessionId: string } & RemoteProjectFilesResult)
	| {
			type: "resume_sessions";
			id: string;
			sessionId: string;
			sessions: RemoteResumeSession[];
			nextCursor?: string;
	  }
	| { type: "image_upload"; id: string; sessionId: string; transferId: string; nextOffset: number }
	| { type: "file_upload"; id: string; sessionId: string; transferId: string; nextOffset: number }
	| {
			type: "delta";
			sessionId: string;
			seq: number;
			before?: string;
			blocks?: RemoteBlock[];
			remove?: string[];
			status?: RemoteInstanceStatus;
			ask?: RemoteAsk | null;
			agents?: RemoteAgent[];
			todos?: RemoteTodo[];
			goal?: RemoteGoal | null;
			models?: string[];
			efforts?: string[];
			rewindPoints?: RemoteRewindPoint[];
			btwTopics?: RemoteBtwTopic[];
			operations?: RemoteOperation[];
			compactModes?: string[];
			branchSummaryEnabled?: boolean;
			queuedMessages?: RemoteQueuedMessages;
			imagineModeEnabled?: boolean;
			canCloseInstance?: boolean;
			promptPreset?: string;
			promptPresets?: string[];
			fastModeActive?: boolean;
			globalFastModeEnabled?: boolean;
			transients?: RemoteTransientEvent[];
			removeTransients?: string[];
	  }
	| { type: "rights"; sessionId: string; rights: RemoteRights }
	| { type: "control_state"; sessionId: string; open: boolean }
	| { type: "control_request"; sessionId: string; request: RemoteControlRequest }
	| {
			type: "control_decision";
			sessionId: string;
			requestId: string;
			decision: "allow_10m" | "allow_session" | "deny" | "expired";
	  };

export type RemoteDesktopFrame =
	| { v: 1; type: "register"; id: string; instanceId: string; status: RemoteInstanceStatus }
	| { v: 1; type: "status"; status: RemoteInstanceStatus }
	| { v: 1; type: "deliver"; to: string; payload: RemoteSessionResponse }
	| {
			v: 1;
			type: "notify";
			kind: "complete" | "ask" | "control_request" | "control_decision";
			sessionId: string;
			recipient: "all" | "owner" | "device";
			deviceId?: string;
			requestId?: string;
	  };

export interface RemoteControlRequestNotice {
	request: RemoteControlRequest;
	actor: RemoteActor;
}

export interface RemoteLocalFileChunk {
	name: string;
	mime: string;
	size: number;
	version: string;
	bytes: Uint8Array;
}

/** Projection and action boundary around a live OMP session. */
export interface RemoteDesktopHost {
	getSessionId(): string | undefined;
	getStatus(): RemoteInstanceStatus;
	getBranchRevision?(): number | undefined;
	getAskId?(): string | undefined;
	getSnapshot(): RemoteSessionProjection;
	getPrivateSnapshot?(actor: RemoteActor): Partial<Pick<RemoteSessionProjection, "btwTopics" | "operations">>;
	getHistory?(
		before: string | undefined,
		limit: number,
		actor?: RemoteActor,
	): Promise<{
		blocks: RemoteBlock[];
		before?: string;
		rewindPoints?: RemoteRewindPoint[];
		branchRevision?: number;
		stale?: boolean;
	}>;
	getBlockText?(blockId: string, field: "text" | "editableText"): string | undefined;
	getAttachment?(
		attachmentId: string,
		offset: number,
		length: number,
	): Promise<{ mime: string; size: number; bytes: Uint8Array } | undefined>;
	getLocalFile?(filePath: string, offset: number, length: number): Promise<RemoteLocalFileChunk | undefined>;
	getProjectFiles?(
		path: string,
		cursor: string | undefined,
		authorization: RemoteActionAuthorization,
	): Promise<RemoteProjectFilesResult | undefined>;
	listResumeSessions?(sessionId: string): Promise<RemoteResumeSession[] | undefined>;
	resumeSession?(sessionId: string, targetSessionId: string): Promise<boolean>;
	subscribe(listener: () => void): () => void;
	applyAction(
		action: RemoteSessionAction,
		actor: RemoteActor,
		authorization?: RemoteActionAuthorization,
		onAccepted?: () => void,
	): Promise<void>;
	listQuotaResetOptions?(actor: RemoteActor): Promise<RemoteQuotaResetOption[]>;
	redeemQuotaReset?(actor: RemoteActor, selectionId: string): Promise<{ ok: boolean; code: string }>;
	createSession(actor: RemoteActor, authorization?: RemoteActionAuthorization): Promise<string | undefined>;
	requestCloseInstance?(): Promise<void> | false;
	onControlRequest?(notice: RemoteControlRequestNotice): void;
	onControlStateChanged?(requests: readonly RemoteControlRequest[], grants: readonly RemoteGrant[]): void;
	onControlOpenChanged?(sessionId: string, open: boolean): void;
}

/** Local-only authorization lease, rechecked while a remote input is being queued. */
export interface RemoteActionAuthorization {
	isOwner?: boolean;
	isAuthorized(): boolean;
	onRevoke(cancel: () => void): () => void;
}
