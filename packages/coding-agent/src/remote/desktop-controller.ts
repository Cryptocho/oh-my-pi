import { randomUUID } from "node:crypto";
import type {
	RemoteAction,
	RemoteActor,
	RemoteControlRequest,
	RemoteDesktopFrame,
	RemoteDesktopHost,
	RemoteActionAuthorization,
	RemoteGrant,
	RemoteInstanceStatus,
	RemoteRights,
	RemoteSessionProjection,
	RemoteSessionResponse,
	RemoteRequest,
	RemoteSessionAction,
	RemoteProjectFilesResult,
	RemoteLocalFileChunk,
} from "./protocol";
import type { DashboardReportRange, RemoteReportHandler } from "./report-provider";

interface Subscription {
	actor: RemoteActor;
	sessionId: string;
	projection: RemoteSessionProjection;
	status: RemoteInstanceStatus;
	seq: number;
}

interface PendingControlRequest {
	actor: RemoteActor;
	request: RemoteControlRequest;
	sessionId: string;
	timer: ReturnType<typeof setTimeout>;
}

interface ActiveGrant {
	actor: RemoteActor;
	grant: RemoteGrant;
	sessionId: string;
	openMode: boolean;
	timer?: ReturnType<typeof setTimeout>;
	pendingActions: Set<() => void>;
}

interface StagedUpload {
	actor: RemoteActor;
	sessionId: string;
	grantId?: string;
	kind: "image" | "file";
	mime: string;
	name?: string;
	size: number;
	bytes: Uint8Array;
	nextOffset: number;
	timer: ReturnType<typeof setTimeout>;
}

interface PendingRemoteNewSession {
	sourceSessionId: string;
	grantId?: string;
	candidateSessionIds: Set<string>;
}

interface ActionResult {
	accepted: boolean;
	code?: string;
	message?: string;
}

interface ActionLedgerEntry {
	identityId: string;
	deviceId: string;
	instanceId: string;
	sessionId: string;
	result: Promise<ActionResult>;
}

const MAX_ACTION_ID_CACHE = 512;
const MAX_RECOVER_ACTION_IDS = 32;
const MAX_CONTROL_REQUESTS = 64;
const CONTROL_REQUEST_TTL_MS = 120_000;
const MAX_TRANSFER_BYTES = 32 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_UPLOADS = 32;
const UPLOAD_CHUNK_BYTES = 128 * 1024;
const UPLOAD_IDLE_MS = 5 * 60_000;
const REMOTE_ASK_INPUT_TYPES = new Set(["text", "search", "tel", "email", "url", "number", "range"]);
const REMOTE_BLOCK_TEXT_PREFIX_BYTES = 8 * 1024;
const REMOTE_BLOCK_TEXT_CHUNK_BYTES = 64 * 1024;
const MAX_PROJECT_FILE_PATH_BYTES = 4 * 1024;
const MAX_PROJECT_FILE_CURSOR_CHARS = 256;
const MAX_RESUME_SESSION_PAGE_SIZE = 100;
const MAX_RESUME_SESSION_CURSOR_CHARS = 16;

/** Process-lifetime idempotency state, preserved if the relay is disabled then re-enabled. */
export class RemoteDesktopActionLedger {
	readonly actions = new Map<string, ActionLedgerEntry>();
	readonly controlRequests = new Map<
		string,
		{ actor: RemoteActor; decision: "allow_10m" | "allow_session" | "deny" | "expired" }
	>();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
	return Object.keys(value).every(key => fields.includes(key));
}

function nonEmptyString(value: unknown, maxLength = 512): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function asActor(value: unknown): RemoteActor | undefined {
	if (!isRecord(value)) return undefined;
	if (
		!nonEmptyString(value.connectionId) ||
		!nonEmptyString(value.identityId) ||
		!nonEmptyString(value.deviceId) ||
		!nonEmptyString(value.name, 256)
	) {
		return undefined;
	}
	return {
		connectionId: value.connectionId,
		identityId: value.identityId,
		deviceId: value.deviceId,
		name: value.name,
	};
}

function isImageMime(value: unknown): value is string {
	return typeof value === "string" && /^image\/[a-z0-9][a-z0-9.+-]{0,63}$/i.test(value);
}

function isFileMime(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= 128 &&
		/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i.test(value)
	);
}

function isFileName(value: unknown): value is string {
	return (
		nonEmptyString(value, 512) &&
		value !== "." &&
		value !== ".." &&
		Buffer.byteLength(value, "utf8") <= 512 &&
		!value.includes("/") &&
		!value.includes("\\") &&
		!/[\u0000-\u001f\u007f-\u009f]/.test(value)
	);
}

function decodeUploadChunk(value: string): Uint8Array | undefined {
	if (
		value.length === 0 ||
		value.length > Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4 ||
		!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
	) {
		return undefined;
	}
	const bytes = Buffer.from(value, "base64");
	return bytes.byteLength > 0 && bytes.byteLength <= UPLOAD_CHUNK_BYTES && bytes.toString("base64") === value
		? bytes
		: undefined;
}

function parseAction(value: unknown): RemoteAction | undefined {
	if (!isRecord(value) || typeof value.kind !== "string") return undefined;
	switch (value.kind) {
		case "send":
		case "steer":
		case "queue": {
			if (typeof value.text !== "string" || Buffer.byteLength(value.text, "utf8") > 1024 * 1024) return undefined;
			let images: { transferId: string }[] | undefined;
			if (value.images !== undefined) {
				if (
					!Array.isArray(value.images) ||
					value.images.length > MAX_UPLOADS ||
					!value.images.every(image => isRecord(image) && nonEmptyString(image.transferId, 128))
				) {
					return undefined;
				}
				images = value.images.map(image => ({
					transferId: (image as Record<string, unknown>).transferId as string,
				}));
				if (images.length === 0) images = undefined;
			}
			let files: { transferId: string }[] | undefined;
			if (value.files !== undefined) {
				if (
					!Array.isArray(value.files) ||
					value.files.length > MAX_UPLOADS ||
					!value.files.every(file => isRecord(file) && nonEmptyString(file.transferId, 128))
				) {
					return undefined;
				}
				files = value.files.map(file => ({
					transferId: (file as Record<string, unknown>).transferId as string,
				}));
				if (files.length === 0) files = undefined;
			}
			if ((images?.length ?? 0) + (files?.length ?? 0) > MAX_UPLOADS) return undefined;
			return { kind: value.kind, text: value.text, images, files };
		}
		case "interrupt":
		case "new_session":
		case "close_instance":
			return { kind: value.kind };
		case "ask": {
			if (!nonEmptyString(value.askId) || !isRecord(value.answers)) return undefined;
			const entries = Object.entries(value.answers);
			if (entries.length > 100) return undefined;
			const answers: Record<string, string | string[]> = {};
			for (const [key, answer] of entries) {
				if (!nonEmptyString(key, 256)) return undefined;
				if (typeof answer === "string" && Buffer.byteLength(answer, "utf8") <= 16 * 1024) {
					answers[key] = answer;
					continue;
				}
				if (
					Array.isArray(answer) &&
					answer.length <= 100 &&
					answer.every(option => typeof option === "string" && Buffer.byteLength(option, "utf8") <= 1024)
				) {
					answers[key] = answer;
					continue;
				}
				return undefined;
			}
			return { kind: "ask", askId: value.askId, answers };
		}
		case "model":
			return nonEmptyString(value.model, 256) ? { kind: "model", model: value.model } : undefined;
		case "effort":
			return nonEmptyString(value.effort, 128) ? { kind: "effort", effort: value.effort } : undefined;
		case "goal":
			if (value.op === "set") {
				return nonEmptyString(value.objective, 16 * 1024) && Buffer.byteLength(value.objective, "utf8") <= 16 * 1024
					? { kind: "goal", op: "set", objective: value.objective.trim() }
					: undefined;
			}
			if (value.op === "pause" || value.op === "resume") return { kind: "goal", op: value.op };
			return value.op === "drop" && value.confirmed === true
				? { kind: "goal", op: "drop", confirmed: true }
				: undefined;
		case "set_imagine":
			return typeof value.enabled === "boolean" ? { kind: "set_imagine", enabled: value.enabled } : undefined;
		case "global_fast":
			if (!Object.hasOwn(value, "enabled")) return { kind: "global_fast" };
			return typeof value.enabled === "boolean" ? { kind: "global_fast", enabled: value.enabled } : undefined;
		case "prompt_preset":
			return nonEmptyString(value.preset, 256) ? { kind: "prompt_preset", preset: value.preset } : undefined;
		case "btw": {
			if (value.operation === "history") return { kind: "btw", operation: "history" };
			if (value.operation === "ask" || value.operation === "follow_up") {
				if (
					!nonEmptyString(value.operationId, 128) ||
					typeof value.question !== "string" ||
					value.question.trim().length === 0 ||
					Buffer.byteLength(value.question, "utf8") > 64 * 1024 ||
					(value.operation === "ask" && value.topicId !== undefined) ||
					(value.operation === "follow_up" && !nonEmptyString(value.topicId, 128))
				) {
					return undefined;
				}
				let images: { transferId: string }[] | undefined;
				if (value.images !== undefined) {
					if (
						!Array.isArray(value.images) ||
						value.images.length > MAX_UPLOADS ||
						!value.images.every(
							image =>
								isRecord(image) &&
								Object.keys(image).length === 1 &&
								Object.hasOwn(image, "transferId") &&
								nonEmptyString(image.transferId, 128),
						)
					) {
						return undefined;
					}
					images = value.images.map(image => ({
						transferId: (image as Record<string, unknown>).transferId as string,
					}));
					if (images.length === 0) images = undefined;
				}
				return {
					kind: "btw",
					operation: value.operation,
					operationId: value.operationId,
					question: value.question,
					...(value.operation === "follow_up" ? { topicId: value.topicId as string } : {}),
					...(images ? { images } : {}),
				};
			}
			if (
				value.operation === "cancel" &&
				nonEmptyString(value.operationId, 128) &&
				nonEmptyString(value.topicId, 128)
			) {
				return { kind: "btw", operation: "cancel", operationId: value.operationId, topicId: value.topicId };
			}
			return undefined;
		}
		case "compact":
			return nonEmptyString(value.operationId, 128) &&
				(value.mode === undefined || nonEmptyString(value.mode, 64)) &&
				(value.focus === undefined ||
					(typeof value.focus === "string" && Buffer.byteLength(value.focus, "utf8") <= 16 * 1024))
				? {
						kind: "compact",
						operationId: value.operationId,
						...(typeof value.mode === "string" ? { mode: value.mode } : {}),
						...(typeof value.focus === "string" ? { focus: value.focus } : {}),
					}
				: undefined;
		case "rewind": {
			if (!nonEmptyString(value.operationId, 128)) return undefined;
			if (value.operation === "tree") {
				return value.before === undefined || nonEmptyString(value.before, 128)
					? {
							kind: "rewind",
							operation: "tree",
							operationId: value.operationId,
							...(typeof value.before === "string" ? { before: value.before } : {}),
						}
					: undefined;
			}
			if (
				value.operation !== "select" ||
				!nonEmptyString(value.pointId, 128) ||
				(value.blockId !== undefined && !nonEmptyString(value.blockId, 256)) ||
				value.confirmed !== true ||
				(value.summarize !== undefined && typeof value.summarize !== "boolean")
			) {
				return undefined;
			}
			return {
				kind: "rewind",
				operation: "select",
				operationId: value.operationId,
				pointId: value.pointId,
				...(typeof value.blockId === "string" ? { blockId: value.blockId } : {}),
				confirmed: true,
				...(typeof value.summarize === "boolean" ? { summarize: value.summarize } : {}),
			};
		}
		default:
			return undefined;
	}
}

