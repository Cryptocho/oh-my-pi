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
}

export interface RemoteGrant {
	grantId: string;
	deviceId: string;
	name: string;
	expiresAt?: number;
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
	state?: "running" | "done" | "error";
	attachments?: { attachmentId: string; mime: string; size: number; name?: string }[];
	sender?: string;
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
	title: string;
	status: string;
	result?: string;
}

export interface RemoteTodo {
	id: string;
	text: string;
	status: string;
}

export interface RemoteGoal {
	text: string;
	status: string;
}

export interface RemoteControlRequest {
	requestId: string;
	deviceId: string;
	name: string;
	action: string;
	expiresAt: number;
}

export interface RemoteSessionProjection {
	blocks: RemoteBlock[];
	before?: string;
	ask?: RemoteAsk;
	agents: RemoteAgent[];
	todos: RemoteTodo[];
	goal?: RemoteGoal;
	models?: string[];
	efforts?: string[];
}

export type RemoteAction =
	| { kind: "send" | "steer" | "queue"; text: string; images?: { transferId: string }[] }
	| { kind: "interrupt" }
	| { kind: "new_session" }
	| { kind: "ask"; askId: string; answers: Record<string, string | string[]> }
	| { kind: "model"; model: string }
	| { kind: "effort"; effort: string };

export interface RemoteImage {
	mime: string;
	bytes: Uint8Array;
}

export type RemoteSessionAction =
	| { kind: "send" | "steer" | "queue"; text: string; images?: RemoteImage[] }
	| { kind: "interrupt" }
	| { kind: "new_session" }
	| { kind: "ask"; askId: string; answers: Record<string, string | string[]> }
	| { kind: "model"; model: string }
	| { kind: "effort"; effort: string };

export type RemoteRequest =
	| { type: "subscribe"; id: string; sessionId: string; afterSeq?: number }
	| { type: "unsubscribe"; sessionId?: string }
	| { type: "history"; id: string; sessionId: string; before?: string; limit?: number }
	| { type: "attachment"; id: string; sessionId: string; attachmentId: string; offset: number }
	| { type: "image_begin"; id: string; sessionId: string; mime: string; size: number; name?: string }
	| { type: "image_chunk"; id: string; sessionId: string; transferId: string; offset: number; data: string }
	| { type: "image_cancel"; id: string; sessionId: string; transferId: string }
	| { type: "control_request"; id: string; sessionId: string; action: string }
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
	| { type: "ack"; id: string; accepted: boolean; code?: string; message?: string }
	| { type: "error"; id?: string; code: string; message: string }
	| {
			type: "snapshot";
			sessionId: string;
			seq: number;
			blocks: RemoteBlock[];
			before?: string;
			rights: RemoteRights;
			status: RemoteInstanceStatus;
			ask?: RemoteAsk;
			agents: RemoteAgent[];
			todos: RemoteTodo[];
			goal?: RemoteGoal;
			models?: string[];
			efforts?: string[];
			controlRequests?: RemoteControlRequest[];
	  }
	| {
			type: "subscribed";
			id: string;
			sessionId: string;
			seq: number;
			rights: RemoteRights;
	  }
	| {
			type: "history";
			id: string;
			sessionId: string;
			blocks: RemoteBlock[];
			before?: string;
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
	| { type: "image_upload"; id: string; sessionId: string; transferId: string; nextOffset: number }
	| {
			type: "delta";
			sessionId: string;
			seq: number;
			blocks?: RemoteBlock[];
			remove?: string[];
			status?: RemoteInstanceStatus;
			ask?: RemoteAsk | null;
			agents?: RemoteAgent[];
			todos?: RemoteTodo[];
			goal?: RemoteGoal | null;
	  }
	| { type: "rights"; sessionId: string; rights: RemoteRights }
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

/** Projection and action boundary around a live OMP session. */
export interface RemoteDesktopHost {
	getSessionId(): string | undefined;
	getStatus(): RemoteInstanceStatus;
	getSnapshot(): RemoteSessionProjection;
	getHistory?(before: string | undefined, limit: number): Promise<{ blocks: RemoteBlock[]; before?: string }>;
	getAttachment?(
		attachmentId: string,
		offset: number,
		length: number,
	): Promise<{ mime: string; size: number; bytes: Uint8Array } | undefined>;
	subscribe(listener: () => void): () => void;
	applyAction(
		action: RemoteSessionAction,
		actor: RemoteActor,
		authorization?: RemoteActionAuthorization,
	): Promise<void>;
	createSession(actor: RemoteActor, authorization?: RemoteActionAuthorization): Promise<string | undefined>;
	onControlRequest?(notice: RemoteControlRequestNotice): void;
	onControlStateChanged?(requests: readonly RemoteControlRequest[], grants: readonly RemoteGrant[]): void;
}

/** Local-only authorization lease, rechecked while a remote input is being queued. */
export interface RemoteActionAuthorization {
	isAuthorized(): boolean;
	onRevoke(cancel: () => void): () => void;
}