function parseRequest(value: unknown): RemoteRequest | undefined {
	if (!isRecord(value) || typeof value.type !== "string") return undefined;
	if (value.type === "unsubscribe") {
		return {
			type: "unsubscribe",
			sessionId: typeof value.sessionId === "string" ? value.sessionId : undefined,
		};
	}
	if (!nonEmptyString(value.id)) return undefined;
	switch (value.type) {
		case "quota_reset": {
			if (!nonEmptyString(value.computerId, 128) || !nonEmptyString(value.instanceId, 128)) {
				return undefined;
			}
			if (value.action === "list") {
				return {
					type: "quota_reset",
					id: value.id,
					computerId: value.computerId,
					instanceId: value.instanceId,
					action: "list",
				};
			}
			if (value.action === "redeem" && nonEmptyString(value.selectionId, 128)) {
				return {
					type: "quota_reset",
					id: value.id,
					computerId: value.computerId,
					instanceId: value.instanceId,
					action: "redeem",
					selectionId: value.selectionId,
				};
			}
			return undefined;
		}
		case "report": {
			if (
				!nonEmptyString(value.computerId, 128) ||
				!nonEmptyString(value.instanceId, 128) ||
				(value.report !== "usage" && value.report !== "dashboard" && value.report !== "throughput") ||
				(value.range !== undefined && (typeof value.range !== "string" || value.range.length > 32)) ||
				(value.refresh !== undefined && typeof value.refresh !== "boolean")
			) {
				return undefined;
			}
			return {
				type: "report",
				id: value.id,
				computerId: value.computerId,
				instanceId: value.instanceId,
				report: value.report,
				...(typeof value.range === "string" ? { range: value.range as DashboardReportRange } : {}),
				...(typeof value.refresh === "boolean" ? { refresh: value.refresh } : {}),
			};
		}
		case "subscribe":
			if (
				!nonEmptyString(value.sessionId) ||
				(value.recoverActionIds !== undefined &&
					(!Array.isArray(value.recoverActionIds) ||
						value.recoverActionIds.length > MAX_RECOVER_ACTION_IDS ||
						value.recoverActionIds.some(id => !nonEmptyString(id)) ||
						new Set(value.recoverActionIds).size !== value.recoverActionIds.length))
			) {
				return undefined;
			}
			return {
				type: "subscribe",
				id: value.id,
				sessionId: value.sessionId,
				afterSeq:
					Number.isSafeInteger(value.afterSeq) && (value.afterSeq as number) >= 0
						? (value.afterSeq as number)
						: undefined,
				...(Array.isArray(value.recoverActionIds) ? { recoverActionIds: value.recoverActionIds as string[] } : {}),
			};
		case "history":
			return nonEmptyString(value.sessionId)
				? {
						type: "history",
						id: value.id,
						sessionId: value.sessionId,
						before: typeof value.before === "string" ? value.before : undefined,
						limit: Number.isSafeInteger(value.limit)
							? Math.max(1, Math.min(50, value.limit as number))
							: undefined,
					}
				: undefined;
		case "block_text":
			return nonEmptyString(value.sessionId) &&
				nonEmptyString(value.blockId, 512) &&
				(value.field === "text" || value.field === "editableText") &&
				Number.isSafeInteger(value.offset) &&
				(value.offset as number) >= 0 &&
				Number.isSafeInteger(value.limit) &&
				(value.limit as number) > 0
				? {
						type: "block_text",
						id: value.id,
						sessionId: value.sessionId,
						blockId: value.blockId,
						field: value.field,
						offset: value.offset as number,
						limit: Math.min(REMOTE_BLOCK_TEXT_CHUNK_BYTES, value.limit as number),
						...(Number.isSafeInteger(value.branchRevision) && (value.branchRevision as number) >= 0
							? { branchRevision: value.branchRevision as number }
							: {}),
					}
				: undefined;
		case "attachment":
			return nonEmptyString(value.sessionId) &&
				nonEmptyString(value.attachmentId, 512) &&
				Number.isSafeInteger(value.offset) &&
				(value.offset as number) >= 0
				? {
						type: "attachment",
						id: value.id,
						sessionId: value.sessionId,
						attachmentId: value.attachmentId,
						offset: value.offset as number,
					}
				: undefined;
		case "file_download":
			return nonEmptyString(value.sessionId) &&
				typeof value.path === "string" &&
				Buffer.byteLength(value.path, "utf8") > 0 &&
				Buffer.byteLength(value.path, "utf8") <= MAX_PROJECT_FILE_PATH_BYTES &&
				!value.path.includes("\0") &&
				Number.isSafeInteger(value.offset) &&
				(value.offset as number) >= 0 &&
				(value.offset as number) <= MAX_TRANSFER_BYTES &&
				(value.offset as number) % UPLOAD_CHUNK_BYTES === 0
				? {
						type: "file_download",
						id: value.id,
						sessionId: value.sessionId,
						path: value.path,
						offset: value.offset as number,
					}
				: undefined;
		case "project_files":
			return nonEmptyString(value.sessionId) &&
				typeof value.path === "string" &&
				Buffer.byteLength(value.path, "utf8") <= MAX_PROJECT_FILE_PATH_BYTES &&
				(value.cursor === undefined || nonEmptyString(value.cursor, MAX_PROJECT_FILE_CURSOR_CHARS))
				? {
						type: "project_files",
						id: value.id,
						sessionId: value.sessionId,
						path: value.path,
						...(typeof value.cursor === "string" ? { cursor: value.cursor } : {}),
					}
				: undefined;
		case "resume_sessions":
			return hasOnlyFields(value, ["type", "id", "sessionId", "cursor"]) &&
				nonEmptyString(value.sessionId) &&
				(value.cursor === undefined ||
					(typeof value.cursor === "string" &&
						value.cursor.length <= MAX_RESUME_SESSION_CURSOR_CHARS &&
						/^\d+$/.test(value.cursor) &&
						Number.isSafeInteger(Number(value.cursor))))
				? {
						type: "resume_sessions",
						id: value.id,
						sessionId: value.sessionId,
						...(typeof value.cursor === "string" ? { cursor: value.cursor } : {}),
					}
				: undefined;
		case "resume_session":
			return hasOnlyFields(value, ["type", "id", "sessionId", "targetSessionId"]) &&
				nonEmptyString(value.sessionId) &&
				nonEmptyString(value.targetSessionId)
				? {
						type: "resume_session",
						id: value.id,
						sessionId: value.sessionId,
						targetSessionId: value.targetSessionId,
					}
				: undefined;
		case "image_begin":
			return nonEmptyString(value.sessionId) &&
				isImageMime(value.mime) &&
				Number.isSafeInteger(value.size) &&
				(value.size as number) > 0 &&
				(value.size as number) <= MAX_TRANSFER_BYTES &&
				(value.name === undefined || (typeof value.name === "string" && value.name.length <= 512))
				? {
						type: "image_begin",
						id: value.id,
						sessionId: value.sessionId,
						mime: value.mime,
						size: value.size as number,
						name: typeof value.name === "string" ? value.name : undefined,
					}
				: undefined;
		case "image_chunk":
			return nonEmptyString(value.sessionId) &&
				nonEmptyString(value.transferId, 128) &&
				Number.isSafeInteger(value.offset) &&
				(value.offset as number) >= 0 &&
				typeof value.data === "string" &&
				decodeUploadChunk(value.data) !== undefined
				? {
						type: "image_chunk",
						id: value.id,
						sessionId: value.sessionId,
						transferId: value.transferId,
						offset: value.offset as number,
						data: value.data,
					}
				: undefined;
		case "image_cancel":
			return nonEmptyString(value.sessionId) && nonEmptyString(value.transferId, 128)
				? { type: "image_cancel", id: value.id, sessionId: value.sessionId, transferId: value.transferId }
				: undefined;
		case "file_begin":
			return nonEmptyString(value.sessionId) &&
				isFileMime(value.mime) &&
				isFileName(value.name) &&
				Number.isSafeInteger(value.size) &&
				(value.size as number) >= 0 &&
				(value.size as number) <= MAX_TRANSFER_BYTES
				? {
						type: "file_begin",
						id: value.id,
						sessionId: value.sessionId,
						mime: value.mime,
						name: value.name,
						size: value.size as number,
					}
				: undefined;
		case "file_chunk":
			return nonEmptyString(value.sessionId) &&
				nonEmptyString(value.transferId, 128) &&
				Number.isSafeInteger(value.offset) &&
				(value.offset as number) >= 0 &&
				typeof value.data === "string" &&
				decodeUploadChunk(value.data) !== undefined
				? {
						type: "file_chunk",
						id: value.id,
						sessionId: value.sessionId,
						transferId: value.transferId,
						offset: value.offset as number,
						data: value.data,
					}
				: undefined;
		case "file_cancel":
			return nonEmptyString(value.sessionId) && nonEmptyString(value.transferId, 128)
				? { type: "file_cancel", id: value.id, sessionId: value.sessionId, transferId: value.transferId }
				: undefined;
		case "control_request":
			return nonEmptyString(value.sessionId) && nonEmptyString(value.action, 128)
				? { type: "control_request", id: value.id, sessionId: value.sessionId, action: value.action }
				: undefined;
		case "control_open":
			return nonEmptyString(value.sessionId) && typeof value.open === "boolean"
				? { type: "control_open", id: value.id, sessionId: value.sessionId, open: value.open }
				: undefined;
		case "control_decide":
			return nonEmptyString(value.sessionId) &&
				nonEmptyString(value.requestId) &&
				(value.decision === "allow_10m" || value.decision === "allow_session" || value.decision === "deny")
				? {
						type: "control_decide",
						id: value.id,
						sessionId: value.sessionId,
						requestId: value.requestId,
						decision: value.decision,
					}
				: undefined;
		case "control_revoke":
			return nonEmptyString(value.sessionId) && nonEmptyString(value.grantId)
				? { type: "control_revoke", id: value.id, sessionId: value.sessionId, grantId: value.grantId }
				: undefined;
		case "action": {
			if (!nonEmptyString(value.sessionId)) return undefined;
			const action = parseAction(value.action);
			return action ? { type: "action", id: value.id, sessionId: value.sessionId, action } : undefined;
		}
		default:
			return undefined;
	}
}

function sameJson(left: unknown, right: unknown): boolean {
	return Bun.deepEquals(left, right);
}

function truncateUtf8(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	return `${prefixUtf8(value, maxBytes)}\n[output truncated]`;
}

function prefixUtf8(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	let result = "";
	let used = 0;
	for (const point of value) {
		const size = Buffer.byteLength(point, "utf8");
		if (used + size > maxBytes) break;
		result += point;
		used += size;
	}
	return result;
}

function utf8ChunkAt(value: string, offset: number, maxBytes: number): string | undefined {
	let cursor = 0;
	let result = "";
	let used = 0;
	for (const point of value) {
		const size = Buffer.byteLength(point, "utf8");
		if (cursor < offset) {
			if (cursor + size > offset) return undefined;
			cursor += size;
			continue;
		}
		if (used + size > maxBytes) break;
		result += point;
		used += size;
		cursor += size;
	}
	return offset <= cursor ? result : undefined;
}

function boundedPrivateProjection(
	projection: Pick<RemoteSessionProjection, "btwTopics" | "operations"> | undefined,
): Pick<RemoteSessionProjection, "btwTopics" | "operations"> {
	if (!projection) return {};
	return {
		btwTopics: projection.btwTopics?.slice(0, 100).map(topic => ({
			...topic,
			title: topic.title ? truncateUtf8(topic.title, 512) : undefined,
			turns: topic.turns.slice(-50).map(turn => ({
				...turn,
				question: truncateUtf8(turn.question, 8 * 1024),
				answer: truncateUtf8(turn.answer, 32 * 1024),
				error: turn.error ? truncateUtf8(turn.error, 2 * 1024) : undefined,
			})),
		})),
		operations: projection.operations?.slice(-20).map(operation => ({
			...operation,
			message: operation.message ? truncateUtf8(operation.message, 2 * 1024) : undefined,
			code: operation.code?.slice(0, 128),
			result: operation.result?.tree
				? {
						...operation.result,
						tree: {
							...operation.result.tree,
							nodes: operation.result.tree.nodes.slice(0, 100).map(node => ({
								...node,
								label: node.label ? truncateUtf8(node.label, 256) : undefined,
								preview: truncateUtf8(node.preview, 2 * 1024),
								reason: node.reason ? truncateUtf8(node.reason, 512) : undefined,
							})),
						},
					}
				: operation.result,
		})),
	};
}

function boundedProjection(projection: RemoteSessionProjection): RemoteSessionProjection {
	const blocks = projection.blocks.slice(-100).map(block => {
		const textBytes = Buffer.byteLength(block.text, "utf8");
		const editableTextBytes =
			block.editableText === undefined ? undefined : Buffer.byteLength(block.editableText, "utf8");
		const normalChatText = block.kind === "user" || block.kind === "assistant";
		const largeEditableText = block.kind === "user" && (editableTextBytes ?? 0) > REMOTE_BLOCK_TEXT_PREFIX_BYTES;
		return {
			...block,
			text:
				normalChatText && textBytes > REMOTE_BLOCK_TEXT_PREFIX_BYTES
					? prefixUtf8(block.text, REMOTE_BLOCK_TEXT_PREFIX_BYTES)
					: normalChatText
						? block.text
						: truncateUtf8(block.text, REMOTE_BLOCK_TEXT_PREFIX_BYTES),
			textBytes: normalChatText && textBytes > REMOTE_BLOCK_TEXT_PREFIX_BYTES ? textBytes : undefined,
			editableText:
				editableTextBytes !== undefined && editableTextBytes <= REMOTE_BLOCK_TEXT_PREFIX_BYTES
					? block.editableText
					: undefined,
			editableTextBytes: largeEditableText ? editableTextBytes : undefined,
			title: block.title?.slice(0, 512),
			sender: block.sender?.slice(0, 256),
			attachments: block.attachments?.slice(0, 32),
			attachmentsTruncated: block.attachments !== undefined && block.attachments.length > 32 ? true : undefined,
		};
	});
	const sourceAsk = projection.ask;
	const askTooLarge =
		sourceAsk !== undefined &&
		(sourceAsk.questions.length > 30 ||
			sourceAsk.questions.some(
				question =>
					question.id.length > 256 ||
					question.label.length > 512 ||
					(question.inputType !== undefined && !REMOTE_ASK_INPUT_TYPES.has(question.inputType)) ||
					(question.placeholder?.length ?? 0) > 512 ||
					(question.pattern?.length ?? 0) > 512 ||
					(typeof question.default === "string"
						? question.default.length > 256
						: (question.default?.length ?? 0) > 30 ||
							question.default?.some(value => value.length > 256) === true) ||
					(question.choices?.length ?? 0) > 30 ||
					question.choices?.some(choice => choice.value.length > 256 || choice.label.length > 256) === true,
			));
	const queuedMessages = projection.queuedMessages;
	return {
		...projection,
		blocks,
		queuedMessages: queuedMessages
			? {
					steering: queuedMessages.steering.slice(0, 100).map(text => truncateUtf8(text, 2 * 1024)),
					followUp: queuedMessages.followUp.slice(0, 100).map(text => truncateUtf8(text, 2 * 1024)),
					liveSteered: Math.max(0, Math.min(queuedMessages.steering.length, 100, queuedMessages.liveSteered)),
				}
			: undefined,
		promptPreset: projection.promptPreset?.slice(0, 256),
		promptPresets: projection.promptPresets?.slice(0, 100).map(name => truncateUtf8(name, 128)),
		agents: projection.agents.slice(0, 100).map(agent => ({
			...agent,
			title: agent.title.slice(0, 512),
			status: agent.status,
			activity: agent.activity ? truncateUtf8(agent.activity, 1024) : undefined,
			result: agent.result ? truncateUtf8(agent.result, 2 * 1024) : undefined,
		})),
		todos: projection.todos.slice(0, 200).map(todo => ({
			...todo,
			text: truncateUtf8(todo.text, 1024),
			...(todo.phase !== undefined ? { phase: truncateUtf8(todo.phase, 256) } : {}),
		})),
		ask: sourceAsk
			? {
					...sourceAsk,
					...(askTooLarge ? { unsupported: true } : {}),
					title: sourceAsk.title ? truncateUtf8(sourceAsk.title, 256) : undefined,
					questions: sourceAsk.questions.slice(0, 30).map(question => ({
						...question,
						id: question.id.slice(0, 256),
						label: truncateUtf8(question.label, 512),
						default:
							typeof question.default === "string"
								? truncateUtf8(question.default, 256)
								: question.default?.slice(0, 30).map(value => truncateUtf8(value, 256)),
						placeholder: question.placeholder ? truncateUtf8(question.placeholder, 512) : undefined,
						pattern: question.pattern ? truncateUtf8(question.pattern, 512) : undefined,
						choices: question.choices?.slice(0, 30).map(choice => ({
							value: truncateUtf8(choice.value, 256),
							label: truncateUtf8(choice.label, 256),
						})),
					})),
				}
			: undefined,
		goal: projection.goal
			? {
					...projection.goal,
					text: truncateUtf8(projection.goal.text, 2 * 1024),
					status: projection.goal.status.slice(0, 128),
					tokensUsed: Math.max(0, projection.goal.tokensUsed ?? 0),
					...(projection.goal.tokenBudget !== undefined
						? { tokenBudget: Math.max(0, projection.goal.tokenBudget) }
						: {}),
					timeUsedSeconds: Math.max(0, projection.goal.timeUsedSeconds ?? 0),
				}
			: undefined,
		models: projection.models?.slice(0, 200).map(model => truncateUtf8(model, 256)),
		efforts: projection.efforts?.slice(0, 100).map(effort => effort.slice(0, 128)),
		rewindPoints: projection.rewindPoints?.slice(0, 500).map(point => ({
			...point,
			preview: truncateUtf8(point.preview, 2 * 1024),
			reason: point.reason ? truncateUtf8(point.reason, 512) : undefined,
			contentKinds: point.contentKinds?.slice(0, 4),
		})),
		...boundedPrivateProjection(projection),
		compactModes: projection.compactModes?.slice(0, 100).map(mode => mode.slice(0, 64)),
		transients: projection.transients?.slice(-4).map(event => ({
			...event,
			text: truncateUtf8(event.text, 2 * 1024),
			originLabel: truncateUtf8(event.originLabel, 256),
			recipientLabel: truncateUtf8(event.recipientLabel, 256),
		})),
	};
}

/**
 * Applies authenticated relay requests to one live OMP instance. The host is
 * deliberately a small boundary so session behavior can be tested without a
 * terminal, network, or full model runtime.
 */
export class RemoteDesktopController {
	readonly #host: RemoteDesktopHost;
	readonly #identityId: string;
	readonly #deviceId: string;
	readonly #instanceId: string;
	readonly #computerId: string | undefined;
	readonly #reports: RemoteReportHandler | undefined;
	readonly #send: (frame: RemoteDesktopFrame) => void;
	readonly #ledger: RemoteDesktopActionLedger;
	readonly #onRegistrationResult: ((sessionId: string, error?: Error) => void) | undefined;
	readonly #subscriptions = new Map<string, Subscription>();
	readonly #requests = new Map<string, PendingControlRequest>();
	readonly #grants = new Map<string, ActiveGrant>();
	readonly #ownerPendingActions = new Map<() => void, string>();
	readonly #uploads = new Map<string, StagedUpload>();
	#reservedUploadBytes = 0;
	#unsubscribeHost: (() => void) | undefined;
	#sessionId: string | undefined;
	#controlOpen = false;
	#lastStatus: RemoteInstanceStatus | undefined;
	#lastAskId: string | undefined;
	#registrationId: string | undefined;
	#registered = false;
	#disposed = false;
	#transportReady = true;
	#pendingNewSession: PendingRemoteNewSession | undefined;
	#closeInstanceRequested = false;
	#syncTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: {
		host: RemoteDesktopHost;
		identityId: string;
		deviceId: string;
		instanceId: string;
		computerId?: string;
		reports?: RemoteReportHandler;
		send: (frame: RemoteDesktopFrame) => void;
		ledger?: RemoteDesktopActionLedger;
		onRegistrationResult?: (sessionId: string, error?: Error) => void;
	}) {
		this.#host = options.host;
		this.#identityId = options.identityId;
		this.#deviceId = options.deviceId;
		this.#instanceId = options.instanceId;
		this.#computerId = options.computerId;
		this.#reports = options.reports;
		this.#send = options.send;
		this.#ledger = options.ledger ?? new RemoteDesktopActionLedger();
		this.#onRegistrationResult = options.onRegistrationResult;
		this.#sessionId = this.#host.getSessionId();
	}

	get isRegistered(): boolean {
		return this.#registered && this.#transportReady && !this.#disposed;
	}

	getControlOpen(sessionId: string): boolean | undefined {
		return this.#isCurrentSession(sessionId) ? this.#controlOpen : undefined;
	}

	getControlRequests(sessionId: string): RemoteControlRequest[] | undefined {
		if (!this.#isCurrentSession(sessionId)) return undefined;
		return [...this.#requests.values()]
			.filter(pending => pending.sessionId === sessionId)
			.map(pending => pending.request);
	}

	/** Change this live session's owner-controlled open state from the local RPC host. */
	setControlOpen(sessionId: string, open: boolean): boolean | undefined {
		if (!this.#isCurrentSession(sessionId)) return undefined;
		this.#setControlOpen(open);
		return this.#controlOpen;
	}

	start(): void {
		if (this.#disposed || !this.#transportReady || this.#registered || this.#registrationId) return;
		const sessionId = this.#host.getSessionId();
		if (!sessionId) return;
		this.#sessionId = sessionId;
		this.#lastStatus = this.#host.getStatus();
		this.#lastAskId = this.#host.getAskId ? this.#host.getAskId() : this.#host.getSnapshot().ask?.askId;
		const registrationId = randomUUID();
		this.#registrationId = registrationId;
		this.#sendFrame({
			v: 1,
			type: "register",
			id: registrationId,
			instanceId: this.#instanceId,
			status: this.#host.getStatus(),
		});
		this.#unsubscribeHost ??= this.#host.subscribe(() => this.#onHostChanged());
	}

	/** Drop connection-scoped detail routes but retain this instance's grants and deduplication state. */
	transportDisconnected(): void {
		if (this.#disposed) return;
		this.#transportReady = false;
		if (this.#registrationId) {
			this.#registrationId = undefined;
			if (this.#sessionId) {
				this.#onRegistrationResult?.(
					this.#sessionId,
					new Error("Remote transport disconnected before instance registration."),
				);
			}
		}
		this.#registered = false;
		if (this.#syncTimer) clearTimeout(this.#syncTimer);
		this.#syncTimer = undefined;
		this.#subscriptions.clear();
		this.#clearUploads();
		for (const [requestId, pending] of this.#requests) {
			clearTimeout(pending.timer);
			this.#rememberControlRequestResult(requestId, pending.actor, "expired");
		}
		this.#requests.clear();
		this.#notifyControlStateChanged();
	}

	/** Register again after a relay reconnect; no old phone subscription is trusted. */
	transportReconnected(): void {
		if (this.#disposed) return;
		if (this.#registered && this.#transportReady) return;
		this.#transportReady = true;
		if (this.#host.getSessionId() !== this.#sessionId) {
			this.#onHostChanged();
			return;
		}
		this.start();
	}

	/** Accept a frame received from the authenticated relay connection. */
	receive(frame: unknown): void {
		if (this.#disposed || !isRecord(frame) || frame.v !== 1) return;
		if (this.#handleRegistrationResponse(frame)) return;
		if (frame.type === "request" && isRecord(frame.payload)) {
			const actor = asActor(frame.from);
			const request = parseRequest(frame.payload);
			if (!actor || !request) {
				const id = isRecord(frame.payload) && nonEmptyString(frame.payload.id) ? frame.payload.id : undefined;
				const imageRequest =
					isRecord(frame.payload) &&
					(frame.payload.type === "image_begin" || frame.payload.type === "image_chunk");
				const fileRequest =
					isRecord(frame.payload) && (frame.payload.type === "file_begin" || frame.payload.type === "file_chunk");
				if (actor && id && imageRequest) {
					this.#respondError(actor, id, "invalid_request", "The image transfer request is invalid.");
				} else if (actor && id && fileRequest) {
					this.#respondError(actor, id, "invalid_request", "The file transfer request is invalid.");
				} else if (actor && id) {
					this.#deliver(actor.connectionId, { type: "ack", id, accepted: false, code: "invalid_request" });
				}
				return;
			}
			void this.#handleRequest(actor, request).catch(() => {
				if (request.type !== "unsubscribe") {
					this.#respondError(actor, request.id, "desktop_error", "The desktop could not complete this request.");
				}
			});
		} else if (frame.type === "device_revoked" && typeof frame.deviceId === "string") {
			if (frame.deviceId === this.#deviceId) {
				this.dispose();
			} else {
				this.#clearUploads(upload => upload.actor.deviceId === frame.deviceId);
				for (const [requestId, pending] of this.#requests) {
					if (pending.actor.deviceId === frame.deviceId) this.#expireControlRequest(requestId);
				}
				for (const grant of this.#grants.values()) {
					if (grant.actor.deviceId === frame.deviceId) this.#revokeGrant(grant, "revoked");
				}
			}
		}
	}

	/** Resolve an approval from the owner's desktop UI. */
	decideControlRequest(
		requestId: string,
		decision: "allow_10m" | "allow_session" | "deny",
		sessionId?: string,
	): boolean {
		const pending = this.#requests.get(requestId);
		if (
			!pending ||
			(sessionId !== undefined && pending.sessionId !== sessionId) ||
			!this.#isCurrentSession(pending.sessionId)
		) {
			return false;
		}
		this.#resolveControlRequest(pending, decision);
		return true;
	}

	/** Revoke a collaborator immediately from the owner's desktop UI. */
	revokeGrant(grantId: string): boolean {
		const active = this.#grants.get(grantId);
		if (!active) return false;
		this.#revokeGrant(active, "revoked");
		return true;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#transportReady = false;
		if (this.#registrationId) {
			this.#registrationId = undefined;
			if (this.#sessionId) {
				this.#onRegistrationResult?.(
					this.#sessionId,
					new Error("Remote instance controller was disposed before registration."),
				);
			}
		}
		for (const [requestId, pending] of this.#requests) {
			clearTimeout(pending.timer);
			this.#rememberControlRequestResult(requestId, pending.actor, "expired");
		}
		this.#requests.clear();
		this.#cancelOwnerActions();
		for (const grant of this.#grants.values()) {
			if (grant.timer) clearTimeout(grant.timer);
			this.#cancelGrantActions(grant);
		}
		this.#grants.clear();
		this.#unsubscribeHost?.();
		this.#unsubscribeHost = undefined;
		this.#subscriptions.clear();
		this.#clearUploads();
		if (this.#syncTimer) clearTimeout(this.#syncTimer);
		this.#syncTimer = undefined;
		this.#notifyControlStateChanged();
	}

	#handleRegistrationResponse(frame: Record<string, unknown>): boolean {
		if ((frame.type !== "ok" && frame.type !== "error") || typeof frame.id !== "string") return false;
		if (!this.#registrationId || frame.id !== this.#registrationId) return false;
		const sessionId = this.#sessionId;
		this.#registrationId = undefined;
		if (frame.type === "ok") {
			this.#registered = true;
			if (sessionId) this.#onRegistrationResult?.(sessionId);
			if (sessionId) this.#host.onControlOpenChanged?.(sessionId, this.#controlOpen);
			this.#notifyControlStateChanged();
			this.#flushHostState();
			return true;
		}
		this.#registered = false;
		if (sessionId) {
			const message =
				typeof frame.message === "string" ? frame.message : "The relay rejected instance registration.";
			this.#onRegistrationResult?.(sessionId, new Error(message));
		}
		return true;
	}

	async #handleRequest(actor: RemoteActor, request: RemoteRequest): Promise<void> {
		if (request.type === "unsubscribe") {
			const subscription = this.#subscriptions.get(actor.connectionId);
			if (subscription && (!request.sessionId || subscription.sessionId === request.sessionId)) {
				this.#subscriptions.delete(actor.connectionId);
				this.#clearUploads(upload => upload.actor.connectionId === actor.connectionId);
			}
			return;
		}

		if (request.type === "report") {
			if (request.instanceId !== this.#instanceId) {
				this.#deliver(actor.connectionId, {
					type: "error",
					id: request.id,
					code: "instance_offline",
					message: "The selected OMP instance is unavailable.",
				});
				return;
			}
			if (this.#computerId && request.computerId !== this.#computerId) {
				this.#deliver(actor.connectionId, {
					type: "error",
					id: request.id,
					code: "wrong_computer",
					message: "The selected computer is unavailable.",
				});
				return;
			}
			if (!this.#reports) {
				this.#deliver(actor.connectionId, {
					type: "error",
					id: request.id,
					code: "report_unavailable",
					message: "Reports are unavailable on this desktop.",
				});
				return;
			}
			try {
				const reply = await this.#reports.handle(request, actor);
				if (this.#disposed || !this.#transportReady || reply.id !== request.id) return;
				this.#deliver(actor.connectionId, reply);
			} catch {
				if (!this.#disposed && this.#transportReady) {
					this.#deliver(actor.connectionId, {
						type: "error",
						id: request.id,
						code: "report_unavailable",
						message: "The requested report could not be loaded.",
					});
				}
			}
			return;
		}

		if (request.type === "quota_reset") {
			if (!this.#isOwner(actor)) {
				this.#deliver(actor.connectionId, {
					type: "error",
					id: request.id,
					code: "owner_required",
					message: "Only the owner can reset quota on this computer.",
				});
				return;
			}
			if (request.instanceId !== this.#instanceId) {
				this.#deliver(actor.connectionId, {
					type: "error",
					id: request.id,
					code: "instance_offline",
					message: "The selected OMP instance is unavailable.",
				});
				return;
			}
			if (this.#computerId && request.computerId !== this.#computerId) {
				this.#deliver(actor.connectionId, {
					type: "error",
					id: request.id,
					code: "wrong_computer",
					message: "The selected computer is unavailable.",
				});
				return;
			}
			try {
				if (request.action === "list") {
					if (!this.#host.listQuotaResetOptions) {
						throw new Error("Quota reset listing is unavailable.");
					}
					this.#deliver(actor.connectionId, {
						type: "quota_reset",
						id: request.id,
						instanceId: this.#instanceId,
						action: "list",
						options: await this.#host.listQuotaResetOptions(actor),
					});
				} else {
					if (!this.#host.redeemQuotaReset) {
						throw new Error("Quota reset is unavailable.");
					}
					const result = await this.#host.redeemQuotaReset(actor, request.selectionId);
					this.#deliver(actor.connectionId, {
						type: "quota_reset",
						id: request.id,
						instanceId: this.#instanceId,
						action: "redeem",
						...result,
					});
				}
			} catch {
				this.#deliver(actor.connectionId, {
					type: "error",
					id: request.id,
					code: "quota_reset_unavailable",
					message: "The quota reset request could not be completed.",
				});
			}
			return;
		}

		if (request.type === "subscribe") {
			let currentSessionId = this.#host.getSessionId();
			if (!currentSessionId) {
				this.#deliver(actor.connectionId, {
					type: "error",
					id: request.id,
					code: "offline",
					message: "Session is unavailable.",
				});
				return;
			}
			// Session changes can be observed between the last host event and this
			// explicit resubscribe. Synchronize first so the just-created subscription
			// cannot be treated as belonging to a stale session by a late notification.
			if (currentSessionId !== this.#sessionId) this.#onHostChanged();
			currentSessionId = this.#host.getSessionId();
			if (!currentSessionId) return;
			const sharedProjection = boundedProjection(this.#host.getSnapshot());
			const projection = this.#projectionFor(actor, sharedProjection);
			const status = this.#host.getStatus();
			const subscription: Subscription = { actor, sessionId: currentSessionId, projection, status, seq: 0 };
			this.#subscriptions.set(actor.connectionId, subscription);
			const rights = this.#rightsFor(actor, currentSessionId);
			const recovered = request.recoverActionIds?.flatMap(id => {
				if (request.sessionId !== currentSessionId) return [];
				const entry = this.#ledger.actions.get(`${actor.deviceId}\u0000${id}`);
				if (
					!entry ||
					entry.identityId !== actor.identityId ||
					entry.deviceId !== actor.deviceId ||
					entry.instanceId !== this.#instanceId ||
					entry.sessionId !== currentSessionId
				) {
					return [];
				}
				return [{ id, entry }];
			});
			this.#deliver(actor.connectionId, {
				type: "snapshot",
				sessionId: currentSessionId,
				seq: subscription.seq,
				...projection,
				rights,
				status,
				controlOpen: this.#controlOpen,
				controlRequests: this.#isOwner(actor)
					? [...this.#requests.values()].map(pending => pending.request)
					: undefined,
			});
			this.#deliver(actor.connectionId, {
				type: "subscribed",
				id: request.id,
				sessionId: currentSessionId,
				seq: subscription.seq,
				rights,
				...(request.recoverActionIds !== undefined
					? { recoveringActionIds: recovered?.map(({ id }) => id) ?? [] }
					: {}),
			});
			for (const { id, entry } of recovered ?? []) {
				void entry.result.then(
					result => {
						if (
							this.#disposed ||
							!this.#transportReady ||
							this.#subscriptions.get(actor.connectionId) !== subscription ||
							subscription.actor.deviceId !== entry.deviceId ||
							subscription.actor.identityId !== entry.identityId ||
							subscription.sessionId !== entry.sessionId ||
							this.#host.getSessionId() !== entry.sessionId
						) {
							return;
						}
						this.#respondAck(actor, id, result);
					},
					() => {},
				);
			}
			return;
		}

		if (!this.#hasSubscription(actor, request.sessionId)) {
			this.#respondError(
				actor,
				request.id,
				"not_subscribed",
				"Subscribe to this session before requesting details or control.",
			);
			return;
		}

		if (request.type === "history") {
			if (!this.#isCurrentSession(request.sessionId)) {
				this.#respondError(actor, request.id, "session_changed", "The session is no longer active.");
				return;
			}
			if (!this.#host.getHistory) {
				this.#respondError(actor, request.id, "history_unavailable", "Older history is unavailable.");
				return;
			}
			const page = await this.#host.getHistory(request.before, request.limit ?? 50, actor);
			const currentBranchRevision =
				page.branchRevision === undefined
					? undefined
					: (this.#host.getBranchRevision?.() ?? this.#host.getSnapshot().branchRevision);
			if (page.stale || (page.branchRevision !== undefined && page.branchRevision !== currentBranchRevision)) {
				this.#respondError(actor, request.id, "history_stale", "The session branch changed. Reload history.");
				return;
			}
			const pageProjection = boundedProjection({
				blocks: page.blocks,
				agents: [],
				todos: [],
				rewindPoints: page.rewindPoints,
			});
			this.#deliver(actor.connectionId, {
				type: "history",
				id: request.id,
				sessionId: request.sessionId,
				blocks: pageProjection.blocks,
				rewindPoints: pageProjection.rewindPoints,
				before: page.before,
				branchRevision: page.branchRevision,
			});
			return;
		}

		if (request.type === "block_text") {
			const currentBranchRevision = this.#host.getBranchRevision?.();
			if (
				!this.#isCurrentSession(request.sessionId) ||
				!this.#host.getBlockText ||
				(request.branchRevision !== undefined &&
					currentBranchRevision !== undefined &&
					request.branchRevision !== currentBranchRevision)
			) {
				this.#respondError(actor, request.id, "text_unavailable", "Message text is unavailable.");
				return;
			}
			const value = this.#host.getBlockText(request.blockId, request.field);
			if (value === undefined) {
				this.#respondError(actor, request.id, "text_unavailable", "Message text is unavailable.");
				return;
			}
			const totalBytes = Buffer.byteLength(value, "utf8");
			const offset = request.offset <= totalBytes ? request.offset : 0;
			const text = utf8ChunkAt(value, offset, request.limit);
			if (text === undefined) {
				this.#respondError(actor, request.id, "invalid_offset", "Message text offset is invalid.");
				return;
			}
			this.#deliver(actor.connectionId, {
				type: "block_text",
				id: request.id,
				sessionId: request.sessionId,
				blockId: request.blockId,
				field: request.field,
				offset,
				totalBytes,
				text,
			});
			return;
		}

		if (request.type === "project_files") {
			if (!this.#isCurrentSession(request.sessionId)) {
				this.#respondError(actor, request.id, "session_changed", "The session is no longer active.");
				return;
			}
			const grant = this.#authorizeControl(actor, request.sessionId);
			if (!grant) {
				this.#respondError(actor, request.id, "read_only", "Project files require approved session control.");
				return;
			}
			if (!this.#host.getProjectFiles) {
				this.#respondError(actor, request.id, "project_files_unavailable", "Project files are unavailable.");
				return;
			}
			const authorization = this.#actionAuthorization(actor, request.sessionId, grant);
			let page: RemoteProjectFilesResult | undefined;
			try {
				page = await this.#host.getProjectFiles(request.path, request.cursor, authorization);
			} catch {
				page = undefined;
			}
			if (!this.#isCurrentSession(request.sessionId)) {
				this.#respondError(
					actor,
					request.id,
					"session_changed",
					"The session changed while loading project files.",
				);
				return;
			}
			if (!this.#hasSubscription(actor, request.sessionId)) {
				this.#respondError(
					actor,
					request.id,
					"not_subscribed",
					"Subscribe to this session before requesting files.",
				);
				return;
			}
			if (!authorization.isAuthorized()) {
				this.#respondError(actor, request.id, "read_only", "Project file access is no longer authorized.");
				return;
			}
			const parentEntries = Array.isArray(page?.entries) ? page.entries.filter(entry => entry?.name === "..") : [];
			if (
				!page ||
				page.path !== request.path ||
				!Array.isArray(page.entries) ||
				page.entries.length > 100 ||
				parentEntries.length > 1 ||
				page.entries.some(
					entry =>
						typeof entry.name !== "string" ||
						!entry.name ||
						Buffer.byteLength(entry.name, "utf8") > 255 ||
						/[\u0000-\u001f\u007f-\u009f]/.test(entry.name) ||
						entry.name === "." ||
						(entry.name === ".." && (!authorization.isOwner || entry.directory !== true)) ||
						entry.name.includes("/") ||
						entry.name.includes("\\") ||
						typeof entry.directory !== "boolean",
				) ||
				(page.nextCursor !== undefined &&
					(!nonEmptyString(page.nextCursor, MAX_PROJECT_FILE_CURSOR_CHARS) || !/^\d+$/.test(page.nextCursor)))
			) {
				this.#respondError(actor, request.id, "project_files_unavailable", "Project files are unavailable.");
				return;
			}
			this.#deliver(actor.connectionId, {
				type: "project_files_result",
				id: request.id,
				sessionId: request.sessionId,
				path: page.path,
				entries: page.entries,
				...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
			});
			return;
		}

		if (request.type === "resume_sessions") {
			if (!this.#isOwner(actor)) {
				this.#respondError(
					actor,
					request.id,
					"owner_required",
					"Only the computer owner can browse saved sessions.",
				);
				return;
			}
			if (!this.#isCurrentSession(request.sessionId)) {
				this.#respondError(actor, request.id, "session_changed", "The session is no longer active.");
				return;
			}
			if (!this.#host.listResumeSessions) {
				this.#respondError(actor, request.id, "resume_unavailable", "Saved sessions are unavailable.");
				return;
			}
			const sessions = await this.#host.listResumeSessions(request.sessionId);
			if (!this.#isCurrentSession(request.sessionId) || !this.#hasSubscription(actor, request.sessionId)) {
				this.#respondError(
					actor,
					request.id,
					"session_changed",
					"The session changed while loading saved sessions.",
				);
				return;
			}
			if (!sessions) {
				this.#respondError(actor, request.id, "resume_unavailable", "Saved sessions are unavailable.");
				return;
			}
			const offset = request.cursor === undefined ? 0 : Number(request.cursor);
			const page = sessions.slice(offset, offset + MAX_RESUME_SESSION_PAGE_SIZE);
			const nextOffset = offset + page.length;
			this.#deliver(actor.connectionId, {
				type: "resume_sessions",
				id: request.id,
				sessionId: request.sessionId,
				sessions: page,
				...(nextOffset < sessions.length ? { nextCursor: String(nextOffset) } : {}),
			});
			return;
		}

		if (request.type === "resume_session") {
			if (!this.#isOwner(actor)) {
				this.#respondAck(actor, request.id, { accepted: false, code: "owner_only" });
				return;
			}
			if (!this.#isCurrentSession(request.sessionId)) {
				this.#respondAck(actor, request.id, { accepted: false, code: "session_changed" });
				return;
			}
			if (this.#host.getStatus().state !== "idle") {
				this.#respondAck(actor, request.id, { accepted: false, code: "session_busy" });
				return;
			}
			if (!this.#host.resumeSession) {
				this.#respondAck(actor, request.id, { accepted: false, code: "resume_unavailable" });
				return;
			}
			const accepted = await this.#host.resumeSession(request.sessionId, request.targetSessionId);
			this.#onHostChanged();
			this.#respondAck(actor, request.id, {
				accepted,
				...(!accepted ? { code: "resume_unavailable" } : {}),
			});
			return;
		}

		if (request.type === "attachment") {
			if (
				!this.#isCurrentSession(request.sessionId) ||
				!this.#host.getAttachment ||
				request.offset % UPLOAD_CHUNK_BYTES !== 0
			) {
				this.#respondError(
					actor,
					request.id,
					"attachment_unavailable",
					"Attachment is not available in this session.",
				);
				return;
			}
			const attachment = await this.#host.getAttachment(request.attachmentId, request.offset, UPLOAD_CHUNK_BYTES);
			if (
				!attachment ||
				attachment.size <= 0 ||
				attachment.size > MAX_TRANSFER_BYTES ||
				request.offset >= attachment.size ||
				!isImageMime(attachment.mime)
			) {
				this.#respondError(
					actor,
					request.id,
					"attachment_unavailable",
					"Attachment is not available in this session.",
				);
				return;
			}
			const expectedLength = Math.min(UPLOAD_CHUNK_BYTES, attachment.size - request.offset);
			if (attachment.bytes.byteLength !== expectedLength) {
				this.#respondError(actor, request.id, "attachment_unavailable", "Attachment chunk is unavailable.");
				return;
			}
			this.#deliver(actor.connectionId, {
				type: "attachment_chunk",
				id: request.id,
				sessionId: request.sessionId,
				attachmentId: request.attachmentId,
				mime: attachment.mime,
				size: attachment.size,
				offset: request.offset,
				data: Buffer.from(attachment.bytes).toString("base64"),
			});
			return;
		}

		if (request.type === "file_download") {
			if (!this.#isOwner(actor)) {
				this.#respondError(actor, request.id, "owner_only", "Only the computer owner can download local files.");
				return;
			}
			if (!this.#isCurrentSession(request.sessionId) || !this.#host.getLocalFile) {
				this.#respondError(actor, request.id, "file_unavailable", "The local file is unavailable.");
				return;
			}
			let file: RemoteLocalFileChunk | undefined;
			try {
				file = await this.#host.getLocalFile(request.path, request.offset, UPLOAD_CHUNK_BYTES);
			} catch {
				file = undefined;
			}
			if (
				!this.#isCurrentSession(request.sessionId) ||
				!this.#hasSubscription(actor, request.sessionId) ||
				!file ||
				!isFileName(file.name) ||
				!isFileMime(file.mime) ||
				!Number.isSafeInteger(file.size) ||
				file.size < 0 ||
				file.size > MAX_TRANSFER_BYTES ||
				!nonEmptyString(file.version, 256) ||
				request.offset > file.size ||
				(request.offset === file.size && file.size !== 0)
			) {
				this.#respondError(actor, request.id, "file_unavailable", "The local file is unavailable.");
				return;
			}
			const expectedLength = file.size === 0 ? 0 : Math.min(UPLOAD_CHUNK_BYTES, file.size - request.offset);
			if (file.bytes.byteLength !== expectedLength) {
				this.#respondError(actor, request.id, "file_unavailable", "The local file is unavailable.");
				return;
			}
			this.#deliver(actor.connectionId, {
				type: "file_download_chunk",
				id: request.id,
				sessionId: request.sessionId,
				path: request.path,
				name: file.name,
				mime: file.mime,
				size: file.size,
				version: file.version,
				offset: request.offset,
				data: Buffer.from(file.bytes).toString("base64"),
			});
			return;
		}

		if (request.type === "image_cancel" || request.type === "file_cancel") {
			const upload = this.#uploads.get(request.transferId);
			if (upload && !this.#uploadBelongsTo(upload, actor)) {
				this.#respondAck(actor, request.id, { accepted: false, code: "transfer_not_found" });
				return;
			}
			if (upload) this.#removeUpload(request.transferId);
			this.#respondAck(actor, request.id, { accepted: true });
			return;
		}

		if (request.type === "image_begin") {
			this.#beginImageUpload(actor, request);
			return;
		}

		if (request.type === "image_chunk") {
			this.#appendImageChunk(actor, request);
			return;
		}

		if (request.type === "file_begin") {
			this.#beginFileUpload(actor, request);
			return;
		}

		if (request.type === "file_chunk") {
			this.#appendFileChunk(actor, request);
			return;
		}

		if (request.type === "control_open") {
			if (!this.#isOwner(actor)) {
				this.#respondAck(actor, request.id, { accepted: false, code: "owner_only" });
				return;
			}
			if (!this.#isCurrentSession(request.sessionId)) {
				this.#respondAck(actor, request.id, { accepted: false, code: "session_changed" });
				return;
			}
			this.#setControlOpen(request.open);
			this.#respondAck(actor, request.id, { accepted: true });
			return;
		}

		if (request.type === "control_request") {
			this.#handleControlRequest(actor, request);
			return;
		}

		if (request.type === "control_decide") {
			if (!this.#isOwner(actor)) {
				this.#respondAck(actor, request.id, { accepted: false, code: "owner_only" });
				return;
			}
			const pending = this.#requests.get(request.requestId);
			if (!pending || pending.sessionId !== request.sessionId || !this.#isCurrentSession(request.sessionId)) {
				this.#respondAck(actor, request.id, { accepted: false, code: "request_resolved" });
				return;
			}
			this.#resolveControlRequest(pending, request.decision);
			this.#respondAck(actor, request.id, { accepted: true });
			return;
		}

		if (request.type === "control_revoke") {
			if (!this.#isOwner(actor)) {
				this.#respondAck(actor, request.id, { accepted: false, code: "owner_only" });
				return;
			}
			const grant = this.#grants.get(request.grantId);
			if (!grant || grant.sessionId !== request.sessionId || !this.#isCurrentSession(request.sessionId)) {
				this.#respondAck(actor, request.id, { accepted: false, code: "grant_not_found" });
				return;
			}
			this.#revokeGrant(grant, "revoked");
			this.#respondAck(actor, request.id, { accepted: true });
			return;
		}

		if (request.type === "action") {
			await this.#handleAction(actor, request);
		}
	}

	#beginImageUpload(actor: RemoteActor, request: Extract<RemoteRequest, { type: "image_begin" }>): void {
		if (!this.#isCurrentSession(request.sessionId)) {
			this.#respondError(actor, request.id, "session_changed", "The session is no longer active.");
			return;
		}
		const grant = this.#authorizeControl(actor, request.sessionId);
		if (!grant) {
			this.#respondError(actor, request.id, "read_only", "Control has not been approved for this device.");
			return;
		}
		if (this.#uploads.size >= MAX_UPLOADS || this.#reservedUploadBytes + request.size > MAX_UPLOAD_BYTES) {
			this.#respondError(actor, request.id, "upload_budget_exceeded", "Image upload capacity is full.");
			return;
		}
		const transferId = randomUUID();
		const upload: StagedUpload = {
			actor,
			sessionId: request.sessionId,
			grantId: this.#isOwner(actor) ? undefined : grant.grant.grantId,
			kind: "image",
			mime: request.mime,
			name: request.name,
			size: request.size,
			bytes: new Uint8Array(request.size),
			nextOffset: 0,
			timer: setTimeout(() => this.#removeUpload(transferId), UPLOAD_IDLE_MS),
		};
		this.#uploads.set(transferId, upload);
		this.#reservedUploadBytes += request.size;
		this.#deliver(actor.connectionId, {
			type: "image_upload",
			id: request.id,
			sessionId: request.sessionId,
			transferId,
			nextOffset: 0,
		});
	}

	#beginFileUpload(actor: RemoteActor, request: Extract<RemoteRequest, { type: "file_begin" }>): void {
		if (!this.#isCurrentSession(request.sessionId)) {
			this.#respondError(actor, request.id, "session_changed", "The session is no longer active.");
			return;
		}
		const grant = this.#authorizeControl(actor, request.sessionId);
		if (!grant) {
			this.#respondError(actor, request.id, "read_only", "Control has not been approved for this device.");
			return;
		}
		if (this.#uploads.size >= MAX_UPLOADS || this.#reservedUploadBytes + request.size > MAX_UPLOAD_BYTES) {
			this.#respondError(actor, request.id, "upload_budget_exceeded", "File upload capacity is full.");
			return;
		}
		const transferId = randomUUID();
		const upload: StagedUpload = {
			actor,
			sessionId: request.sessionId,
			grantId: this.#isOwner(actor) ? undefined : grant.grant.grantId,
			kind: "file",
			mime: request.mime,
			name: request.name,
			size: request.size,
			bytes: new Uint8Array(request.size),
			nextOffset: 0,
			timer: setTimeout(() => this.#removeUpload(transferId), UPLOAD_IDLE_MS),
		};
		this.#uploads.set(transferId, upload);
		this.#reservedUploadBytes += request.size;
		this.#deliver(actor.connectionId, {
			type: "file_upload",
			id: request.id,
			sessionId: request.sessionId,
			transferId,
			nextOffset: 0,
		});
	}

	#appendImageChunk(actor: RemoteActor, request: Extract<RemoteRequest, { type: "image_chunk" }>): void {
		const upload = this.#uploads.get(request.transferId);
		if (!upload || upload.kind !== "image" || !this.#uploadBelongsTo(upload, actor)) {
			this.#respondError(actor, request.id, "transfer_not_found", "The image transfer is unavailable.");
			return;
		}
		if (!this.#uploadIsAuthorized(upload, actor, request.sessionId)) {
			this.#removeUpload(request.transferId);
			this.#respondError(actor, request.id, "read_only", "The image upload is no longer authorized.");
			return;
		}
		const chunk = decodeUploadChunk(request.data);
		const expectedLength = Math.min(UPLOAD_CHUNK_BYTES, upload.size - upload.nextOffset);
		if (
			request.offset !== upload.nextOffset ||
			!chunk ||
			chunk.byteLength !== expectedLength ||
			expectedLength <= 0
		) {
			this.#removeUpload(request.transferId);
			this.#respondError(actor, request.id, "invalid_image_chunk", "Image chunk offset or size is invalid.");
			return;
		}
		upload.bytes.set(chunk, request.offset);
		upload.nextOffset += chunk.byteLength;
		this.#touchUpload(request.transferId, upload);
		this.#deliver(actor.connectionId, {
			type: "image_upload",
			id: request.id,
			sessionId: request.sessionId,
			transferId: request.transferId,
			nextOffset: upload.nextOffset,
		});
	}

	#appendFileChunk(actor: RemoteActor, request: Extract<RemoteRequest, { type: "file_chunk" }>): void {
		const upload = this.#uploads.get(request.transferId);
		if (!upload || upload.kind !== "file" || !this.#uploadBelongsTo(upload, actor)) {
			this.#respondError(actor, request.id, "transfer_not_found", "The file transfer is unavailable.");
			return;
		}
		if (!this.#uploadIsAuthorized(upload, actor, request.sessionId)) {
			this.#removeUpload(request.transferId);
			this.#respondError(actor, request.id, "read_only", "The file upload is no longer authorized.");
			return;
		}
		const chunk = decodeUploadChunk(request.data);
		const expectedLength = Math.min(UPLOAD_CHUNK_BYTES, upload.size - upload.nextOffset);
		if (
			request.offset !== upload.nextOffset ||
			!chunk ||
			chunk.byteLength !== expectedLength ||
			expectedLength <= 0
		) {
			this.#removeUpload(request.transferId);
			this.#respondError(actor, request.id, "invalid_file_chunk", "File chunk offset or size is invalid.");
			return;
		}
		upload.bytes.set(chunk, request.offset);
		upload.nextOffset += chunk.byteLength;
		this.#touchUpload(request.transferId, upload);
		this.#deliver(actor.connectionId, {
			type: "file_upload",
			id: request.id,
			sessionId: request.sessionId,
			transferId: request.transferId,
			nextOffset: upload.nextOffset,
		});
	}

	#uploadBelongsTo(upload: StagedUpload, actor: RemoteActor): boolean {
		return (
			upload.actor.connectionId === actor.connectionId &&
			upload.actor.deviceId === actor.deviceId &&
			upload.actor.identityId === actor.identityId
		);
	}

	#uploadIsAuthorized(upload: StagedUpload, actor: RemoteActor, sessionId: string): boolean {
		if (
			!this.#uploadBelongsTo(upload, actor) ||
			upload.sessionId !== sessionId ||
			!this.#isCurrentSession(sessionId) ||
			!this.#hasSubscription(actor, sessionId)
		) {
			return false;
		}
		const grant = this.#authorizeControl(actor, sessionId);
		if (!grant) return false;
		return this.#isOwner(actor) ? upload.grantId === undefined : upload.grantId === grant.grant.grantId;
	}

	#touchUpload(transferId: string, upload: StagedUpload): void {
		clearTimeout(upload.timer);
		upload.timer = setTimeout(() => this.#removeUpload(transferId), UPLOAD_IDLE_MS);
	}

	#removeUpload(transferId: string): void {
		const upload = this.#uploads.get(transferId);
		if (!upload) return;
		clearTimeout(upload.timer);
		this.#uploads.delete(transferId);
		this.#reservedUploadBytes = Math.max(0, this.#reservedUploadBytes - upload.size);
	}

	#clearUploads(predicate: (upload: StagedUpload) => boolean = () => true): void {
		for (const [transferId, upload] of this.#uploads) {
			if (predicate(upload)) this.#removeUpload(transferId);
		}
	}

	#handleControlRequest(actor: RemoteActor, request: Extract<RemoteRequest, { type: "control_request" }>): void {
		if (!this.#isCurrentSession(request.sessionId)) {
			this.#respondAck(actor, request.id, { accepted: false, code: "session_changed" });
			return;
		}
		if (this.#isOwner(actor)) {
			this.#respondAck(actor, request.id, { accepted: false, code: "owner_already_controls" });
			return;
		}
		const existing = this.#requests.get(request.id);
		if (existing) {
			if (existing.actor.deviceId === actor.deviceId && existing.actor.identityId === actor.identityId) {
				this.#respondAck(actor, request.id, { accepted: true });
			} else {
				this.#respondAck(actor, request.id, { accepted: false, code: "request_id_conflict" });
			}
			return;
		}
		const resolved = this.#ledger.controlRequests.get(request.id);
		if (resolved) {
			if (resolved.actor.deviceId !== actor.deviceId || resolved.actor.identityId !== actor.identityId) {
				this.#respondAck(actor, request.id, { accepted: false, code: "request_id_conflict" });
				return;
			}
			this.#respondAck(actor, request.id, { accepted: true });
			this.#deliver(actor.connectionId, {
				type: "control_decision",
				sessionId: request.sessionId,
				requestId: request.id,
				decision: resolved.decision,
			});
			return;
		}
		if (this.#activeGrantFor(actor, request.sessionId)) {
			this.#respondAck(actor, request.id, { accepted: false, code: "already_controlled" });
			return;
		}
		const devicePending = [...this.#requests.values()].some(
			pending =>
				pending.sessionId === request.sessionId &&
				pending.actor.identityId === actor.identityId &&
				pending.actor.deviceId === actor.deviceId,
		);
		if (devicePending) {
			this.#respondAck(actor, request.id, { accepted: false, code: "request_pending" });
			return;
		}
		if (this.#controlOpen) {
			const controlRequest: RemoteControlRequest = {
				requestId: request.id,
				deviceId: actor.deviceId,
				name: actor.name,
				action: request.action,
				expiresAt: Date.now() + CONTROL_REQUEST_TTL_MS,
			};
			const pending: PendingControlRequest = {
				actor,
				request: controlRequest,
				sessionId: request.sessionId,
				timer: setTimeout(() => this.#expireControlRequest(request.id), CONTROL_REQUEST_TTL_MS),
			};
			this.#requests.set(request.id, pending);
			this.#respondAck(actor, request.id, { accepted: true });
			this.#resolveControlRequest(pending, "allow_session", "open");
			return;
		}
		if (this.#requests.size >= MAX_CONTROL_REQUESTS) {
			this.#respondAck(actor, request.id, { accepted: false, code: "too_many_requests" });
			return;
		}
		const controlRequest: RemoteControlRequest = {
			requestId: request.id,
			deviceId: actor.deviceId,
			name: actor.name,
			action: request.action,
			expiresAt: Date.now() + CONTROL_REQUEST_TTL_MS,
		};
		const pending: PendingControlRequest = {
			actor,
			request: controlRequest,
			sessionId: request.sessionId,
			timer: setTimeout(() => this.#expireControlRequest(request.id), CONTROL_REQUEST_TTL_MS),
		};
		this.#requests.set(request.id, pending);
		this.#deliver(actor.connectionId, { type: "ack", id: request.id, accepted: true });
		this.#host.onControlRequest?.({ request: controlRequest, actor });
		this.#broadcastControlRequest(controlRequest);
		this.#sendFrame({
			v: 1,
			type: "notify",
			kind: "control_request",
			sessionId: request.sessionId,
			recipient: "owner",
			requestId: request.id,
		});
		this.#notifyControlStateChanged();
	}

	async #handleAction(actor: RemoteActor, request: Extract<RemoteRequest, { type: "action" }>): Promise<void> {
		const key = `${actor.deviceId}\u0000${request.id}`;
		const cached = this.#ledger.actions.get(key);
		if (cached) {
			if (
				cached.identityId !== actor.identityId ||
				cached.deviceId !== actor.deviceId ||
				cached.instanceId !== this.#instanceId ||
				cached.sessionId !== request.sessionId
			) {
				this.#respondAck(actor, request.id, {
					accepted: false,
					code: "action_id_conflict",
					message: "This action ID belongs to another session.",
				});
				return;
			}
			this.#respondAck(actor, request.id, await cached.result);
			return;
		}
		const resultDeferred = Promise.withResolvers<ActionResult>();
		const entry = {
			identityId: actor.identityId,
			deviceId: actor.deviceId,
			instanceId: this.#instanceId,
			sessionId: request.sessionId,
			result: resultDeferred.promise,
		};
		let accepted = false;
		const accept = () => {
			accepted = true;
			resultDeferred.resolve({ accepted: true });
		};
		this.#rememberAction(key, entry);
		void this.#applyAction(actor, request.sessionId, request.action, accept).then(
			result => {
				if (!accepted) resultDeferred.resolve(result);
			},
			() => {
				if (!accepted) {
					resultDeferred.resolve({
						accepted: false,
						code: "action_rejected",
						message: "The desktop could not apply this action.",
					});
				}
			},
		);
		this.#respondAck(actor, request.id, await entry.result);
	}

	async #applyAction(
		actor: RemoteActor,
		targetSessionId: string,
		action: RemoteAction,
		onAccepted: () => void,
	): Promise<ActionResult> {
		if (!this.#isCurrentSession(targetSessionId)) {
			return { accepted: false, code: "session_changed", message: "The session is no longer active." };
		}
		if (action.kind === "close_instance") {
			if (!this.#isOwner(actor)) {
				return {
					accepted: false,
					code: "owner_only",
					message: "Only the computer owner can close this instance.",
				};
			}
			if (!this.#host.requestCloseInstance) {
				return {
					accepted: false,
					code: "close_unavailable",
					message: "This OMP instance cannot be closed remotely.",
				};
			}
			if (this.#closeInstanceRequested) return { accepted: true };
			let closing: Promise<void> | false;
			try {
				closing = this.#host.requestCloseInstance();
			} catch {
				return {
					accepted: false,
					code: "action_rejected",
					message: "The OMP instance could not start closing.",
				};
			}
			if (closing === false) {
				return {
					accepted: false,
					code: "close_unavailable",
					message: "This OMP instance could not start closing.",
				};
			}
			this.#closeInstanceRequested = true;
			void closing.then(
				() => {
					this.#closeInstanceRequested = false;
				},
				() => {
					this.#closeInstanceRequested = false;
				},
			);
			onAccepted();
			return { accepted: true };
		}
		const grant = this.#authorizeControl(actor, targetSessionId);
		if (!grant)
			return { accepted: false, code: "read_only", message: "Control has not been approved for this device." };
		if (action.kind === "new_session") {
			if ("openMode" in grant && grant.openMode) {
				return {
					accepted: false,
					code: "explicit_grant_required",
					message: "Starting a new session requires explicit owner approval.",
				};
			}
			if (this.#pendingNewSession) {
				return { accepted: false, code: "new_session_in_progress", message: "A new session is already starting." };
			}
			const inheritGrantId = this.#isOwner(actor) ? undefined : grant.grant.grantId;
			const pending: PendingRemoteNewSession = {
				sourceSessionId: targetSessionId,
				candidateSessionIds: new Set(),
				...(inheritGrantId ? { grantId: inheritGrantId } : {}),
			};
			this.#pendingNewSession = pending;
			let adopted = false;
			try {
				const authorization = this.#actionAuthorization(actor, targetSessionId, grant);
				const createdSessionId = await this.#host.createSession(actor, authorization);
				this.#onHostChanged();
				if (!createdSessionId)
					return { accepted: false, code: "session_cancelled", message: "The new session was cancelled." };
				if (createdSessionId === targetSessionId || this.#host.getSessionId() !== createdSessionId) {
					return { accepted: false, code: "session_not_created", message: "The new session did not start." };
				}
				pending.candidateSessionIds.add(createdSessionId);
				if (inheritGrantId) {
					const active = this.#grants.get(inheritGrantId);
					if (
						active?.sessionId === targetSessionId &&
						(active.grant.expiresAt === undefined || active.grant.expiresAt > Date.now())
					) {
						this.#adoptNewSession(createdSessionId, inheritGrantId, actor);
						adopted = true;
					}
				}
				return { accepted: true };
			} finally {
				if (this.#pendingNewSession === pending) this.#pendingNewSession = undefined;
				if (inheritGrantId && !adopted && pending.candidateSessionIds.size > 0) {
					const active = this.#grants.get(inheritGrantId);
					if (active) this.#revokeGrant(active, "session_changed");
				}
			}
		}
		// Rights are checked immediately before the host applies the operation;
		// queued/steered input therefore cannot bypass an expired or revoked grant.
		if (!this.#authorizeControl(actor, targetSessionId)) {
			return { accepted: false, code: "grant_expired", message: "Control is no longer active." };
		}
		const resolved = this.#resolveActionAttachments(actor, targetSessionId, action);
		if (!resolved.action) return { accepted: false, code: resolved.code, message: resolved.message };
		if (!this.#authorizeControl(actor, targetSessionId)) {
			return { accepted: false, code: "grant_expired", message: "Control is no longer active." };
		}
		try {
			await this.#host.applyAction(
				resolved.action,
				actor,
				this.#actionAuthorization(actor, targetSessionId, grant),
				onAccepted,
			);
			return { accepted: true };
		} catch (error) {
			return {
				accepted: false,
				code: "action_rejected",
				message:
					action.kind === "goal" && error instanceof Error
						? truncateUtf8(error.message, 512)
						: "The desktop could not apply this action.",
			};
		}
	}

	#resolveActionAttachments(
		actor: RemoteActor,
		sessionId: string,
		action: RemoteAction,
	): { action: RemoteSessionAction } | { code: string; message: string; action?: undefined } {
		if (
			action.kind === "interrupt" ||
			action.kind === "new_session" ||
			action.kind === "ask" ||
			action.kind === "model" ||
			action.kind === "effort" ||
			action.kind === "goal" ||
			action.kind === "set_imagine" ||
			action.kind === "global_fast" ||
			action.kind === "prompt_preset" ||
			(action.kind === "btw" && (action.operation === "history" || action.operation === "cancel")) ||
			action.kind === "compact" ||
			action.kind === "rewind"
		) {
			return { action };
		}
		const isBtwInput = action.kind === "btw" && (action.operation === "ask" || action.operation === "follow_up");
		if (!isBtwInput && action.kind !== "send" && action.kind !== "steer" && action.kind !== "queue") {
			return { code: "invalid_action", message: "This action cannot carry attachments." };
		}
		const imageReferences = action.images ?? [];
		const fileReferences =
			action.kind === "send" || action.kind === "steer" || action.kind === "queue" ? (action.files ?? []) : [];
		if (imageReferences.length + fileReferences.length === 0) {
			if (action.kind === "btw") return { action: { ...action, images: undefined } };
			return { action: { kind: action.kind, text: action.text } };
		}
		if (imageReferences.length + fileReferences.length > MAX_UPLOADS) {
			return { code: "upload_budget_exceeded", message: "Too many file transfers were attached." };
		}
		const seen = new Set<string>();
		const imageUploads: StagedUpload[] = [];
		const fileUploads: StagedUpload[] = [];
		const transferIds: string[] = [];
		let totalBytes = 0;
		for (const reference of imageReferences) {
			if (seen.has(reference.transferId)) {
				return { code: "duplicate_transfer", message: "An attachment transfer was referenced more than once." };
			}
			seen.add(reference.transferId);
			transferIds.push(reference.transferId);
			const upload = this.#uploads.get(reference.transferId);
			if (!upload || upload.kind !== "image" || !this.#uploadBelongsTo(upload, actor)) {
				return { code: "transfer_not_found", message: "An image transfer is unavailable." };
			}
			if (!this.#uploadIsAuthorized(upload, actor, sessionId)) {
				this.#removeUpload(reference.transferId);
				return { code: "read_only", message: "The image upload is no longer authorized." };
			}
			if (upload.nextOffset !== upload.size) {
				return { code: "image_incomplete", message: "An image upload is not complete." };
			}
			totalBytes += upload.size;
			if (totalBytes > MAX_UPLOAD_BYTES) {
				return { code: "upload_budget_exceeded", message: "Attachments exceed the per-action limit." };
			}
			imageUploads.push(upload);
		}
		for (const reference of fileReferences) {
			if (seen.has(reference.transferId)) {
				return { code: "duplicate_transfer", message: "An attachment transfer was referenced more than once." };
			}
			seen.add(reference.transferId);
			transferIds.push(reference.transferId);
			const upload = this.#uploads.get(reference.transferId);
			if (!upload || upload.kind !== "file" || !this.#uploadBelongsTo(upload, actor)) {
				return { code: "transfer_not_found", message: "A file transfer is unavailable." };
			}
			if (!this.#uploadIsAuthorized(upload, actor, sessionId)) {
				this.#removeUpload(reference.transferId);
				return { code: "read_only", message: "The file upload is no longer authorized." };
			}
			if (upload.nextOffset !== upload.size) {
				return { code: "file_incomplete", message: "A file upload is not complete." };
			}
			totalBytes += upload.size;
			if (totalBytes > MAX_UPLOAD_BYTES) {
				return { code: "upload_budget_exceeded", message: "Attachments exceed the per-action limit." };
			}
			fileUploads.push(upload);
		}
		const images = imageUploads.map(upload => ({ mime: upload.mime, bytes: upload.bytes }));
		const files = fileUploads.map(upload => ({
			mime: upload.mime,
			name: upload.name ?? "attachment",
			bytes: upload.bytes,
		}));
		for (const transferId of transferIds) this.#removeUpload(transferId);
		if (action.kind === "btw") {
			return { action: { ...action, images: images.length > 0 ? images : undefined } };
		}
		return {
			action: {
				kind: action.kind,
				text: action.text,
				...(images.length > 0 ? { images } : {}),
				...(files.length > 0 ? { files } : {}),
			},
		};
	}

	#resolveControlRequest(
		pending: PendingControlRequest,
		decision: "allow_10m" | "allow_session" | "deny",
		source?: "open",
	): void {
		const { request, actor } = pending;
		if (!this.#requests.delete(request.requestId)) return;
		clearTimeout(pending.timer);
		let controlDecision: "allow_10m" | "allow_session" | "deny" | "expired" = decision;
		if (Date.now() >= request.expiresAt || !this.#isCurrentSession(pending.sessionId)) {
			controlDecision = "expired";
		}
		this.#rememberControlRequestResult(request.requestId, actor, controlDecision);
		if (controlDecision === "allow_10m" || controlDecision === "allow_session") {
			for (const existing of this.#grants.values()) {
				if (
					existing.sessionId === pending.sessionId &&
					existing.actor.identityId === actor.identityId &&
					existing.actor.deviceId === actor.deviceId
				) {
					this.#revokeGrant(existing, "revoked");
				}
			}
			const expiresAt = controlDecision === "allow_10m" ? Date.now() + 10 * 60_000 : undefined;
			const grant: RemoteGrant = {
				grantId: randomUUID(),
				deviceId: actor.deviceId,
				name: actor.name,
				expiresAt,
				...(source ? { source } : {}),
			};
			const active: ActiveGrant = {
				actor,
				grant,
				sessionId: pending.sessionId,
				openMode: source === "open",
				pendingActions: new Set(),
			};
			if (expiresAt) {
				active.timer = setTimeout(() => this.#revokeGrant(active, "expired"), Math.max(0, expiresAt - Date.now()));
			}
			this.#grants.set(grant.grantId, active);
		}
		this.#deliver(actor.connectionId, {
			type: "control_decision",
			sessionId: pending.sessionId,
			requestId: request.requestId,
			decision: controlDecision,
		});
		if (controlDecision === "allow_10m" || controlDecision === "allow_session") {
			const grant = [...this.#grants.values()].find(
				item => item.actor.deviceId === actor.deviceId && item.sessionId === pending.sessionId,
			);
			if (grant)
				this.#deliver(actor.connectionId, {
					type: "rights",
					sessionId: pending.sessionId,
					rights: this.#rightsFor(actor, pending.sessionId),
				});
		}
		this.#sendFrame({
			v: 1,
			type: "notify",
			kind: "control_decision",
			sessionId: pending.sessionId,
			recipient: "owner",
			requestId: request.requestId,
		});
		this.#broadcastControlDecision(pending.sessionId, request.requestId, controlDecision);
		this.#updateSubscriptionRights();
		this.#notifyControlStateChanged();
	}

	#expireControlRequest(requestId: string): void {
		const pending = this.#requests.get(requestId);
		if (!pending) return;
		this.#requests.delete(requestId);
		this.#rememberControlRequestResult(requestId, pending.actor, "expired");
		this.#deliver(pending.actor.connectionId, {
			type: "control_decision",
			sessionId: pending.sessionId,
			requestId,
			decision: "expired",
		});
		this.#broadcastControlDecision(pending.sessionId, requestId, "expired");
		this.#notifyControlStateChanged();
	}

	#setControlOpen(open: boolean): void {
		const sessionId = this.#host.getSessionId();
		if (!sessionId || sessionId !== this.#sessionId || this.#controlOpen === open) return;
		this.#controlOpen = open;
		if (open) {
			for (const pending of this.#requests.values()) {
				if (pending.sessionId === sessionId) this.#resolveControlRequest(pending, "allow_session", "open");
			}
		} else {
			for (const grant of this.#grants.values()) {
				if (grant.sessionId === sessionId && grant.openMode) this.#revokeGrant(grant, "revoked");
			}
		}
		this.#publishControlState(sessionId, open);
	}

	#publishControlState(sessionId: string, open: boolean): void {
		this.#host.onControlOpenChanged?.(sessionId, open);
		for (const [connectionId, subscription] of this.#subscriptions) {
			if (subscription.sessionId === sessionId) {
				this.#deliver(connectionId, { type: "control_state", sessionId, open });
			}
		}
	}

	#revokeGrant(grant: ActiveGrant, reason: "revoked" | "expired" | "session_changed"): void {
		if (!this.#grants.delete(grant.grant.grantId)) return;
		if (grant.timer) clearTimeout(grant.timer);
		this.#cancelGrantActions(grant);
		this.#clearUploads(upload => upload.grantId === grant.grant.grantId);
		this.#deliver(grant.actor.connectionId, {
			type: "rights",
			sessionId: grant.sessionId,
			rights: { mode: "read" },
		});
		this.#updateSubscriptionRights();
		this.#notifyControlStateChanged();
		if (reason === "expired") {
			this.#sendFrame({
				v: 1,
				type: "notify",
				kind: "control_decision",
				sessionId: grant.sessionId,
				recipient: "device",
				deviceId: grant.actor.deviceId,
			});
		}
	}

	#onHostChanged(): void {
		if (this.#disposed) return;
		const nextSessionId = this.#host.getSessionId();
		if (nextSessionId !== this.#sessionId) {
			const previousSessionId = this.#sessionId;
			if (this.#registrationId) {
				this.#registrationId = undefined;
				this.#onRegistrationResult?.(
					previousSessionId ?? "",
					new Error("The OMP session changed before relay instance registration completed."),
				);
			}
			this.#registered = false;
			const pendingNewSession = this.#pendingNewSession;
			const preserveForRemoteNew =
				!!nextSessionId &&
				!!pendingNewSession &&
				(pendingNewSession.sourceSessionId === previousSessionId ||
					(previousSessionId !== undefined && pendingNewSession.candidateSessionIds.has(previousSessionId)));
			if (preserveForRemoteNew) pendingNewSession!.candidateSessionIds.add(nextSessionId!);
			if (this.#syncTimer) clearTimeout(this.#syncTimer);
			this.#syncTimer = undefined;
			this.#clearUploads();
			const wasOpen = this.#controlOpen;
			this.#controlOpen = false;
			if (wasOpen && previousSessionId) this.#publishControlState(previousSessionId, false);
			this.#sessionId = nextSessionId;
			const nextStatus = nextSessionId ? this.#host.getStatus() : undefined;
			this.#lastStatus = nextStatus;
			const hasProjectionSubscribers =
				!!nextSessionId &&
				[...this.#subscriptions.values()].some(subscription =>
					preserveForRemoteNew
						? subscription.sessionId === previousSessionId
						: subscription.sessionId === nextSessionId,
				);
			const sharedProjection = hasProjectionSubscribers ? boundedProjection(this.#host.getSnapshot()) : undefined;
			this.#lastAskId = sharedProjection
				? sharedProjection.ask?.askId
				: nextSessionId
					? this.#host.getAskId
						? this.#host.getAskId()
						: this.#host.getSnapshot().ask?.askId
					: undefined;
			this.#cancelOwnerActions(nextSessionId);
			for (const grant of this.#grants.values()) {
				if (!grant.openMode && preserveForRemoteNew && grant.grant.grantId === pendingNewSession?.grantId) {
					continue;
				}
				this.#revokeGrant(grant, "session_changed");
			}
			for (const [requestId, pending] of this.#requests) {
				clearTimeout(pending.timer);
				this.#rememberControlRequestResult(requestId, pending.actor, "expired");
				this.#deliver(pending.actor.connectionId, {
					type: "control_decision",
					sessionId: pending.sessionId,
					requestId,
					decision: "expired",
				});
				this.#broadcastControlDecision(pending.sessionId, requestId, "expired");
			}
			this.#requests.clear();
			if (preserveForRemoteNew && nextSessionId && sharedProjection && nextStatus) {
				for (const [connectionId, subscription] of this.#subscriptions) {
					if (subscription.sessionId !== previousSessionId) continue;
					subscription.sessionId = nextSessionId;
					subscription.seq = 0;
					const projection = this.#projectionFor(subscription.actor, sharedProjection);
					subscription.projection = projection;
					subscription.status = nextStatus;
					this.#deliver(connectionId, {
						type: "snapshot",
						sessionId: nextSessionId,
						seq: subscription.seq,
						...projection,
						status: nextStatus,
						rights: this.#rightsFor(subscription.actor, nextSessionId),
						controlOpen: this.#controlOpen,
					});
				}
			} else {
				for (const [connectionId, subscription] of this.#subscriptions) {
					if (nextSessionId && sharedProjection && nextStatus && subscription.sessionId === nextSessionId) {
						const projection = this.#projectionFor(subscription.actor, sharedProjection);
						subscription.seq++;
						subscription.projection = projection;
						subscription.status = nextStatus;
						this.#deliver(connectionId, {
							type: "snapshot",
							sessionId: nextSessionId,
							seq: subscription.seq,
							...projection,
							status: nextStatus,
							rights: this.#rightsFor(subscription.actor, nextSessionId),
							controlOpen: this.#controlOpen,
							controlRequests: this.#isOwner(subscription.actor)
								? [...this.#requests.values()].map(pending => pending.request)
								: undefined,
						});
						continue;
					}
					this.#deliver(connectionId, {
						type: "rights",
						sessionId: subscription.sessionId,
						rights: this.#rightsFor(subscription.actor, subscription.sessionId),
					});
					this.#subscriptions.delete(connectionId);
				}
			}
			this.#host.onControlStateChanged?.(
				[],
				[...this.#grants.values()].map(grant => grant.grant),
			);
			if (!nextSessionId) return;
		}
		if (!this.#registered) this.start();
		if (!this.#registered) return;
		if (this.#syncTimer) return;
		this.#syncTimer = setTimeout(() => {
			this.#syncTimer = undefined;
			this.#flushHostState();
		}, 50);
	}

	#flushHostState(): void {
		if (this.#disposed || !this.#registered) return;
		const nextStatus = this.#host.getStatus();
		this.#sendFrame({ v: 1, type: "status", status: nextStatus });
		const currentSessionId = this.#host.getSessionId();
		if (!currentSessionId) return;
		const subscriptions = [...this.#subscriptions].filter(
			([, subscription]) => subscription.sessionId === currentSessionId,
		);
		const sharedProjection =
			subscriptions.length === 0 && (this.#host.getAskId !== undefined || nextStatus.state === "idle")
				? undefined
				: boundedProjection(this.#host.getSnapshot());
		const nextAskId = sharedProjection ? sharedProjection.ask?.askId : this.#host.getAskId?.();
		if (nextAskId && nextAskId !== this.#lastAskId) {
			this.#sendFrame({
				v: 1,
				type: "notify",
				kind: "ask",
				sessionId: currentSessionId,
				recipient: "all",
			});
		}
		if (
			this.#lastStatus?.sessionId === currentSessionId &&
			this.#lastStatus.state !== "idle" &&
			nextStatus.state === "idle"
		) {
			this.#sendFrame({
				v: 1,
				type: "notify",
				kind: "complete",
				sessionId: currentSessionId,
				recipient: "all",
			});
		}
		this.#lastStatus = nextStatus;
		this.#lastAskId = nextAskId;
		if (!sharedProjection) return;
		for (const [connectionId, subscription] of subscriptions) {
			const nextProjection = this.#projectionFor(subscription.actor, sharedProjection);
			if (subscription.projection.branchRevision !== nextProjection.branchRevision) {
				subscription.seq++;
				subscription.projection = nextProjection;
				subscription.status = nextStatus;
				this.#deliver(connectionId, {
					type: "snapshot",
					sessionId: currentSessionId,
					seq: subscription.seq,
					...nextProjection,
					status: nextStatus,
					rights: this.#rightsFor(subscription.actor, currentSessionId),
					controlOpen: this.#controlOpen,
					controlRequests: this.#isOwner(subscription.actor)
						? [...this.#requests.values()].map(pending => pending.request)
						: undefined,
				});
				continue;
			}
			const delta = this.#diff(subscription, nextProjection, nextStatus);
			if (!delta) continue;
			subscription.projection = nextProjection;
			subscription.status = nextStatus;
			subscription.seq = delta.seq;
			this.#deliver(connectionId, delta);
		}
	}

	#adoptNewSession(sessionId: string, grantId: string, actor?: RemoteActor): void {
		const grant = this.#grants.get(grantId);
		if (!grant || grant.sessionId === sessionId) return;
		this.#cancelGrantActions(grant);
		grant.sessionId = sessionId;
		if (actor) grant.actor = actor;
		const subscriptions = [...this.#subscriptions].filter(
			([, subscription]) =>
				subscription.actor.deviceId === grant.actor.deviceId &&
				subscription.actor.identityId === grant.actor.identityId,
		);
		if (subscriptions.length > 0) {
			const sharedProjection = boundedProjection(this.#host.getSnapshot());
			const status = this.#host.getStatus();
			for (const [connectionId, subscription] of subscriptions) {
				subscription.sessionId = sessionId;
				subscription.seq = 0;
				subscription.projection = this.#projectionFor(subscription.actor, sharedProjection);
				subscription.status = status;
				this.#deliver(connectionId, {
					type: "snapshot",
					sessionId,
					seq: subscription.seq,
					...subscription.projection,
					status,
					rights: this.#rightsFor(subscription.actor, sessionId),
					controlOpen: this.#controlOpen,
				});
			}
		}
		this.#updateSubscriptionRights();
		this.#notifyControlStateChanged();
	}

	#diff(
		subscription: Subscription,
		projection: RemoteSessionProjection,
		status: RemoteInstanceStatus,
	): Extract<RemoteSessionResponse, { type: "delta" }> | undefined {
		const oldBlocks = new Map(subscription.projection.blocks.map(block => [block.blockId, block]));
		const newBlocks = new Map(projection.blocks.map(block => [block.blockId, block]));
		const blocks = projection.blocks.filter(block => !sameJson(oldBlocks.get(block.blockId), block));
		const remove = [...oldBlocks.keys()].filter(blockId => !newBlocks.has(blockId));
		const delta: Extract<RemoteSessionResponse, { type: "delta" }> = {
			type: "delta",
			sessionId: subscription.sessionId,
			seq: subscription.seq + 1,
		};
		if (blocks.length > 0) delta.blocks = blocks;
		if (remove.length > 0) delta.remove = remove;
		if (subscription.projection.before !== projection.before && projection.before !== undefined)
			delta.before = projection.before;
		const oldPoints = new Map(
			(subscription.projection.rewindPoints ?? []).map(point => [`${point.blockId}\u0000${point.pointId}`, point]),
		);
		const nextPoints = new Map(
			(projection.rewindPoints ?? []).map(point => [`${point.blockId}\u0000${point.pointId}`, point]),
		);
		const pointBlockIds = new Set<string>();
		for (const [key, point] of nextPoints) {
			if (!sameJson(oldPoints.get(key), point)) pointBlockIds.add(point.blockId);
		}
		for (const [key, point] of oldPoints) {
			if (!nextPoints.has(key)) pointBlockIds.add(point.blockId);
		}
		for (const block of blocks) pointBlockIds.add(block.blockId);
		if (pointBlockIds.size > 0) {
			delta.rewindPoints = (projection.rewindPoints ?? []).filter(point => pointBlockIds.has(point.blockId));
		}
		if (!sameJson(subscription.projection.btwTopics, projection.btwTopics))
			delta.btwTopics = projection.btwTopics ?? [];
		if (!sameJson(subscription.projection.operations, projection.operations))
			delta.operations = projection.operations ?? [];
		if (!sameJson(subscription.projection.compactModes, projection.compactModes))
			delta.compactModes = projection.compactModes ?? [];
		if (!sameJson(subscription.projection.branchSummaryEnabled, projection.branchSummaryEnabled))
			delta.branchSummaryEnabled = projection.branchSummaryEnabled;
		if (!sameJson(subscription.projection.queuedMessages, projection.queuedMessages))
			delta.queuedMessages = projection.queuedMessages ?? { steering: [], followUp: [], liveSteered: 0 };
		if (!sameJson(subscription.projection.promptPreset, projection.promptPreset))
			delta.promptPreset = projection.promptPreset ?? "default";
		if (!sameJson(subscription.projection.promptPresets, projection.promptPresets))
			delta.promptPresets = projection.promptPresets ?? ["default"];
		if (!sameJson(subscription.projection.imagineModeEnabled, projection.imagineModeEnabled))
			delta.imagineModeEnabled = projection.imagineModeEnabled ?? false;
		if (!sameJson(subscription.projection.canCloseInstance, projection.canCloseInstance))
			delta.canCloseInstance = projection.canCloseInstance ?? false;
		const oldTransients = new Map((subscription.projection.transients ?? []).map(event => [event.id, event]));
		const nextTransients = new Map((projection.transients ?? []).map(event => [event.id, event]));
		const changedTransients = [...nextTransients.values()].filter(
			event => !sameJson(oldTransients.get(event.id), event),
		);
		const removedTransients = [...oldTransients.keys()].filter(id => !nextTransients.has(id));
		if (changedTransients.length > 0) delta.transients = changedTransients;
		if (removedTransients.length > 0) delta.removeTransients = removedTransients;
		if (!sameJson(subscription.status, status)) delta.status = status;
		if (!sameJson(subscription.projection.models, projection.models)) delta.models = projection.models ?? [];
		if (!sameJson(subscription.projection.efforts, projection.efforts)) delta.efforts = projection.efforts ?? [];
		if (!sameJson(subscription.projection.fastModeActive, projection.fastModeActive))
			delta.fastModeActive = projection.fastModeActive;
		if (!sameJson(subscription.projection.globalFastModeEnabled, projection.globalFastModeEnabled))
			delta.globalFastModeEnabled = projection.globalFastModeEnabled;
		if (!sameJson(subscription.projection.ask, projection.ask)) delta.ask = projection.ask ?? null;
		if (!sameJson(subscription.projection.agents, projection.agents)) delta.agents = projection.agents;
		if (!sameJson(subscription.projection.todos, projection.todos)) delta.todos = projection.todos;
		if (!sameJson(subscription.projection.goal, projection.goal)) delta.goal = projection.goal ?? null;
		return Object.keys(delta).length > 3 ? delta : undefined;
	}

	#hasSubscription(actor: RemoteActor, sessionId: string): boolean {
		const subscription = this.#subscriptions.get(actor.connectionId);
		return (
			!!subscription &&
			subscription.actor.deviceId === actor.deviceId &&
			subscription.actor.identityId === actor.identityId &&
			subscription.sessionId === sessionId
		);
	}

	#isOwner(actor: RemoteActor): boolean {
		return actor.identityId === this.#identityId;
	}

	#projectionFor(actor: RemoteActor, sharedProjection: RemoteSessionProjection): RemoteSessionProjection {
		const projection = {
			...sharedProjection,
			...boundedPrivateProjection(this.#host.getPrivateSnapshot?.(actor)),
		};
		return projection;
	}

	#isCurrentSession(sessionId: string): boolean {
		return !!sessionId && this.#host.getSessionId() === sessionId;
	}

	#rightsFor(actor: RemoteActor, sessionId: string): RemoteRights {
		if (this.#isOwner(actor)) {
			const grant = [...this.#grants.values()].find(
				item =>
					item.sessionId === sessionId &&
					(item.grant.expiresAt === undefined || item.grant.expiresAt > Date.now()),
			)?.grant;
			return { mode: "owner", grant };
		}
		const active = this.#activeGrantFor(actor, sessionId);
		return active ? { mode: "control", grant: active.grant } : { mode: "read" };
	}

	#activeGrantFor(actor: RemoteActor, sessionId: string): ActiveGrant | undefined {
		for (const grant of this.#grants.values()) {
			if (
				grant.actor.identityId === actor.identityId &&
				grant.actor.deviceId === actor.deviceId &&
				grant.sessionId === sessionId &&
				(grant.grant.expiresAt === undefined || grant.grant.expiresAt > Date.now())
			) {
				return grant;
			}
		}
		return undefined;
	}

	#authorizeControl(actor: RemoteActor, sessionId: string): ActiveGrant | { grant: RemoteGrant } | undefined {
		if (!this.#isCurrentSession(sessionId)) return undefined;
		if (this.#isOwner(actor)) return { grant: { grantId: "owner", deviceId: actor.deviceId, name: actor.name } };
		return this.#activeGrantFor(actor, sessionId);
	}

	#actionAuthorization(
		actor: RemoteActor,
		sessionId: string,
		grant: ActiveGrant | { grant: RemoteGrant },
	): RemoteActionAuthorization {
		const grantId = grant.grant.grantId;
		return {
			isOwner: this.#isOwner(actor),
			isAuthorized: () => !this.#disposed && this.#authorizeControl(actor, sessionId)?.grant.grantId === grantId,
			onRevoke: cancel => {
				if (this.#isOwner(actor)) {
					if (this.#disposed || !this.#isCurrentSession(sessionId)) {
						cancel();
						return () => {};
					}
					this.#ownerPendingActions.set(cancel, sessionId);
					return () => this.#ownerPendingActions.delete(cancel);
				}
				const active = this.#grants.get(grantId);
				if (
					!active ||
					active.sessionId !== sessionId ||
					(active.grant.expiresAt !== undefined && active.grant.expiresAt <= Date.now())
				) {
					cancel();
					return () => {};
				}
				active.pendingActions.add(cancel);
				return () => active.pendingActions.delete(cancel);
			},
		};
	}

	#cancelGrantActions(grant: ActiveGrant): void {
		for (const cancel of grant.pendingActions) {
			try {
				cancel();
			} catch {
				// A revoked queued message must not prevent the remaining queued messages from being withdrawn.
			}
		}
		grant.pendingActions.clear();
	}

	#cancelOwnerActions(keepSessionId?: string): void {
		for (const [cancel, sessionId] of this.#ownerPendingActions) {
			if (keepSessionId !== undefined && sessionId === keepSessionId) continue;
			this.#ownerPendingActions.delete(cancel);
			try {
				cancel();
			} catch {
				// One stale owner action must not keep the other pending inputs alive.
			}
		}
		this.#ownerPendingActions.clear();
	}

	#updateSubscriptionRights(): void {
		for (const [connectionId, subscription] of this.#subscriptions) {
			this.#deliver(connectionId, {
				type: "rights",
				sessionId: subscription.sessionId,
				rights: this.#rightsFor(subscription.actor, subscription.sessionId),
			});
		}
	}

	#broadcastControlRequest(request: RemoteControlRequest): void {
		for (const [connectionId, subscription] of this.#subscriptions) {
			if (subscription.sessionId === this.#sessionId && this.#isOwner(subscription.actor)) {
				this.#deliver(connectionId, { type: "control_request", sessionId: subscription.sessionId, request });
			}
		}
	}

	#broadcastControlDecision(
		sessionId: string,
		requestId: string,
		decision: "allow_10m" | "allow_session" | "deny" | "expired",
	): void {
		for (const [connectionId, subscription] of this.#subscriptions) {
			if (subscription.sessionId === sessionId && this.#isOwner(subscription.actor)) {
				this.#deliver(connectionId, { type: "control_decision", sessionId, requestId, decision });
			}
		}
	}

	#notifyControlStateChanged(): void {
		this.#host.onControlStateChanged?.(
			[...this.#requests.values()].map(pending => pending.request),
			[...this.#grants.values()].map(grant => grant.grant),
		);
	}

	#rememberAction(key: string, entry: ActionLedgerEntry): void {
		this.#ledger.actions.set(key, entry);
		while (this.#ledger.actions.size > MAX_ACTION_ID_CACHE) {
			this.#ledger.actions.delete(this.#ledger.actions.keys().next().value!);
		}
	}

	#rememberControlRequestResult(
		requestId: string,
		actor: RemoteActor,
		decision: "allow_10m" | "allow_session" | "deny" | "expired",
	): void {
		this.#ledger.controlRequests.set(requestId, { actor, decision });
		while (this.#ledger.controlRequests.size > MAX_ACTION_ID_CACHE) {
			this.#ledger.controlRequests.delete(this.#ledger.controlRequests.keys().next().value!);
		}
	}

	#respondAck(actor: RemoteActor, id: string, result: ActionResult): void {
		this.#deliver(actor.connectionId, { type: "ack", id, ...result });
	}

	#respondError(actor: RemoteActor, id: string, code: string, message: string): void {
		this.#deliver(actor.connectionId, { type: "error", id, code, message });
	}

	#deliver(to: string, payload: RemoteSessionResponse): void {
		this.#sendFrame({ v: 1, type: "deliver", to, payload });
	}

	#sendFrame(frame: RemoteDesktopFrame): void {
		if (this.#disposed || !this.#transportReady) return;
		try {
			this.#send(frame);
		} catch {
			// The relay may be gone; never let a remote transport failure affect local work.
		}
	}
}
