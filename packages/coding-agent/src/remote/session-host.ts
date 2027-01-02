import { randomUUID } from "node:crypto";
import * as fsNative from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { getMemoriesDir } from "@oh-my-pi/pi-utils";
import { PromptDroppedError, type AgentSession, type AgentSessionEvent } from "../session/agent-session";
import { resolveLocalRoot } from "../internal-urls/local-root";
import type { ResetCreditTarget } from "../session/auth-storage";
import { toResetUsageAccounts, oneLine } from "../slash-commands/helpers/reset-usage";
import { formatModelStringWithRouting } from "../config/model-resolver";
import { findCompactMode } from "../session/compaction/registry";
import { isUserRequestEntry } from "../session/transcript/transcript-entry";
import { buildTranscriptSessionContextRange, isTranscriptEntry } from "../session/session-context";
import { readColdTransiently } from "../session/cold-store";
import type { CustomMessageEntry, SessionEntry, SessionTreeNode } from "../session/session-entries";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import { sessionSpend, sessionTokenSpend, sessionUsageTokens } from "../session/session-spend";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";
import { DEFAULT_PROMPT_PRESET, hasPromptPreset, isPromptPresetName, listPromptPresets } from "../prompt-presets";
import { SessionManager } from "../session/session-manager";
import { generateFileMentionMessages } from "../utils/file-mentions";
import type {
	RemoteActor,
	RemoteAgent,
	RemoteAsk,
	RemoteActionAuthorization,
	RemoteBtwTopic,
	RemoteDesktopHost,
	RemoteFile,
	RemoteImage,
	RemoteOperation,
	RemoteBlock,
	RemoteQuotaResetOption,
	RemoteSessionProjection,
	RemoteRewindTreeNode,
	RemoteSessionAction,
	RemoteTransientEvent,
	RemoteTodo,
	RemoteProjectFilesResult,
	RemoteGoalAction,
	RemoteRewindPoint,
} from "./protocol";
import { projectRemoteMessages } from "./session-projection";

export { remoteAgentSummary, subscribeRemoteAgentProjectionChanges } from "./rpc-ui-projection";

export interface RemoteSessionUi {
	getAsk(): RemoteAsk | undefined;
	answerAsk(askId: string, answers: Record<string, string | string[]>): boolean;
	getAgents(): RemoteAgent[];
	getSubagentCount?(): number;
	getTodos(): RemoteTodo[];
	getBtwTopics?(topicIds: readonly string[]): RemoteBtwTopic[];
	startBtw?(
		question: string,
		topicId?: string,
		signal?: AbortSignal,
		images?: ImageContent[],
	): Promise<string | undefined>;
	cancelBtw?(topicId: string): boolean;
	subscribeBtw?(listener: (topic: RemoteBtwTopic) => void): () => void;
	compact?(
		focus: string | undefined,
		mode: string | undefined,
		signal: AbortSignal,
	): Promise<"ok" | "failed" | "cancelled">;
	rewind?(entryId: string, summarize: boolean, authorization: RemoteActionAuthorization): Promise<boolean>;
	getCompactModes?(): string[];
	isBranchSummaryEnabled?(): boolean;
	getGitBranch?(): string | undefined;
	getGitStatus?(): { staged: number; unstaged: number; untracked: number } | null | undefined;
	getModelDialRate?(): number | undefined;
	getSubagentTreeCost?(): number;
	getSubagentTreeTokens?(): number;
	getTimeSpentMs?(): number | undefined;
	onControlRequest?: RemoteDesktopHost["onControlRequest"];
	onControlStateChanged?: RemoteDesktopHost["onControlStateChanged"];
	onControlOpenChanged?: RemoteDesktopHost["onControlOpenChanged"];
	subscribe?(listener: () => void): () => void;
	createSession?(authorization?: RemoteActionAuthorization): Promise<string | undefined>;
	requestCloseInstance?(): Promise<void> | false;
	resumeSession?(sessionPath: string, canResume?: () => boolean): Promise<boolean>;
	handleGoalAction?(action: RemoteGoalAction, context: RemoteGoalActionContext): Promise<void>;
}

export interface RemoteGoalActionContext {
	isAuthorized: () => boolean;
	remoteSender?: string;
	remoteSenderIdentityId: string;
	remoteSenderIsOwner?: boolean;
	onPromptQueued: (messages: readonly AgentMessage[]) => void;
	onPromptAccepted?: () => void;
}

interface RemoteActorState {
	actor: Pick<RemoteActor, "identityId" | "deviceId" | "name">;
	authorization: RemoteActionAuthorization;
	topics: Set<string>;
	operations: Map<string, RemoteOperation>;
	topicOperations: Map<string, string>;
	releaseRevocation: () => void;
}

interface RemoteRewindPointBinding {
	sessionId: string;
	entryId: string;
	blockId: string;
}

interface PendingRemoteInput {
	messages: readonly AgentMessage[];
	authorization: RemoteActionAuthorization;
	cancelled: boolean;
	release: () => void;
}

const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
const IRC_TRANSIENT_TTL_MS = 10_000;
const MAX_IRC_TRANSIENTS = 4;
const RESET_SELECTION_TTL_MS = 5 * 60_000;
const MAX_RESET_SELECTIONS = 128;
const PROJECT_FILE_PAGE_SIZE = 100;
const MAX_PROJECT_FILE_PATH_BYTES = 4 * 1024;
const REMOTE_HISTORY_ENTRY_PAGE_SIZE = 64;
const REMOTE_HISTORY_SNAPSHOT_ENTRY_WINDOW = 100;
const MAX_CACHED_ATTACHMENT_BYTES = 64 * 1024 * 1024;
const MAX_CACHED_PROJECTION_BLOCKS = 200;
const MAX_CACHED_PROJECTION_BLOCK_BYTES = 64 * 1024;
const MAX_CACHED_PROJECTION_BYTES = 1024 * 1024;

interface CachedRemoteMessageProjection {
	block: RemoteBlock;
	rewindPoints: readonly RemoteRewindPoint[];
	bytes: number;
}

interface RemoteHistoryCursor {
	sessionId: string;
	branchRevision: number;
	start: number;
	end: number;
	resetStart: number;
	branchLength: number;
	blockBefore?: string;
}

function encodeHistoryCursor(cursor: RemoteHistoryCursor): string {
	return `omp-history-v1.${Buffer.from(JSON.stringify(cursor)).toString("base64url")}`;
}

function nonNegativeIndex(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function decodeHistoryCursor(value: string): RemoteHistoryCursor | undefined {
	if (value.length > 512 || !value.startsWith("omp-history-v1.")) return undefined;
	try {
		const decoded: unknown = JSON.parse(Buffer.from(value.slice("omp-history-v1.".length), "base64url").toString());
		if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return undefined;
		const record = decoded as Record<string, unknown>;
		if (
			typeof record.sessionId !== "string" ||
			!nonNegativeIndex(record.branchRevision) ||
			!nonNegativeIndex(record.end) ||
			!nonNegativeIndex(record.start) ||
			!nonNegativeIndex(record.resetStart) ||
			!nonNegativeIndex(record.branchLength) ||
			record.start > record.end ||
			record.end > record.branchLength
		) {
			return undefined;
		}
		if (record.blockBefore !== undefined && typeof record.blockBefore !== "string") return undefined;
		return {
			sessionId: record.sessionId,
			branchRevision: record.branchRevision,
			start: record.start,
			end: record.end,
			resetStart: record.resetStart,
			branchLength: record.branchLength,
			...(record.blockBefore !== undefined ? { blockBefore: record.blockBefore } : {}),
		};
	} catch {
		return undefined;
	}
}

function isWithinDirectory(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function listProjectFiles(
	session: AgentSession,
	requestedPath: string,
	cursor: string | undefined,
	authorization: RemoteActionAuthorization,
): Promise<RemoteProjectFilesResult | undefined> {
	if (
		!authorization.isAuthorized() ||
		Buffer.byteLength(requestedPath, "utf8") > MAX_PROJECT_FILE_PATH_BYTES ||
		requestedPath.includes("\0") ||
		path.isAbsolute(requestedPath) ||
		path.win32.isAbsolute(requestedPath) ||
		path.win32.parse(requestedPath).root !== ""
	) {
		return undefined;
	}
	const isOwner = authorization.isOwner === true;
	const segments = requestedPath.split(/[\\/]+/).filter(segment => segment !== "" && segment !== ".");
	if ((!isOwner && segments.some(segment => segment === "..")) || (!isOwner && segments.includes(".omp"))) {
		return undefined;
	}
	let offset = 0;
	if (cursor !== undefined) {
		if (typeof cursor !== "string" || cursor.length > 256 || !/^(0|[1-9]\d*)$/.test(cursor)) return undefined;
		offset = Number(cursor);
		if (!Number.isSafeInteger(offset)) return undefined;
	}

	const cwd = session.sessionManager.getCwd();
	let root: string;
	let directory: string;
	try {
		root = await fs.realpath(cwd);
		directory = await fs.realpath(path.resolve(root, requestedPath || "."));
	} catch {
		return undefined;
	}
	if (!isOwner && !isWithinDirectory(root, directory)) return undefined;
	let privateMemoryRoot: string | undefined;
	if (!isOwner) {
		const agentDir = session.settings?.getAgentDir();
		if (agentDir) {
			privateMemoryRoot = path.resolve(getMemoriesDir(agentDir));
			try {
				privateMemoryRoot = await fs.realpath(privateMemoryRoot);
			} catch {
				// A missing memory directory still has no contents to reveal.
			}
			if (isWithinDirectory(privateMemoryRoot, root)) return undefined;
		}
	}
	if (!isOwner && privateMemoryRoot && isWithinDirectory(privateMemoryRoot, directory)) {
		return undefined;
	}
	try {
		if (!(await fs.stat(directory)).isDirectory()) return undefined;
		const entries = await fs.readdir(directory, { withFileTypes: true });
		if (
			!authorization.isAuthorized() ||
			session.sessionManager.getCwd() !== cwd ||
			(await fs.realpath(path.resolve(root, requestedPath || "."))) !== directory
		) {
			return undefined;
		}
		const names = entries
			.filter(entry => {
				if (!entry.isFile() && !entry.isDirectory()) return false;
				if (
					entry.name.includes("\\") ||
					/[\u0000-\u001f\u007f-\u009f]/.test(entry.name) ||
					entry.name === "." ||
					entry.name === ".."
				) {
					return false;
				}
				if (isOwner) return true;
				const entryPath = path.resolve(directory, entry.name);
				if (
					privateMemoryRoot &&
					(isWithinDirectory(privateMemoryRoot, entryPath) || isWithinDirectory(entryPath, privateMemoryRoot))
				) {
					return false;
				}
				return entry.name !== ".omp";
			})
			.map(entry => ({ name: entry.name, directory: entry.isDirectory() }))
			.sort(
				(left, right) =>
					Number(right.directory) - Number(left.directory) ||
					(left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
			);
		if (isOwner && path.dirname(directory) !== directory) {
			names.unshift({ name: "..", directory: true });
		}
		const page = names.slice(offset, offset + PROJECT_FILE_PAGE_SIZE);
		const end = offset + page.length;
		return {
			path: requestedPath,
			entries: page,
			...(end < names.length ? { nextCursor: String(end) } : {}),
		};
	} catch {
		return undefined;
	}
}

function customMessageFromEntry(entry: CustomMessageEntry): AgentMessage {
	const timestamp = Date.parse(entry.timestamp);
	return {
		role: "custom",
		customType: entry.customType,
		content: entry.content,
		display: entry.display,
		details: entry.details,
		timestamp: Number.isFinite(timestamp) ? timestamp : 0,
		...(entry.attribution ? { attribution: entry.attribution } : {}),
		...(entry.excludeFromContext ? { excludeFromContext: true } : {}),
	};
}

function base64ByteLength(data: string): number | undefined {
	if (data.length === 0 || data.length % 4 !== 0) return undefined;
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	const size = (data.length / 4) * 3 - padding;
	return size > 0 ? size : undefined;
}

function blockIdFromAttachmentId(sessionId: string, attachmentId: string): string | undefined {
	const prefix = `${sessionId}:`;
	if (!attachmentId.startsWith(prefix) || attachmentId.startsWith("attachment:")) return undefined;
	const separator = attachmentId.lastIndexOf(":");
	if (separator < prefix.length) return undefined;
	const imageIndex = attachmentId.slice(separator + 1);
	if (!/^(0|[1-9]\d*)$/.test(imageIndex)) return undefined;
	return attachmentId.slice(prefix.length, separator);
}

function truncateUtf8(value: string, maxBytes: number): string {
	let bytes = 0;
	let result = "";
	for (const character of value) {
		const characterBytes = Buffer.byteLength(character, "utf8");
		if (bytes + characterBytes > maxBytes) break;
		result += character;
		bytes += characterBytes;
	}
	return result;
}

interface RemoteAttachmentLocator {
	blockId: string;
	messageId: string;
	attachmentMessageId?: string;
}

interface RemoteBlockTextSource {
	message: AgentMessage;
	messageId: string;
	branchRevision: number;
	cold?: boolean;
	cachedBlock?: RemoteBlock;
	cacheable?: boolean;
	attachmentMessage?: AgentMessage;
	attachmentMessageId?: string;
}

/** Adapt a real AgentSession to the controller's narrow, testable host contract. */
export function createRemoteDesktopHost(session: AgentSession, ui: RemoteSessionUi): RemoteDesktopHost {
	let projectedSessionId = session.sessionManager.getSessionId();
	let projectedBranchRevision = session.sessionManager.branchNavigationRevision ?? 0;
	let projectionBranchRevision = projectedBranchRevision;
	const attachments = new Map<string, { mime: string; data: string }>();
	const attachmentSources = new Map<string, RemoteAttachmentLocator>();
	let cachedAttachmentBytes = 0;
	const cacheAttachment = (id: string, image: { mime: string; data: string }): void => {
		const size = base64ByteLength(image.data);
		if (size === undefined || size > MAX_ATTACHMENT_BYTES) return;
		const previous = attachments.get(id);
		if (previous) {
			cachedAttachmentBytes -= base64ByteLength(previous.data) ?? 0;
			attachments.delete(id);
		}
		attachments.set(id, image);
		cachedAttachmentBytes += size;
		while (attachments.size > 200 || cachedAttachmentBytes > MAX_CACHED_ATTACHMENT_BYTES) {
			const [oldestId, oldest] = attachments.entries().next().value!;
			cachedAttachmentBytes -= base64ByteLength(oldest.data) ?? 0;
			attachments.delete(oldestId);
		}
	};
	const blockTextSources = new Map<string, RemoteBlockTextSource>();
	const cachedMessageProjections = new Map<AgentMessage, CachedRemoteMessageProjection>();
	let cachedProjectedBytes = 0;
	const stableMessageIds = new WeakMap<AgentMessage, string>();
	let projectedResetStart = 0;
	let projectedBranchView: readonly SessionEntry[] | undefined;
	let liveAssistantMessage: AgentMessage | undefined;
	let liveAssistantPendingPersistence = false;
	const liveToolResults = new Map<
		string,
		{ message: Extract<AgentMessage, { role: "toolResult" }>; partial: boolean }
	>();
	const runningToolCallIds = new Set<string>();
	const pendingRemoteInputs = new Set<PendingRemoteInput>();
	const actorStates = new Map<string, RemoteActorState>();
	const quotaResetSelections = new Map<string, { actorKey: string; target: ResetCreditTarget; expiresAt: number }>();
	const pointIdsByEntry = new Map<string, string>();
	const pointBindings = new Map<string, RemoteRewindPointBinding>();
	let lastRuntimeMessages = session.messages;
	const transients = new Map<string, { event: RemoteTransientEvent; timer: ReturnType<typeof setTimeout> }>();
	const listeners = new Set<() => void>();
	const redact = (text: string): string => session.obfuscator?.obfuscate(text) ?? text;
	const clearCachedMessageProjections = (): void => {
		cachedMessageProjections.clear();
		cachedProjectedBytes = 0;
	};
	const cacheProjectedMessage = (
		message: AgentMessage,
		block: RemoteBlock,
		rewindPoints: readonly RemoteRewindPoint[],
	): void => {
		if (block.attachments?.length) return;
		const bytes =
			Buffer.byteLength(block.text, "utf8") +
			Buffer.byteLength(block.editableText ?? "", "utf8") +
			rewindPoints.reduce((total, point) => total + Buffer.byteLength(point.preview, "utf8"), 0);
		if (bytes > MAX_CACHED_PROJECTION_BLOCK_BYTES) return;
		const previous = cachedMessageProjections.get(message);
		if (previous) cachedProjectedBytes -= previous.bytes;
		cachedMessageProjections.delete(message);
		cachedMessageProjections.set(message, { block, rewindPoints, bytes });
		cachedProjectedBytes += bytes;
		while (
			cachedMessageProjections.size > MAX_CACHED_PROJECTION_BLOCKS ||
			cachedProjectedBytes > MAX_CACHED_PROJECTION_BYTES
		) {
			const [oldestMessage, oldest] = cachedMessageProjections.entries().next().value!;
			cachedProjectedBytes -= oldest.bytes;
			cachedMessageProjections.delete(oldestMessage);
		}
	};
	const branchView = (): readonly SessionEntry[] =>
		typeof session.sessionManager.getBranchView === "function"
			? session.sessionManager.getBranchView()
			: session.sessionManager.getBranch();
	const resetStartFor = (entries: readonly SessionEntry[]): number =>
		typeof session.sessionManager.getResetStartIndex === "function"
			? session.sessionManager.getResetStartIndex()
			: historyResetStart(entries);
	const latestCompactionIndexFor = (entries: readonly SessionEntry[]): number =>
		typeof session.sessionManager.getLatestCompactionIndex === "function"
			? session.sessionManager.getLatestCompactionIndex()
			: entries.findLastIndex(entry => entry.type === "compaction");
	let resumeInProgress = false;
	const isSessionBusy = (): boolean =>
		session.isStreaming ||
		session.isRunActive ||
		session.isSessionTransitioning ||
		session.hasAdmittedSubmission ||
		getAsk() !== undefined;
	const resumeCandidates = async (expectedSessionId: string) => {
		if (session.sessionManager.getSessionId() !== expectedSessionId || isSessionBusy()) {
			return undefined;
		}
		const cwd = session.sessionManager.getCwd();
		const listing = await SessionManager.listForPicker(
			cwd,
			session.sessionManager.getSessionDir(),
			session.sessionManager.getStorage(),
			"directory",
		);
		const sessions = await listing.complete;
		if (
			session.sessionManager.getSessionId() !== expectedSessionId ||
			session.sessionManager.getCwd() !== cwd ||
			isSessionBusy()
		) {
			return undefined;
		}
		return sessions.filter(info => info.cwd !== "" && path.resolve(info.cwd) === path.resolve(cwd));
	};
	const notify = (): void => {
		for (const listener of listeners) listener();
	};
	let promptPresets = [DEFAULT_PROMPT_PRESET];
	void listPromptPresets(session.promptPresetAgentDir)
		.then(next => {
			if (Bun.deepEquals(promptPresets, next)) return;
			promptPresets = next;
			notify();
		})
		.catch(() => undefined);
	const actorKey = (actor: Pick<RemoteActor, "identityId" | "deviceId">): string =>
		`${actor.identityId}\u0000${actor.deviceId}`;
	const clearActorState = (key: string): void => {
		const state = actorStates.get(key);
		if (!state) return;
		actorStates.delete(key);
		state.releaseRevocation();
		for (const topicId of state.topics) ui.cancelBtw?.(topicId);
		state.topics.clear();
		state.operations.clear();
		state.topicOperations.clear();
	};
	const actorState = (
		actor: RemoteActor,
		authorization: RemoteActionAuthorization | undefined,
	): RemoteActorState | undefined => {
		if (!authorization?.isAuthorized()) return undefined;
		const key = actorKey(actor);
		const state = actorStates.get(key);
		if (state?.authorization.isAuthorized()) return state;
		if (state) clearActorState(key);
		const created: RemoteActorState = {
			actor: { identityId: actor.identityId, deviceId: actor.deviceId, name: actor.name },
			authorization,
			topics: new Set(),
			operations: new Map(),
			topicOperations: new Map(),
			releaseRevocation: () => {},
		};
		created.releaseRevocation = authorization.onRevoke(() => {
			if (actorStates.get(key) !== created) return;
			actorStates.delete(key);
			for (const topicId of created.topics) ui.cancelBtw?.(topicId);
			created.topics.clear();
			created.operations.clear();
			created.topicOperations.clear();
			notify();
		});
		actorStates.set(key, created);
		return created;
	};
	const clearTransients = (): void => {
		for (const { timer } of transients.values()) clearTimeout(timer);
		transients.clear();
	};
	const transientFromIrc = (message: Extract<AgentSessionEvent, { type: "irc_message" }>["message"]): void => {
		if (message?.role !== "custom") return;
		const type = message.customType;
		if (type !== "irc:incoming" && type !== "irc:relay") return;
		const details =
			typeof message.details === "object" && message.details !== null
				? (message.details as Record<string, unknown>)
				: {};
		// Busy parent messages become a normal TUI composer card after steering;
		// surface them transiently on mobile too, but never duplicate the user block.
		if (!message.display && !(type === "irc:incoming" && details.fromParent === true)) return;
		const contentText =
			typeof message.content === "string"
				? message.content
				: Array.isArray(message.content)
					? message.content
							.filter((part): part is TextContent => part.type === "text")
							.map(part => part.text)
							.join("\n")
					: "";
		const body = type === "irc:incoming" ? details.message : details.body;
		const rawText = typeof body === "string" ? body : contentText;
		const from = typeof details.from === "string" ? details.from : "agent";
		const originLabel = typeof details.fromLabel === "string" ? details.fromLabel : from;
		const recipientLabel =
			typeof details.toLabel === "string"
				? details.toLabel
				: typeof details.to === "string"
					? details.to
					: session.sessionManager.getHeader()?.title || "Main";
		const now = Date.now();
		const id =
			typeof details.id === "string" && details.id.length <= 128 ? `irc:${details.id}` : `irc:${randomUUID()}`;
		if (transients.has(id)) return;
		const event: RemoteTransientEvent = {
			id,
			kind: "irc",
			direction: type === "irc:relay" ? "relay" : "incoming",
			text: redact(rawText.trim()).slice(0, 8 * 1024),
			originLabel: redact(originLabel).slice(0, 256),
			recipientLabel: redact(recipientLabel).slice(0, 256),
			createdAt: now,
			expiresAt: now + IRC_TRANSIENT_TTL_MS,
		};
		const timer = setTimeout(() => {
			transients.delete(id);
			notify();
		}, IRC_TRANSIENT_TTL_MS);
		timer.unref?.();
		transients.set(id, { event, timer });
		while (transients.size > MAX_IRC_TRANSIENTS) {
			const [oldestId, oldest] = transients.entries().next().value!;
			clearTimeout(oldest.timer);
			transients.delete(oldestId);
		}
	};
	const clearTransientMessages = (): void => {
		liveAssistantMessage = undefined;
		liveAssistantPendingPersistence = false;
		liveToolResults.clear();
		runningToolCallIds.clear();
	};
	const syncProjectionBranch = (
		sessionId: string,
		branchRevision: number,
		resetStart: number,
		branch: readonly SessionEntry[],
	): void => {
		if (sessionId !== projectedSessionId) {
			projectedSessionId = sessionId;
			attachmentSources.clear();
			attachments.clear();
			cachedAttachmentBytes = 0;
			blockTextSources.clear();
			clearCachedMessageProjections();
			projectionBranchRevision = Math.max(projectionBranchRevision + 1, branchRevision);
			projectedBranchRevision = branchRevision;
			projectedResetStart = resetStart;
			projectedBranchView = branch;
			pointIdsByEntry.clear();
			pointBindings.clear();
			for (const key of actorStates.keys()) clearActorState(key);
			clearTransients();
			clearTransientMessages();
			return;
		}
		const branchViewReplaced =
			typeof session.sessionManager.getBranchView === "function" &&
			projectedBranchView !== undefined &&
			projectedBranchView !== branch;
		const branchChanged =
			branchViewReplaced &&
			(projectedBranchView!.length !== branch.length ||
				projectedBranchView!.some((entry, index) => entry !== branch[index]));
		const projectionEpochChanged = branchRevision !== projectedBranchRevision || resetStart !== projectedResetStart;
		const branchAppendOnly =
			branchViewReplaced &&
			branch.length > projectedBranchView!.length &&
			projectedBranchView!.every((entry, index) => entry === branch[index]);
		if (projectionEpochChanged || branchChanged) {
			if (projectionEpochChanged) {
				projectionBranchRevision = Math.max(projectionBranchRevision + 1, branchRevision);
			}
			attachments.clear();
			cachedAttachmentBytes = 0;
			blockTextSources.clear();
			clearCachedMessageProjections();
			clearTransientMessages();
			if (projectionEpochChanged || !branchAppendOnly) attachmentSources.clear();
			projectedBranchRevision = branchRevision;
			projectedResetStart = resetStart;
		}
		projectedBranchView = branch;
	};
	const rememberProjectionAttachments = (
		projectedAttachments: ReadonlyMap<string, { mime: string; data: string }>,
	): void => {
		for (const [id, image] of projectedAttachments) cacheAttachment(id, image);
	};
	const observeStreamEvent = (event: AgentSessionEvent): void => {
		const sessionId = session.sessionManager.getSessionId();
		const branchRevision = session.sessionManager.branchNavigationRevision ?? 0;
		if (
			sessionId !== projectedSessionId ||
			branchRevision !== projectedBranchRevision ||
			event.type === "message_start"
		) {
			const entries = branchView();
			syncProjectionBranch(sessionId, branchRevision, resetStartFor(entries), entries);
		}
		if (event.type === "irc_message") {
			transientFromIrc(event.message);
		} else if (event.type === "message_update" && event.message.role === "assistant") {
			const liveId =
				liveAssistantMessage && !liveAssistantPendingPersistence
					? stableMessageIds.get(liveAssistantMessage)
					: undefined;
			if (liveId) stableMessageIds.set(event.message, liveId);
			liveAssistantMessage = event.message;
			liveAssistantPendingPersistence = false;
		} else if (event.type === "message_end") {
			if (event.message.role === "assistant") {
				const liveId = liveAssistantMessage ? stableMessageIds.get(liveAssistantMessage) : undefined;
				if (liveId) stableMessageIds.set(event.message, liveId);
				// Persistence is queued after the event is delivered to session
				// subscribers. Keep the final message available until it appears in
				// the branch transcript to avoid a one-frame drop at message_end.
				liveAssistantMessage = event.message;
				liveAssistantPendingPersistence = true;
			}
			if (event.message.role === "toolResult") {
				liveToolResults.set(event.message.toolCallId, { message: event.message, partial: false });
				runningToolCallIds.delete(event.message.toolCallId);
			}
		} else if (event.type === "tool_execution_start") {
			liveToolResults.delete(event.toolCallId);
			runningToolCallIds.add(event.toolCallId);
		} else if (event.type === "tool_execution_update") {
			const previous = liveToolResults.get(event.toolCallId);
			const terminalMessage =
				previous?.partial === false
					? undefined
					: session.messages.find(
							(message): message is Extract<AgentMessage, { role: "toolResult" }> =>
								message.role === "toolResult" && message.toolCallId === event.toolCallId,
						);
			// Background reporters may race a completed launch receipt. Never let
			// their late progress turn the terminal tool call back into a spinner.
			if (previous?.partial === false || terminalMessage) {
				if (terminalMessage) liveToolResults.set(event.toolCallId, { message: terminalMessage, partial: false });
				runningToolCallIds.delete(event.toolCallId);
				return;
			}
			runningToolCallIds.add(event.toolCallId);
			const result = event.partialResult as { content?: unknown; isError?: unknown } | undefined;
			if (result && Array.isArray(result.content)) {
				liveToolResults.set(event.toolCallId, {
					message: {
						role: "toolResult",
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						content: result.content as Extract<AgentMessage, { role: "toolResult" }>["content"],
						isError: result.isError === true,
						timestamp: Date.now(),
					},
					partial: true,
				});
			}
		} else if (event.type === "tool_execution_end") {
			const result = event.result as { content?: unknown; isError?: unknown } | undefined;
			if (result && Array.isArray(result.content)) {
				liveToolResults.set(event.toolCallId, {
					message: {
						role: "toolResult",
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						content: result.content as Extract<AgentMessage, { role: "toolResult" }>["content"],
						isError: result.isError === true,
						timestamp: Date.now(),
					},
					partial: false,
				});
			} else {
				const previous = liveToolResults.get(event.toolCallId);
				if (previous) liveToolResults.set(event.toolCallId, { ...previous, partial: false });
			}
			runningToolCallIds.delete(event.toolCallId);
		} else if (event.type === "agent_end" || event.type === "agent_pause") {
			clearTransientMessages();
		}
	};
	const pruneRemoteInputs = (): void => {
		const queued = new Set([
			...session.agent.state.messages,
			...session.agent.peekSteeringQueue(),
			...session.agent.peekFollowUpQueue(),
			...session.agent.peekUndeliveredQueuedMessages(),
		]);
		for (const pending of pendingRemoteInputs) {
			if (
				!pending.cancelled ||
				pending.messages.some(message => queued.has(message)) ||
				session.isRunActive ||
				session.isStreaming
			) {
				continue;
			}
			pendingRemoteInputs.delete(pending);
			pending.release();
		}
	};
	const trackRemoteInput = (messages: readonly AgentMessage[], authorization: RemoteActionAuthorization): void => {
		if (messages.length === 0) return;
		const pending: PendingRemoteInput = { messages, authorization, cancelled: false, release: () => {} };
		pendingRemoteInputs.add(pending);
		pending.release = authorization.onRevoke(() => {
			pending.cancelled = true;
			session.dropQueuedMessages(messages);
			pruneRemoteInputs();
		});
		if (!authorization.isAuthorized()) {
			pending.cancelled = true;
			session.dropQueuedMessages(messages);
		}
		pruneRemoteInputs();
	};
	const stopBeforeQueuedMessageDequeue = session.agent?.addBeforeQueuedMessageDequeueHook?.(() => {
		for (const pending of pendingRemoteInputs) {
			if (pending.authorization.isAuthorized()) continue;
			pending.cancelled = true;
			session.dropQueuedMessages(pending.messages);
		}
		pruneRemoteInputs();
	});
	const stopBeforeModelDispatch = session.agent?.addBeforeModelDispatchHook?.((context, pendingMessages) => {
		const candidateMessages = new Set([...context.messages, ...pendingMessages]);
		const dropped: AgentMessage[] = [];
		for (const pending of pendingRemoteInputs) {
			const inContext = pending.messages.filter(message => candidateMessages.has(message));
			if (pending.authorization.isAuthorized()) {
				if (inContext.length > 0) {
					pendingRemoteInputs.delete(pending);
					pending.release();
				}
				continue;
			}
			pending.cancelled = true;
			if (inContext.length > 0) {
				dropped.push(...session.dropQueuedMessages(pending.messages));
				pendingRemoteInputs.delete(pending);
				pending.release();
			} else {
				session.dropQueuedMessages(pending.messages);
			}
		}
		pruneRemoteInputs();
		return dropped.length > 0 ? [...new Set(dropped)] : undefined;
	});
	session.addDisposer?.(() => {
		for (const pending of pendingRemoteInputs) {
			pending.cancelled = true;
			session.dropQueuedMessages(pending.messages);
			pendingRemoteInputs.delete(pending);
			pending.release();
		}
		stopBeforeQueuedMessageDequeue?.();
		stopBeforeModelDispatch?.();
	});

	const getAsk = (): RemoteAsk | undefined => {
		const ask = ui.getAsk();
		if (!ask) return undefined;
		let unsupported = ask.unsupported === true;
		const redactValue = (value: string): string => {
			const safe = redact(value);
			if (safe !== value) unsupported = true;
			return safe;
		};
		const questions = ask.questions.map(question => ({
			...question,
			id: redactValue(question.id),
			label: redact(question.label),
			...(question.placeholder ? { placeholder: redactValue(question.placeholder) } : {}),
			...(question.pattern ? { pattern: redactValue(question.pattern) } : {}),
			...(question.choices
				? {
						choices: question.choices.map(choice => ({
							value: redactValue(choice.value),
							label: redact(choice.label),
						})),
					}
				: {}),
			...(typeof question.default === "string"
				? { default: redactValue(question.default) }
				: question.default
					? { default: question.default.map(redactValue) }
					: {}),
		}));
		return {
			...ask,
			title: ask.title ? redact(ask.title) : undefined,
			questions,
			...(unsupported ? { unsupported: true } : {}),
		};
	};
	const getPointHandle = (sessionId: string, entryId: string | undefined, blockId: string) => {
		if (!entryId || !session.sessionManager.getEntry(entryId)) {
			return { pointId: randomUUID(), navigable: false, reason: "This message is still being written." };
		}
		const key = `${sessionId}\u0000${entryId}\u0000${blockId}`;
		let pointId = pointIdsByEntry.get(key);
		if (!pointId) {
			pointId = randomUUID();
			pointIdsByEntry.set(key, pointId);
		}
		pointBindings.set(pointId, { sessionId, entryId, blockId });
		return { pointId, navigable: true };
	};
	const remoteRewindTree = (before?: string) => {
		const sessionId = session.sessionManager.getSessionId();
		const all: RemoteRewindTreeNode[] = [];
		const visit = (tree: readonly SessionTreeNode[], parentPointId?: string): void => {
			for (const treeNode of tree) {
				let nextParent = parentPointId;
				const entry = treeNode.entry;
				if (isTranscriptEntry(entry)) {
					const message = entry.type === "message" ? entry.message : customMessageFromEntry(entry);
					const projected = projectRemoteMessages({
						sessionId,
						messages: [message],
						messageIds: new Map([[message, entry.id]]),
						rewindPointForEntry: (entryId, blockId) => getPointHandle(sessionId, entryId, blockId),
						obfuscator: session.obfuscator,
						limit: 1,
					});
					const point = projected.rewindPoints[0];
					if (point) {
						all.push({
							pointId: point.pointId,
							...(nextParent ? { parentPointId: nextParent } : {}),
							...(treeNode.label ? { label: redact(treeNode.label) } : {}),
							preview: redact(point.preview),
							targetKind: point.targetKind,
							...(point.contentKinds ? { contentKinds: point.contentKinds } : {}),
							navigable: point.navigable,
							...(point.reason ? { reason: redact(point.reason) } : {}),
						});
						nextParent = point.pointId;
					}
				}
				visit(treeNode.children, nextParent);
			}
		};
		visit(session.sessionManager.getTree());
		let end = all.length;
		if (before) {
			const cursor = all.findIndex(node => node.pointId === before);
			if (cursor < 0) throw new Error("The rewind tree cursor is no longer available.");
			end = cursor;
		}
		const start = Math.max(0, end - 100);
		return { nodes: all.slice(start, end), ...(start > 0 ? { before: all[start]!.pointId } : {}) };
	};

	const historyResetStart = (entries: readonly SessionEntry[]): number => {
		let resetStart = 0;
		for (let index = 0; index < entries.length; index++) {
			if (entries[index]?.type === "reset_boundary") resetStart = index + 1;
		}
		return resetStart;
	};

	const refreshRuntimeMessageGeneration = (entries: readonly SessionEntry[]): AgentMessage[] => {
		const runtimeMessages = session.messages;
		if (runtimeMessages !== lastRuntimeMessages) {
			if (!session.isStreaming) {
				const liveAssistantPersisted =
					liveAssistantMessage !== undefined &&
					entries.some(entry => entry.type === "message" && entry.message === liveAssistantMessage);
				if (!liveAssistantPersisted) {
					clearTransientMessages();
					blockTextSources.clear();
					clearCachedMessageProjections();
				}
			}
			lastRuntimeMessages = runtimeMessages;
		}
		return runtimeMessages;
	};

	const coldHistoryPage = (
		entries: readonly SessionEntry[],
		start: number,
		end: number,
		branchRevision: number,
		blockBefore: string | undefined,
		limit: number,
		includeLive: boolean,
	) => {
		const sessionId = session.sessionManager.getSessionId();
		return readColdTransiently(() => {
			const inFlightToolCallIds = new Set<string>();
			const rangeToolCallIds = new Set<string>();
			const pairedToolCallIds = new Set<string>();
			for (let index = start; index < end; index++) {
				const entry = entries[index]!;
				if (entry.type !== "message") continue;
				if (entry.message.role === "assistant" && !cachedMessageProjections.has(entry.message)) {
					for (const part of entry.message.content) {
						if (part.type === "toolCall") rangeToolCallIds.add(part.id);
					}
				} else if (entry.message.role === "toolResult") {
					pairedToolCallIds.add(entry.message.toolCallId);
				}
			}
			const pendingToolCallIds = new Set([...rangeToolCallIds].filter(callId => !pairedToolCallIds.has(callId)));
			for (let index = end; index < entries.length && pendingToolCallIds.size > 0; index++) {
				const entry = entries[index]!;
				if (entry.type === "reset_boundary" || entry.type === "compaction") break;
				if (entry.type !== "message") continue;
				if (entry.message.role === "user") break;
				if (entry.message.role === "toolResult" && pendingToolCallIds.delete(entry.message.toolCallId)) {
					pairedToolCallIds.add(entry.message.toolCallId);
				}
			}
			for (const callId of rangeToolCallIds) {
				if (pairedToolCallIds.has(callId)) inFlightToolCallIds.add(callId);
			}
			if (includeLive && session.isStreaming) {
				for (const toolCallId of session.runToolCallIds ?? []) inFlightToolCallIds.add(toolCallId);
			}
			if (includeLive) {
				for (const toolCallId of runningToolCallIds) inFlightToolCallIds.add(toolCallId);
				if (liveAssistantMessage?.role === "assistant") {
					for (const part of liveAssistantMessage.content) {
						if (part.type === "toolCall") inFlightToolCallIds.add(part.id);
					}
				}
			}
			const contextEntries = entries.slice(start, end);
			const latestCompactionIndex = latestCompactionIndexFor(entries);
			const latestCompactionId = latestCompactionIndex >= 0 ? entries[latestCompactionIndex]!.id : null;
			const lastPageEntry = end > start ? entries[end - 1] : undefined;
			const immediateSuccessor = entries[end];
			if (lastPageEntry?.type === "compaction" && immediateSuccessor) {
				contextEntries.push(immediateSuccessor);
			}
			const contextMessageSources = new Map<AgentMessage, AgentMessage>();
			const builderEntries = contextEntries.map(entry => {
				if (entry.type !== "message" || entry.message.role !== "assistant") return entry;
				if (!cachedMessageProjections.has(entry.message)) return entry;
				const cachedMessage: AgentMessage = {
					role: "assistant",
					content: [],
					timestamp: entry.message.timestamp,
				} as unknown as AgentMessage;
				contextMessageSources.set(cachedMessage, entry.message);
				return { ...entry, message: cachedMessage };
			});
			const mainMessages =
				entries.length === 0 && includeLive
					? [...session.messages]
					: buildTranscriptSessionContextRange(
							builderEntries,
							0,
							end - start,
							inFlightToolCallIds,
							latestCompactionId,
						).messages.map(message => contextMessageSources.get(message) ?? message);
			const messageToolCallIds = (message: AgentMessage): string[] => {
				if (message.role !== "assistant" || cachedMessageProjections.has(message)) return [];
				return message.content.flatMap(part => (part.type === "toolCall" ? [part.id] : []));
			};
			const mainToolCallIds = new Set(mainMessages.flatMap(messageToolCallIds));
			const priorCallIds = new Set(
				mainMessages.flatMap(message => (message.role === "toolResult" ? [message.toolCallId] : [])),
			);
			for (const callId of mainToolCallIds) priorCallIds.delete(callId);
			const nextCallIds = new Set(mainMessages.flatMap(messageToolCallIds));
			for (const message of mainMessages) {
				if (message.role === "toolResult") nextCallIds.delete(message.toolCallId);
			}

			const contextBefore: Array<{ message: AgentMessage; entryId: string; entryIndex: number }> = [];
			for (let index = start - 1; index >= 0 && priorCallIds.size > 0; index--) {
				const entry = entries[index]!;
				if (entry.type === "reset_boundary" || entry.type === "compaction") break;
				if (entry.type !== "message") continue;
				if (entry.message.role === "user") break;
				if (entry.message.role !== "assistant") continue;
				if (cachedMessageProjections.has(entry.message)) continue;
				const paired = entry.message.content.some(part => part.type === "toolCall" && priorCallIds.has(part.id));
				if (!paired) continue;
				contextBefore.push({ message: entry.message, entryId: entry.id, entryIndex: index });
				for (const part of entry.message.content) {
					if (part.type === "toolCall") priorCallIds.delete(part.id);
				}
			}
			contextBefore.reverse();

			const contextAfter: Array<{ message: AgentMessage; entryId: string; entryIndex: number }> = [];
			for (let index = end; index < entries.length && nextCallIds.size > 0; index++) {
				const entry = entries[index]!;
				if (entry.type === "reset_boundary" || entry.type === "compaction") break;
				if (entry.type !== "message") continue;
				if (entry.message.role === "user") break;
				if (entry.message.role !== "toolResult" || !nextCallIds.delete(entry.message.toolCallId)) continue;
				contextAfter.push({ message: entry.message, entryId: entry.id, entryIndex: index });
			}

			const sourceEntryIds = new Map<AgentMessage, string>();
			const sourceEntryIndices = new Map<AgentMessage, number>();
			const rewindEntryIds = new Set<string>();
			for (let index = start; index < end; index++) {
				const entry = entries[index]!;
				if (entry.type === "message") {
					const message =
						mainMessages.find(candidate => candidate === entry.message) ??
						mainMessages.find(
							candidate =>
								candidate.role === entry.message.role && candidate.timestamp === entry.message.timestamp,
						);
					if (message) {
						sourceEntryIds.set(message, entry.id);
						sourceEntryIndices.set(message, index);
					}
					rewindEntryIds.add(entry.id);
				}
				if (entry.type === "compaction") {
					const message = mainMessages.find(
						message =>
							message.role === "compactionSummary" &&
							Date.parse(entry.timestamp) === message.timestamp &&
							entry.tokensBefore === message.tokensBefore,
					);
					if (message) {
						sourceEntryIds.set(message, entry.id);
						sourceEntryIndices.set(message, index);
					}
				}
				if (entry.type === "branch_summary") {
					const message = mainMessages.find(
						candidate =>
							candidate.role === "branchSummary" &&
							candidate.fromId === entry.fromId &&
							Date.parse(entry.timestamp) === candidate.timestamp,
					);
					if (message) {
						sourceEntryIds.set(message, entry.id);
						sourceEntryIndices.set(message, index);
					}
				}
			}
			for (const context of contextBefore) {
				sourceEntryIds.set(context.message, context.entryId);
				sourceEntryIndices.set(context.message, context.entryIndex);
				rewindEntryIds.add(context.entryId);
			}
			for (const context of contextAfter) {
				sourceEntryIds.set(context.message, context.entryId);
				sourceEntryIndices.set(context.message, context.entryIndex);
				rewindEntryIds.add(context.entryId);
			}
			const customEntries = entries.slice(start, end);
			for (const message of mainMessages) {
				if (message.role !== "custom") continue;
				const matchingIndex = customEntries.findIndex(
					entry =>
						(entry.type === "custom_message" || entry.type === "custom") &&
						entry.customType === message.customType &&
						Date.parse(entry.timestamp) === message.timestamp &&
						(entry.type === "custom" ||
							entry.content === message.content ||
							JSON.stringify(entry.content) === JSON.stringify(message.content)),
				);
				if (matchingIndex >= 0) {
					const source = customEntries[matchingIndex]!;
					sourceEntryIds.set(message, source.id);
					sourceEntryIndices.set(message, start + matchingIndex);
					if (source.type === "custom_message") rewindEntryIds.add(source.id);
					customEntries.splice(matchingIndex, 1);
				}
			}

			const messages = [
				...contextBefore.map(context => context.message),
				...mainMessages,
				...contextAfter.map(context => context.message),
			];
			const liveMessages: AgentMessage[] = [];
			const projectedPartialToolCallIds = new Set<string>();
			let projectedToolCallIds: Set<string> | undefined;
			if (includeLive && liveToolResults.size > 0) {
				const toolCallIds = new Set<string>();
				projectedToolCallIds = toolCallIds;
				const collectToolCallIds = (message: AgentMessage): void => {
					if (message.role !== "assistant") return;
					for (const part of message.content) {
						if (part.type === "toolCall") toolCallIds.add(part.id);
					}
				};
				for (const message of messages) collectToolCallIds(message);
				if (liveAssistantMessage) collectToolCallIds(liveAssistantMessage);
			}
			if (liveAssistantMessage && messages.includes(liveAssistantMessage)) {
				liveAssistantMessage = undefined;
				liveAssistantPendingPersistence = false;
			} else if (includeLive && liveAssistantMessage) {
				liveMessages.push(liveAssistantMessage);
			}
			for (const [toolCallId, liveResult] of liveToolResults) {
				const terminalMessage = messages.find(
					message => message.role === "toolResult" && message.toolCallId === toolCallId,
				);
				if (terminalMessage?.role === "toolResult") {
					if (liveResult.message !== terminalMessage || liveResult.partial) {
						liveToolResults.set(toolCallId, { message: terminalMessage, partial: false });
					}
				} else if (projectedToolCallIds?.has(toolCallId)) {
					// Keep the bounded live projection in transcript order. Older
					// results remain in history instead of trailing the current reply.
					liveMessages.push(liveResult.message);
					if (liveResult.partial) projectedPartialToolCallIds.add(toolCallId);
				}
			}
			messages.push(...liveMessages);
			const mainIds = new Map(mainMessages.map((message, index) => [message, index]));
			const messageIds = new Map<AgentMessage, string>();
			const messageEntryIds = new Map<AgentMessage, string>();
			messages.forEach((message, index) => {
				const entryId = sourceEntryIds.get(message);
				if (entryId && rewindEntryIds.has(entryId)) messageEntryIds.set(message, entryId);
				const mainIndex = mainIds.get(message);
				const matchingRuntimeMessage =
					message.role === "custom"
						? session.messages.find(
								candidate =>
									candidate.role === "custom" &&
									candidate.customType === message.customType &&
									candidate.timestamp === message.timestamp &&
									(candidate.content === message.content ||
										JSON.stringify(candidate.content) === JSON.stringify(message.content)),
							)
						: undefined;
				const stableId =
					stableMessageIds.get(message) ??
					(matchingRuntimeMessage ? stableMessageIds.get(matchingRuntimeMessage) : undefined);
				const sourceIndex = sourceEntryIndices.get(message);
				const liveIndex = liveMessages.indexOf(message);
				const liveBaseIndex = Math.max(entries.length, start + mainMessages.length);
				const messageIndex =
					sourceIndex ?? (liveIndex >= 0 ? liveBaseIndex + liveIndex : start + (mainIndex ?? index));
				const hasToolCall =
					message.role === "assistant" &&
					!cachedMessageProjections.has(message) &&
					message.content.some(part => part.type === "toolCall");
				const messageId = stableId ?? (hasToolCall ? `m:${messageIndex}` : (entryId ?? `m:${messageIndex}`));
				stableMessageIds.set(message, messageId);
				messageIds.set(message, messageId);
			});
			const renderMessageIds = new Set(mainMessages.map(message => messageIds.get(message)!));
			if (includeLive) for (const message of liveMessages) renderMessageIds.add(messageIds.get(message)!);
			const sources = new Map<string, RemoteBlockTextSource>();
			const projection = projectRemoteMessages({
				sessionId,
				messages,
				messageIds,
				messageEntryIds,
				cachedMessages: session.obfuscator?.obfuscates() ? undefined : cachedMessageProjections,
				renderMessageIds,
				streaming: includeLive && session.isStreaming,
				runningToolCallIds: includeLive ? runningToolCallIds : undefined,
				partialToolCallIds: includeLive ? projectedPartialToolCallIds : undefined,
				rewindPointForEntry: (entryId, blockId) => getPointHandle(sessionId, entryId, blockId),
				obfuscator: session.obfuscator,
				taskResultMode: "receipt",
				beforeBlockId: blockBefore,
				limit,
				onBlockProjected: (block, message, cacheable, attachmentMessage) => {
					if (block.kind !== "user" && block.kind !== "assistant" && !block.attachments?.length) return;
					const messageId = messageIds.get(message);
					if (!messageId) return;
					sources.set(block.blockId, {
						message,
						messageId,
						branchRevision,
						cold: !liveMessages.includes(message),
						cacheable,
						...(attachmentMessage
							? {
									attachmentMessage,
									attachmentMessageId:
										sourceEntryIds.get(attachmentMessage) ?? messageIds.get(attachmentMessage),
								}
							: {}),
					});
				},
			});
			for (const block of projection.blocks) {
				const source = sources.get(block.blockId);
				if (source) {
					if (block.attachments?.length) {
						for (const attachment of block.attachments) {
							if (
								!attachment.attachmentId.startsWith("attachment:") &&
								(source.attachmentMessage === undefined || source.attachmentMessage === source.message)
							)
								continue;
							attachmentSources.set(attachment.attachmentId, {
								blockId: block.blockId,
								messageId: source.messageId,
								...(source.attachmentMessageId ? { attachmentMessageId: source.attachmentMessageId } : {}),
							});
						}
					}
					if (!source.cold) blockTextSources.set(block.blockId, source);
					if (source.cacheable && source.cold && !session.obfuscator?.obfuscates()) {
						cacheProjectedMessage(
							source.message,
							block,
							projection.rewindPoints.filter(point => point.blockId === block.blockId),
						);
					}
				}
			}
			while (blockTextSources.size > 100) blockTextSources.delete(blockTextSources.keys().next().value!);
			return projection;
		});
	};

	const recentTranscriptProjection = (limit: number) => {
		const sessionId = session.sessionManager.getSessionId();
		const rawBranchRevision = session.sessionManager.branchNavigationRevision ?? 0;
		const entries = branchView();
		const resetStart = resetStartFor(entries);
		syncProjectionBranch(sessionId, rawBranchRevision, resetStart, entries);
		const branchRevision = projectionBranchRevision;
		refreshRuntimeMessageGeneration(entries);
		const start = Math.max(resetStart, entries.length - REMOTE_HISTORY_SNAPSHOT_ENTRY_WINDOW);
		const projection = coldHistoryPage(entries, start, entries.length, branchRevision, undefined, limit, true);
		const blockBefore = projection.beforeBlockId;
		const before =
			blockBefore !== undefined
				? encodeHistoryCursor({
						sessionId,
						branchRevision,
						start,
						end: entries.length,
						resetStart,
						branchLength: entries.length,
						blockBefore,
					})
				: start > resetStart
					? encodeHistoryCursor({
							sessionId,
							branchRevision,
							start: Math.max(resetStart, start - REMOTE_HISTORY_ENTRY_PAGE_SIZE),
							end: start,
							resetStart,
							branchLength: entries.length,
						})
					: undefined;
		rememberProjectionAttachments(projection.attachments);
		return { ...projection, before, branchRevision };
	};

	const getAgents = (): RemoteAgent[] => {
		return ui.getAgents().map(agent => ({
			...agent,
			title: redact(agent.title),
			...(agent.activity ? { activity: redact(agent.activity) } : {}),
			result: agent.result ? redact(agent.result) : undefined,
			...(agent.name ? { name: redact(agent.name) } : {}),
			...(agent.role ? { role: redact(agent.role) } : {}),
			...(agent.model ? { model: redact(agent.model) } : {}),
			...(agent.effort ? { effort: redact(agent.effort) } : {}),
			tool: agent.status === "running" && agent.tool ? redact(agent.tool) : undefined,
			intent: agent.status === "running" && agent.intent ? redact(agent.intent) : undefined,
		}));
	};
	const getTodos = (): RemoteTodo[] => {
		return ui.getTodos().map(todo => ({
			...todo,
			text: redact(todo.text),
			...(todo.phase !== undefined ? { phase: redact(todo.phase) } : {}),
		}));
	};

	const getStatus = () => {
		const sessionId = session.sessionManager.getSessionId();
		const cwd = session.sessionManager.getCwd();
		const header = session.sessionManager.getHeader();
		const ask = getAsk();
		const subagentCount = ui.getSubagentCount?.() ?? getAgents().length;
		const state = ask ? "waiting" : session.isStreaming || session.isRunActive ? "working" : "idle";
		const context = session.getContextUsage();
		const rate = session.tokenRate.rate();
		const effort = session.configuredThinkingLevel();
		const usage = session.sessionManager.getUsageStatistics();
		const gitBranch = ui.getGitBranch?.();
		const gitStatus = ui.getGitStatus?.();
		const modelDialRate = ui.getModelDialRate?.();
		const cachedTreeCost = ui.getSubagentTreeCost?.();
		const cachedTreeTokens = ui.getSubagentTreeTokens?.();
		const tree =
			cachedTreeCost === undefined || cachedTreeTokens === undefined ? session.getSubagentTreeSpend?.() : undefined;
		const treeCost = cachedTreeCost ?? tree?.cost ?? 0;
		const treeTokens = cachedTreeTokens ?? tree?.tokens ?? 0;
		const spend = sessionSpend(usage.cost, usage.subagentCost ?? 0, treeCost);
		const tokenSpend = sessionTokenSpend(sessionUsageTokens(usage), usage.subagentTokens ?? 0, treeTokens);
		const timeSpentMs = ui.getTimeSpentMs?.();
		const status = {
			sessionId,
			project: redact(path.basename(cwd) || cwd),
			title: redact(header?.title || path.basename(cwd) || "Untitled session"),
			state,
			...(session.model ? { model: redact(formatModelStringWithRouting(session.model)) } : {}),
			...(effort ? { effort: redact(effort) } : {}),
			...(session.runStartedAt !== undefined ? { elapsedMs: Math.max(0, Date.now() - session.runStartedAt) } : {}),
			...(context ? { contextUsed: context.tokens, contextLimit: context.contextWindow } : {}),
			...(rate !== null ? { tokenRate: rate } : {}),
			...(subagentCount > 0 ? { subagentCount } : {}),
			inputTokens: usage.input,
			outputTokens: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
			sessionTokens: tokenSpend.total,
			subagentTokens: tokenSpend.subagents,
			cost: usage.cost,
			sessionCost: spend.own + spend.subagents,
			...(gitStatus !== undefined ? { gitStatus } : {}),
			...(typeof modelDialRate === "number" &&
			Number.isFinite(modelDialRate) &&
			modelDialRate >= 0 &&
			modelDialRate <= 1
				? { modelDialRate }
				: {}),
			...(gitBranch ? { gitBranch: redact(gitBranch) } : {}),
			...(timeSpentMs !== undefined ? { timeSpentMs } : {}),
		} as const;
		return status;
	};
	const ensureOperation = (state: RemoteActorState, operation: RemoteOperation): boolean => {
		if (state.operations.has(operation.operationId)) return false;
		while (state.operations.size >= 20) {
			const oldest = state.operations.keys().next().value;
			if (oldest === undefined) break;
			state.operations.delete(oldest);
		}
		state.operations.set(operation.operationId, {
			...operation,
			actor: { name: redact(state.actor.name).slice(0, 80) },
		});
		notify();
		return true;
	};
	const updateOperation = (state: RemoteActorState, operationId: string, patch: Partial<RemoteOperation>): void => {
		if (!state.authorization.isAuthorized() || actorStates.get(actorKey(state.actor)) !== state) return;
		const previous = state.operations.get(operationId);
		if (!previous) return;
		state.operations.set(operationId, { ...previous, ...patch });
		notify();
	};
	const updateBtwTopic = (topic: RemoteBtwTopic): void => {
		for (const state of actorStates.values()) {
			if (!state.topics.has(topic.topicId)) continue;
			const operationId = state.topicOperations.get(topic.topicId);
			if (!operationId || topic.status === "running") continue;
			const failed = topic.status === "error";
			const cancelled = topic.status === "cancelled" || topic.status === "interrupted";
			updateOperation(state, operationId, {
				state: failed ? "failed" : cancelled ? "cancelled" : "complete",
				...(failed ? { code: "btw_failed" } : {}),
				message: failed
					? "Side question failed."
					: cancelled
						? "Side question cancelled."
						: "Side question complete.",
				result: { topicId: topic.topicId },
			});
			state.topicOperations.delete(topic.topicId);
		}
		notify();
	};
	const startRemoteBtw = (
		action: Extract<RemoteSessionAction, { kind: "btw" }>,
		actor: RemoteActor,
		authorization?: RemoteActionAuthorization,
	): void => {
		const state = actorState(actor, authorization);
		if (!state) throw new Error("Remote control is no longer active.");
		if (action.operation === "history") {
			notify();
			return;
		}
		if (action.operation === "follow_up" && (!action.topicId || !state.topics.has(action.topicId))) {
			throw new Error("That side question is not available on this device.");
		}
		if (!ensureOperation(state, { operationId: action.operationId, kind: "btw", state: "running" })) return;
		if (action.operation === "cancel") {
			if (!state.topics.has(action.topicId) || !ui.cancelBtw?.(action.topicId)) {
				updateOperation(state, action.operationId, {
					state: "failed",
					code: "topic_not_running",
					message: "That side question is not running on this device.",
				});
				return;
			}
			state.topicOperations.set(action.topicId, action.operationId);
			const topic = ui.getBtwTopics?.([action.topicId])[0];
			if (topic) updateBtwTopic(topic);
			return;
		}
		const abort = new AbortController();
		const release = authorization?.onRevoke(() => abort.abort());
		void (async () => {
			try {
				const topicId = await ui.startBtw?.(
					action.question,
					action.operation === "follow_up" ? action.topicId : undefined,
					abort.signal,
					action.images?.map(toImage),
				);
				release?.();
				if (!topicId) {
					updateOperation(state, action.operationId, {
						state: abort.signal.aborted ? "cancelled" : "failed",
						code: abort.signal.aborted ? "control_revoked" : "btw_rejected",
						message: abort.signal.aborted ? "Control was revoked." : "The side question could not start.",
					});
					return;
				}
				if (!authorization?.isAuthorized() || actorStates.get(actorKey(actor)) !== state) {
					ui.cancelBtw?.(topicId);
					return;
				}
				state.topics.add(topicId);
				while (state.topics.size > 100) {
					const oldest = state.topics.values().next().value;
					if (oldest === undefined) break;
					state.topics.delete(oldest);
					state.topicOperations.delete(oldest);
				}
				state.topicOperations.set(topicId, action.operationId);
				updateOperation(state, action.operationId, { result: { topicId } });
				const topic = ui.getBtwTopics?.([topicId])[0];
				if (topic) updateBtwTopic(topic);
			} catch {
				release?.();
				updateOperation(state, action.operationId, {
					state: "failed",
					code: "btw_rejected",
					message: "The side question could not start.",
				});
			}
		})();
	};
	const startCompact = (
		action: Extract<RemoteSessionAction, { kind: "compact" }>,
		actor: RemoteActor,
		authorization?: RemoteActionAuthorization,
	): void => {
		const state = actorState(actor, authorization);
		if (!state) throw new Error("Remote control is no longer active.");
		const mode = action.mode ? findCompactMode(action.mode) : undefined;
		if (action.mode && !mode) throw new Error("That compaction mode is unavailable.");
		if (mode?.rejectsFocus && action.focus?.trim())
			throw new Error("That compaction mode does not accept focus text.");
		const messageCount = session.sessionManager.getEntries().filter(entry => entry.type === "message").length;
		if (messageCount < 2) {
			ensureOperation(state, {
				operationId: action.operationId,
				kind: "compact",
				state: "failed",
				code: "nothing_to_compact",
				message: "Nothing to compact (no messages yet).",
			});
			return;
		}
		if (!ensureOperation(state, { operationId: action.operationId, kind: "compact", state: "running" })) return;
		const abort = new AbortController();
		const release = authorization?.onRevoke(() => abort.abort());
		void (async () => {
			try {
				const result = await ui.compact?.(action.focus, action.mode, abort.signal);
				release?.();
				if (!authorization?.isAuthorized() || actorStates.get(actorKey(actor)) !== state) return;
				const complete = result === "ok";
				const cancelled = result === "cancelled";
				updateOperation(state, action.operationId, {
					state: complete ? "complete" : cancelled ? "cancelled" : "failed",
					...(complete
						? { message: "Context compaction complete." }
						: cancelled
							? { message: "Context compaction cancelled." }
							: { code: "compact_failed", message: "Context compaction failed." }),
				});
			} catch {
				release?.();
				updateOperation(state, action.operationId, {
					state: abort.signal.aborted ? "cancelled" : "failed",
					code: abort.signal.aborted ? "control_revoked" : "compact_failed",
					message: abort.signal.aborted ? "Control was revoked." : "Context compaction failed.",
				});
			}
		})();
	};
	const startRewind = (
		action: Extract<RemoteSessionAction, { kind: "rewind" }>,
		actor: RemoteActor,
		authorization?: RemoteActionAuthorization,
	): void => {
		const state = actorState(actor, authorization);
		if (!state) throw new Error("Remote control is no longer active.");
		if (action.operation === "tree") {
			if (!ensureOperation(state, { operationId: action.operationId, kind: "rewind", state: "running" })) return;
			setTimeout(() => {
				if (!authorization?.isAuthorized() || actorStates.get(actorKey(actor)) !== state) return;
				try {
					const tree = remoteRewindTree(action.before);
					updateOperation(state, action.operationId, { state: "complete", result: { tree } });
				} catch {
					updateOperation(state, action.operationId, {
						state: "failed",
						code: "rewind_cursor_invalid",
						message: "The rewind tree could not be loaded.",
					});
				}
			}, 0);
			return;
		}
		if (!action.confirmed) throw new Error("Confirm the exact rewind target first.");
		const binding = pointBindings.get(action.pointId);
		if (
			!binding ||
			binding.sessionId !== session.sessionManager.getSessionId() ||
			(action.blockId !== undefined && binding.blockId !== action.blockId)
		) {
			throw new Error("The selected rewind target is stale or does not match that message.");
		}
		const entry = session.sessionManager.getEntry(binding.entryId);
		if (!entry || !isTranscriptEntry(entry)) throw new Error("The selected rewind point is no longer navigable.");
		if (action.blockId && !branchView().some(item => item.id === binding.entryId)) {
			throw new Error("The selected message is no longer on the current branch.");
		}
		const summaryEnabled = ui.isBranchSummaryEnabled?.() ?? false;
		if ((summaryEnabled && action.summarize === undefined) || (!summaryEnabled && action.summarize === true)) {
			throw new Error("The branch summary choice is missing or no longer available.");
		}
		if (!ensureOperation(state, { operationId: action.operationId, kind: "rewind", state: "running" })) return;
		const summarize = action.summarize === true;
		const isUserRequest = entry.type === "message" && entry.message.role === "user" && isUserRequestEntry(entry);
		const release = authorization?.onRevoke(() => session.abortBranchSummary());
		void (async () => {
			try {
				const complete = await ui.rewind?.(binding.entryId, summarize, authorization!);
				release?.();
				if (!authorization?.isAuthorized() || actorStates.get(actorKey(actor)) !== state) return;
				updateOperation(state, action.operationId, {
					state: complete ? "complete" : "failed",
					...(complete
						? {
								message: "Session moved to the selected branch point.",
								result: {
									blockId: binding.blockId,
									pointId: action.pointId,
									...(isUserRequest ? { restoredTo: "desktop_composer" as const } : {}),
								},
							}
						: { code: "rewind_cancelled", message: "The selected branch point was not applied." }),
				});
			} catch {
				release?.();
				updateOperation(state, action.operationId, {
					state: "failed",
					code: "rewind_failed",
					message: "The selected branch point could not be applied.",
				});
			}
		})();
	};

	const privateProjection = (
		actor?: RemoteActor,
	): Partial<Pick<RemoteSessionProjection, "btwTopics" | "operations">> => {
		if (!actor) return {};
		const state = actorStates.get(actorKey(actor));
		if (!state) return {};
		if (!state.authorization.isAuthorized()) {
			clearActorState(actorKey(actor));
			return {};
		}
		return {
			btwTopics: (ui.getBtwTopics?.([...state.topics]) ?? []).map(topic => ({
				...topic,
				title: topic.title ? redact(topic.title) : undefined,
				turns: topic.turns.map(turn => ({
					...turn,
					question: redact(turn.question),
					answer: redact(turn.answer),
					error: turn.error ? redact(turn.error) : undefined,
				})),
			})),
			operations: [...state.operations.values()].map(operation => ({
				...operation,
				message: operation.message ? redact(operation.message) : undefined,
				...(operation.result?.tree
					? {
							result: {
								...operation.result,
								tree: {
									...operation.result.tree,
									nodes: operation.result.tree.nodes.map(node => ({
										...node,
										label: node.label ? redact(node.label) : undefined,
										preview: redact(node.preview),
										reason: node.reason ? redact(node.reason) : undefined,
									})),
								},
							},
						}
					: {}),
			})),
		};
	};

	const resolveBlockTextSource = (
		blockId: string,
		branchRevision: number,
		entries: readonly SessionEntry[],
		resetStart: number,
	): RemoteBlockTextSource | undefined => {
		const entry = entries.find(
			(candidate, index) =>
				index >= resetStart &&
				(candidate.type === "message" || candidate.type === "custom_message") &&
				(blockId === candidate.id || blockId.startsWith(`${candidate.id}:`)),
		);
		if (entry?.type === "message") {
			return { message: entry.message, messageId: entry.id, branchRevision, cold: true };
		}
		if (entry?.type === "custom_message") {
			return { message: customMessageFromEntry(entry), messageId: entry.id, branchRevision, cold: true };
		}
		const match = /^m:(0|[1-9]\d*)(?::|$)/.exec(blockId);
		if (match) {
			const index = Number(match[1]);
			const candidate = entries[index];
			if (index >= resetStart && candidate?.type === "message") {
				return { message: candidate.message, messageId: `m:${index}`, branchRevision, cold: true };
			}
		}
		const liveMessages = [liveAssistantMessage, ...(entries.length === 0 ? session.messages : [])].filter(
			(message): message is AgentMessage => message !== undefined,
		);
		for (const message of liveMessages) {
			const messageId = stableMessageIds.get(message);
			if (messageId && (blockId === messageId || blockId.startsWith(`${messageId}:`))) {
				return { message, messageId, branchRevision };
			}
		}
		return undefined;
	};

	const messageForAttachmentEntry = (messageId: string): AgentMessage | undefined => {
		const entry = session.sessionManager.getEntry(messageId);
		if (entry?.type === "message") return entry.message;
		if (entry?.type === "custom_message") return customMessageFromEntry(entry);
		return session.messages.find(message => stableMessageIds.get(message) === messageId);
	};
	const projectAttachmentFromLocator = (
		attachmentId: string,
		locator: RemoteAttachmentLocator,
	): { mime: string; data: string } | undefined =>
		readColdTransiently(() => {
			const attachmentMessageId = locator.attachmentMessageId ?? locator.messageId;
			const attachmentMessage = messageForAttachmentEntry(attachmentMessageId);
			if (!attachmentMessage) return undefined;
			const wireMessageId = attachmentMessage.role === "toolResult" ? locator.blockId : attachmentMessageId;
			return projectRemoteMessages({
				sessionId: session.sessionManager.getSessionId(),
				messages: [attachmentMessage],
				messageIds: new Map([[attachmentMessage, wireMessageId]]),
				taskResultMode: "receipt",
				obfuscator: session.obfuscator,
				targetBlockId: locator.blockId,
			}).attachments.get(attachmentId);
		});

	const projectAttachmentFromSource = (
		attachmentId: string,
		blockId: string,
		source: RemoteBlockTextSource,
		branchRevision: number,
	): { mime: string; data: string } | undefined => {
		if (source.branchRevision !== branchRevision) return undefined;
		const attachmentMessage = source.attachmentMessage ?? source.message;
		const attachmentMessageId = attachmentMessage.role === "toolResult" ? blockId : source.messageId;
		const project = () =>
			projectRemoteMessages({
				sessionId: session.sessionManager.getSessionId(),
				messages: [attachmentMessage],
				messageIds: new Map([[attachmentMessage, attachmentMessageId]]),
				taskResultMode: "receipt",
				obfuscator: session.obfuscator,
				targetBlockId: blockId,
			}).attachments.get(attachmentId);
		return source.cold ? readColdTransiently(project) : project();
	};
	return {
		getSessionId: () => session.sessionManager.getSessionId(),
		getStatus,
		getBranchRevision: () => {
			const entries = branchView();
			syncProjectionBranch(
				session.sessionManager.getSessionId(),
				session.sessionManager.branchNavigationRevision ?? 0,
				resetStartFor(entries),
				entries,
			);
			return projectionBranchRevision;
		},
		getAskId: () => ui.getAsk()?.askId,
		getSnapshot: () => {
			const projection = recentTranscriptProjection(REMOTE_HISTORY_SNAPSHOT_ENTRY_WINDOW);
			const queued = session.getQueuedMessages?.();
			return {
				blocks: projection.blocks,
				branchRevision: projection.branchRevision,
				queuedMessages: {
					steering: queued?.steering.map(redact) ?? [],
					followUp: queued?.followUp.map(redact) ?? [],
					liveSteered: queued?.liveSteered ?? 0,
				},
				...(ui.requestCloseInstance ? { canCloseInstance: true } : {}),
				imagineModeEnabled: session.imagineModeEnabled,
				promptPreset: session.promptPreset ?? DEFAULT_PROMPT_PRESET,
				promptPresets,
				rewindPoints: projection.rewindPoints.map(point => ({
					...point,
					preview: redact(point.preview),
					reason: point.reason ? redact(point.reason) : undefined,
				})),
				before: projection.before,
				ask: getAsk(),
				agents: getAgents(),
				todos: getTodos(),
				goal: (() => {
					const goal = remoteGoal(session);
					return goal ? { ...goal, text: redact(goal.text), status: redact(goal.status) } : undefined;
				})(),
				models: session
					.getAvailableModels()
					.map(formatModelStringWithRouting)
					.filter(model => redact(model) === model),
				efforts: session
					.getAvailableEffortSelectors()
					.map(String)
					.filter(effort => redact(effort) === effort),
				fastModeActive: session.isFastModeActive?.() ?? false,
				globalFastModeEnabled: session.isGlobalFastModeEnabled?.() ?? false,
				compactModes: ui.getCompactModes?.() ?? [],
				branchSummaryEnabled: ui.isBranchSummaryEnabled?.() ?? false,
				transients: [...transients.values()].map(({ event }) => event),
			};
		},
		getPrivateSnapshot: actor => privateProjection(actor),
		getHistory: async (before, limit) => {
			const currentSessionId = session.sessionManager.getSessionId();
			const rawBranchRevision = session.sessionManager.branchNavigationRevision ?? 0;
			const pageLimit = Math.max(1, Math.min(50, limit));
			const entries = branchView();
			const resetStart = resetStartFor(entries);
			syncProjectionBranch(currentSessionId, rawBranchRevision, resetStart, entries);
			const branchRevision = projectionBranchRevision;
			refreshRuntimeMessageGeneration(entries);
			let cursor: RemoteHistoryCursor | undefined;
			if (before !== undefined) {
				cursor = decodeHistoryCursor(before);
				if (!cursor) {
					return { blocks: [], branchRevision, stale: true };
				}
				if (
					cursor.sessionId !== currentSessionId ||
					cursor.branchRevision !== branchRevision ||
					cursor.resetStart !== resetStart ||
					cursor.start < resetStart ||
					cursor.start > cursor.end ||
					cursor.end > cursor.branchLength ||
					cursor.branchLength > entries.length
				) {
					return { blocks: [], branchRevision, stale: true };
				}
			}

			if (!cursor) {
				const page = recentTranscriptProjection(pageLimit);
				return {
					blocks: page.blocks,
					rewindPoints: page.rewindPoints,
					before: page.before,
					branchRevision: page.branchRevision,
				};
			}

			let start = cursor.start;
			let end = cursor.end;
			let blockBefore = cursor.blockBefore;
			while (end > resetStart || blockBefore !== undefined) {
				const includeLive = end === entries.length;
				const page = coldHistoryPage(entries, start, end, branchRevision, blockBefore, pageLimit, includeLive);
				if (page.stale) return { blocks: [], branchRevision, stale: true };
				if (page.blocks.length > 0) {
					const next =
						page.beforeBlockId !== undefined
							? encodeHistoryCursor({
									sessionId: currentSessionId,
									branchRevision,
									start,
									end,
									resetStart,
									branchLength: cursor.branchLength,
									blockBefore: page.beforeBlockId,
								})
							: start > resetStart
								? encodeHistoryCursor({
										sessionId: currentSessionId,
										branchRevision,
										start: Math.max(resetStart, start - REMOTE_HISTORY_ENTRY_PAGE_SIZE),
										end: start,
										resetStart,
										branchLength: cursor.branchLength,
									})
								: undefined;
					rememberProjectionAttachments(page.attachments);
					return {
						blocks: page.blocks,
						rewindPoints: page.rewindPoints,
						before: next,
						branchRevision,
					};
				}
				if (blockBefore !== undefined) {
					if (start === resetStart) break;
					end = start;
					start = Math.max(resetStart, end - REMOTE_HISTORY_ENTRY_PAGE_SIZE);
					blockBefore = undefined;
					continue;
				}
				if (start === resetStart) break;
				end = start;
				start = Math.max(resetStart, end - REMOTE_HISTORY_ENTRY_PAGE_SIZE);
				blockBefore = undefined;
			}
			return { blocks: [], branchRevision };
		},
		getBlockText: (blockId, field) => {
			const sessionId = session.sessionManager.getSessionId();
			const rawBranchRevision = session.sessionManager.branchNavigationRevision ?? 0;
			const entries = branchView();
			const resetStart = resetStartFor(entries);
			syncProjectionBranch(sessionId, rawBranchRevision, resetStart, entries);
			const branchRevision = projectionBranchRevision;
			const source =
				blockTextSources.get(blockId) ?? resolveBlockTextSource(blockId, branchRevision, entries, resetStart);
			if (!source || source.branchRevision !== branchRevision) return undefined;
			let block = source.cachedBlock;
			if (!block) {
				const project = () =>
					projectRemoteMessages({
						sessionId: session.sessionManager.getSessionId(),
						messages: [source.message],
						messageIds: new Map([[source.message, source.messageId]]),
						obfuscator: session.obfuscator,
						targetBlockId: blockId,
					}).blocks[0];
				block = source.cold ? readColdTransiently(project) : project();
				if (!block) return undefined;
				if (!source.cold) source.cachedBlock = block;
			}
			if (block.kind !== "user" && block.kind !== "assistant") return undefined;
			if (field === "editableText" && block.kind !== "user") return undefined;
			return block[field];
		},
		getAttachment: async (attachmentId, offset, length) => {
			const entries = branchView();
			syncProjectionBranch(
				session.sessionManager.getSessionId(),
				session.sessionManager.branchNavigationRevision ?? 0,
				resetStartFor(entries),
				entries,
			);
			let image = attachments.get(attachmentId);
			if (!image) {
				const currentSessionId = session.sessionManager.getSessionId();
				const branchRevision = projectionBranchRevision;
				const resetStart = resetStartFor(entries);
				const locator = attachmentSources.get(attachmentId);
				const blockId = blockIdFromAttachmentId(currentSessionId, attachmentId) ?? locator?.blockId;
				if (locator) image = projectAttachmentFromLocator(attachmentId, locator);
				if (!image && blockId) {
					const source =
						blockTextSources.get(blockId) ?? resolveBlockTextSource(blockId, branchRevision, entries, resetStart);
					if (source) image = projectAttachmentFromSource(attachmentId, blockId, source, branchRevision);
				}
				if (image) cacheAttachment(attachmentId, image);
			}
			if (!image || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0)
				return undefined;
			if (image.data.length % 4 !== 0) return undefined;
			const padding = image.data.endsWith("==") ? 2 : image.data.endsWith("=") ? 1 : 0;
			const size = (image.data.length / 4) * 3 - padding;
			if (size <= 0 || size > MAX_ATTACHMENT_BYTES || offset >= size) return undefined;
			const byteLength = Math.min(length, size - offset);
			const start = Math.floor(offset / 3) * 4;
			const end = Math.ceil((offset + byteLength) / 3) * 4;
			const decoded = Buffer.from(image.data.slice(start, end), "base64");
			const bytes = decoded.subarray(offset % 3, (offset % 3) + byteLength);
			if (bytes.byteLength !== byteLength) return undefined;
			return { mime: image.mime, size, bytes: Uint8Array.from(bytes) };
		},
		getLocalFile: async (requestedPath, offset, length) => {
			if (
				!requestedPath ||
				Buffer.byteLength(requestedPath, "utf8") > MAX_PROJECT_FILE_PATH_BYTES ||
				requestedPath.includes("\0") ||
				!Number.isSafeInteger(offset) ||
				offset < 0 ||
				!Number.isSafeInteger(length) ||
				length <= 0 ||
				length > 128 * 1024
			) {
				return undefined;
			}
			let handle: fs.FileHandle;
			let resolvedPath: string;
			try {
				const home = os.homedir();
				const expandedPath =
					requestedPath === "~"
						? home
						: requestedPath.startsWith("~/")
							? path.resolve(home, requestedPath.slice(2))
							: requestedPath;
				resolvedPath = path.resolve(session.sessionManager.getCwd(), expandedPath);
				const initialStat = await fs.stat(resolvedPath, { bigint: true });
				if (!initialStat.isFile() || initialStat.size > BigInt(MAX_ATTACHMENT_BYTES)) return undefined;
				handle = await fs.open(resolvedPath, fsNative.constants.O_RDONLY | fsNative.constants.O_NONBLOCK);
			} catch {
				return undefined;
			}
			try {
				const stat = await handle.stat({ bigint: true });
				if (
					!stat.isFile() ||
					stat.size > BigInt(MAX_ATTACHMENT_BYTES) ||
					BigInt(offset) > stat.size ||
					(BigInt(offset) === stat.size && stat.size !== 0n)
				) {
					return undefined;
				}
				const size = Number(stat.size);
				const byteLength = size === 0 ? 0 : Math.min(length, size - offset);
				const bytes = Buffer.alloc(byteLength);
				if (byteLength > 0) {
					const { bytesRead } = await handle.read(bytes, 0, byteLength, offset);
					if (bytesRead !== byteLength) return undefined;
				}
				const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
				const afterStat = await handle.stat({ bigint: true });
				const afterVersion = `${afterStat.dev}:${afterStat.ino}:${afterStat.size}:${afterStat.mtimeNs}:${afterStat.ctimeNs}`;
				if (version !== afterVersion) return undefined;
				return {
					name: safeRemoteFileName(path.basename(resolvedPath)),
					mime: "application/octet-stream",
					size,
					version,
					bytes: Uint8Array.from(bytes),
				};
			} catch {
				return undefined;
			} finally {
				await handle.close().catch(() => {});
			}
		},
		getProjectFiles: (requestedPath, cursor, authorization) =>
			listProjectFiles(session, requestedPath, cursor, authorization),
		listResumeSessions: async expectedSessionId => {
			if (resumeInProgress || !ui.resumeSession) return undefined;
			const candidates = await resumeCandidates(expectedSessionId);
			if (!candidates) return undefined;
			const display = (value: string): string => truncateUtf8(redact(oneLine(sanitizeDisplayLine(value))), 512);
			return candidates.map(info => ({
				id: info.id,
				modifiedAt: info.modified.getTime(),
				title: display(info.title || info.lastPrompt || info.firstMessage || "未命名会话"),
				preview: display(info.lastPrompt || info.lastReply || info.firstMessage || "无消息摘要"),
			}));
		},
		resumeSession: async (expectedSessionId, targetSessionId) => {
			if (resumeInProgress || !ui.resumeSession) return false;
			resumeInProgress = true;
			try {
				const candidates = await resumeCandidates(expectedSessionId);
				if (!candidates) return false;
				const selected = candidates.find(info => info.id === targetSessionId);
				const canResume = () => session.sessionManager.getSessionId() === expectedSessionId && !isSessionBusy();
				if (!selected || !canResume()) return false;
				return await ui.resumeSession(selected.path, canResume);
			} finally {
				resumeInProgress = false;
			}
		},
		subscribe: listener => {
			listeners.add(listener);
			const unSession = session.subscribe(event => {
				observeStreamEvent(event);
				pruneRemoteInputs();
				listener();
			});
			const unUi = ui.subscribe?.(notify);
			const unBtw = ui.subscribeBtw?.(topic => {
				updateBtwTopic(topic);
				notify();
			});
			return () => {
				listeners.delete(listener);
				unSession();
				unUi?.();
				unBtw?.();
			};
		},
		applyAction: async (action, actor, authorization, onAccepted) => {
			if (action.kind === "btw") {
				startRemoteBtw(action, actor, authorization);
				return;
			}
			if (action.kind === "compact") {
				startCompact(action, actor, authorization);
				return;
			}
			if (action.kind === "rewind") {
				startRewind(action, actor, authorization);
				return;
			}
			await applyRemoteAction(session, ui, getAsk, trackRemoteInput, action, actor, authorization, onAccepted);
			if (action.kind === "prompt_preset") notify();
		},
		listQuotaResetOptions: async actor => {
			const now = Date.now();
			for (const [selectionId, selection] of quotaResetSelections) {
				if (selection.expiresAt <= now) quotaResetSelections.delete(selectionId);
			}
			const statuses = await session.listResetCredits();
			const accounts = toResetUsageAccounts(statuses).slice(0, 64);
			const options: RemoteQuotaResetOption[] = [];
			for (const account of accounts) {
				const creditId = account.target.creditId ?? account.credit?.id;
				const target = creditId ? { ...account.target, creditId } : undefined;
				const redeemableCount = target ? account.redeemableCount : 0;
				const expiry = target?.creditId ? account.credit?.expiresAt : account.expiresAt;
				const expiresAt = expiry ? Date.parse(expiry) : undefined;
				const selectionId = !account.error && target && redeemableCount > 0 ? randomUUID() : undefined;
				if (selectionId && target) {
					quotaResetSelections.set(selectionId, {
						actorKey: actorKey(actor),
						target,
						expiresAt: now + RESET_SELECTION_TTL_MS,
					});
				}
				options.push({
					...(selectionId ? { selectionId } : {}),
					provider: account.provider,
					providerLabel: truncateUtf8(oneLine(account.providerLabel), 64),
					label: truncateUtf8(oneLine(account.label), 256),
					availableCount: Math.max(0, account.availableCount),
					redeemableCount: Math.max(0, redeemableCount),
					active: account.active,
					...(expiresAt !== undefined && Number.isFinite(expiresAt) ? { expiresAt } : {}),
					...(account.error ? { error: "账户状态暂不可用" } : {}),
					...(account.unavailableReason || !target ? { unavailableReason: "当前不可安全兑换" } : {}),
				});
			}
			while (quotaResetSelections.size > MAX_RESET_SELECTIONS) {
				const first = quotaResetSelections.keys().next().value;
				if (!first) break;
				quotaResetSelections.delete(first);
			}
			return options;
		},
		redeemQuotaReset: async (actor, selectionId) => {
			const selection = quotaResetSelections.get(selectionId);
			if (!selection || selection.expiresAt <= Date.now()) {
				quotaResetSelections.delete(selectionId);
				return { ok: false, code: "selection_expired" };
			}
			if (selection.actorKey !== actorKey(actor)) {
				return { ok: false, code: "selection_unavailable" };
			}
			// A selection is one-shot. A timed-out phone request must not replay a
			// provider mutation when the user checks the result.
			quotaResetSelections.delete(selectionId);
			try {
				const outcome = await session.redeemResetCredit(selection.target);
				return { ok: outcome.ok, code: outcome.code };
			} catch {
				return { ok: false, code: "request_unconfirmed" };
			}
		},
		createSession: async (_actor, authorization) => {
			if (ui.createSession) return ui.createSession(authorization);
			let createdSessionId: string | undefined;
			const created = await session.newSession({
				...(authorization ? { beforeSessionCreated: () => authorization.isAuthorized() } : {}),
				onSessionCreated: sessionId => (createdSessionId = sessionId),
			});
			return created ? createdSessionId : undefined;
		},
		...(ui.requestCloseInstance ? { requestCloseInstance: ui.requestCloseInstance } : {}),
		onControlRequest: ui.onControlRequest,
		onControlStateChanged: ui.onControlStateChanged,
		onControlOpenChanged: ui.onControlOpenChanged,
	};
}

function safeRemoteFileName(name: string): string {
	const basename = name.replace(/\\/g, "/").split("/").at(-1) ?? "";
	const sanitized = basename.replace(/[<>:"|?*\u0000-\u001f\u007f-\u009f]/g, "_").replace(/[. ]+$/g, "");
	if (!sanitized) return "attachment";
	const maxBytes = 180;
	const extension = path.extname(sanitized);
	const extensionBytes = Buffer.byteLength(extension, "utf8");
	if (!extension || extensionBytes >= maxBytes) return truncateUtf8(sanitized, maxBytes) || "attachment";
	const stemBudget = maxBytes - extensionBytes;
	const stem = truncateUtf8(sanitized.slice(0, -extension.length), stemBudget).replace(/[. ]+$/g, "");
	return `${stem || truncateUtf8("attachment", stemBudget) || "a"}${extension}`;
}

function remoteFileDisplayText(text: string, files: readonly RemoteFile[]): string {
	if (files.length === 0) return text;
	// Keep a literal @ in a file name from becoming a second @file mention.
	const displayName = (name: string): string => name.replaceAll("@", "\u2060@");
	const label =
		files.length === 1
			? `附件：${displayName(files[0]!.name)}`
			: `附件：\n${files.map(file => `- ${displayName(file.name)}`).join("\n")}`;
	return text.length > 0 ? `${text}\n\n${label}` : label;
}

interface PreparedRemoteFiles {
	messages: AgentMessage[];
	paths: string[];
}

async function removeRemoteFiles(paths: readonly string[]): Promise<void> {
	for (const filePath of paths) await fs.rm(filePath, { force: true }).catch(() => {});
}

async function prepareRemoteFileMentions(
	session: AgentSession,
	files: readonly RemoteFile[],
	isOwner: boolean,
): Promise<PreparedRemoteFiles> {
	if (files.length === 0) return { messages: [], paths: [] };
	let uploadDirectory: string;
	if (isOwner) {
		uploadDirectory = path.join(os.homedir(), "Downloads");
		await fs.mkdir(uploadDirectory, { recursive: true, mode: 0o700 });
	} else {
		const localRoot = path.resolve(
			resolveLocalRoot({
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				getSessionId: () => session.sessionManager.getSessionId(),
			}),
		);
		await fs.mkdir(localRoot, { recursive: true, mode: 0o700 });
		const realRoot = await fs.realpath(localRoot);
		uploadDirectory = path.join(realRoot, "remote-uploads");
		await fs.mkdir(uploadDirectory, { recursive: true, mode: 0o700 });
		const realUploadDirectory = await fs.realpath(uploadDirectory);
		if (!isWithinDirectory(realRoot, realUploadDirectory)) {
			throw new Error("Remote attachment storage must stay inside the session artifact directory.");
		}
		uploadDirectory = realUploadDirectory;
	}

	const messages: AgentMessage[] = [];
	const paths: string[] = [];
	try {
		for (const file of files) {
			const name = safeRemoteFileName(file.name);
			const extension = path.extname(name);
			const stem = extension ? name.slice(0, -extension.length) : name;
			const prefix = isOwner ? "" : `${randomUUID()}-`;
			let filePath: string;
			let handle: fs.FileHandle;
			for (let collision = 0; ; collision++) {
				const candidateName = collision === 0 ? name : `${stem} (${collision})${extension}`;
				filePath = path.join(uploadDirectory, `${prefix}${candidateName}`);
				try {
					handle = await fs.open(filePath, "wx", 0o600);
					break;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
			}
			try {
				paths.push(filePath);
				try {
					await handle.writeFile(file.bytes);
				} finally {
					await handle.close();
				}
			} finally {
				file.bytes.fill(0);
			}
			try {
				const fileMentions = await generateFileMentionMessages([filePath], session.sessionManager.getCwd());
				if (fileMentions.length === 0) {
					messages.push({
						role: "fileMention",
						files: [
							{
								path: file.name,
								content: `Original attachment is stored at ${filePath} and can be read in full.`,
								byteSize: file.bytes.byteLength,
								skippedReason: "binary",
							},
						],
						timestamp: Date.now(),
					});
					continue;
				}
				for (const fileMention of fileMentions) {
					for (const attachment of fileMention.files) {
						attachment.path = file.name;
						attachment.content += `\n\nOriginal attachment is stored at ${filePath} and can be read in full.`;
					}
					messages.push(fileMention);
				}
			} catch {
				messages.push({
					role: "fileMention",
					files: [
						{
							path: file.name,
							content: `Original attachment is stored at ${filePath} and can be read in full.`,
							byteSize: file.bytes.byteLength,
							skippedReason: "binary",
						},
					],
					timestamp: Date.now(),
				});
			}
		}
		return { messages, paths };
	} catch (error) {
		await removeRemoteFiles(paths);
		throw error;
	}
}

async function applyRemoteAction(
	session: AgentSession,
	ui: RemoteSessionUi,
	getAsk: () => RemoteAsk | undefined,
	trackRemoteInput: (messages: readonly AgentMessage[], authorization: RemoteActionAuthorization) => void,
	action: RemoteSessionAction,
	actor: RemoteActor,
	authorization?: RemoteActionAuthorization,
	onAccepted?: () => void,
): Promise<void> {
	if (authorization && !authorization.isAuthorized()) throw new Error("Remote control is no longer active.");
	if (action.kind === "goal") {
		if (!authorization || !ui.handleGoalAction) {
			throw new Error("电脑上的 OMP 版本不支持目标操作，请更新后重试。");
		}
		const remoteSender = sanitizeDisplayLine(actor.name);
		const onPromptAccepted = () => {
			if (!authorization.isAuthorized()) return;
			onAccepted?.();
		};
		const context: RemoteGoalActionContext = {
			isAuthorized: () => authorization.isAuthorized(),
			...(remoteSender ? { remoteSender } : {}),
			remoteSenderIdentityId: actor.identityId,
			remoteSenderIsOwner: authorization.isOwner,
			onPromptQueued: messages => trackRemoteInput(messages, authorization),
			onPromptAccepted,
		};
		await ui.handleGoalAction(action, context);
		return;
	}
	if (action.kind === "global_fast") {
		if (authorization?.isOwner !== true) {
			throw new Error("Only the computer owner can change Global Fast.");
		}
		if (action.enabled === undefined) {
			if (Object.hasOwn(action, "enabled")) throw new Error("Global Fast needs an on/off value.");
			await session.toggleGlobalFastMode();
			return;
		}
		if (typeof action.enabled !== "boolean") throw new Error("Global Fast needs an on/off value.");
		await session.setGlobalFastMode(action.enabled);
		return;
	}
	if (action.kind === "set_imagine") {
		// Imagine enables cross-project memory access, so remote session control alone is not enough.
		if (authorization?.isOwner !== true) {
			throw new Error("Only the computer owner can change Imagine mode.");
		}
		if (typeof action.enabled !== "boolean") throw new Error("Imagine mode needs an on/off value.");
		if (authorization && !authorization.isAuthorized()) {
			throw new Error("Remote control was revoked before Imagine mode changed.");
		}
		await session.setImagineMode(action.enabled);
		if (authorization && !authorization.isAuthorized()) {
			throw new Error("Remote control was revoked before Imagine mode changed.");
		}
		return;
	}
	if (action.kind === "ask") {
		if (getAsk()?.unsupported || !ui.answerAsk(action.askId, action.answers))
			throw new Error("The Ask form is no longer available or its answers are invalid.");
		return;
	}
	if (action.kind === "interrupt") {
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		return;
	}
	if (action.kind === "model") {
		const model = session
			.getAvailableModels()
			.find(candidate => formatModelStringWithRouting(candidate) === action.model);
		if (!model) throw new Error("That model is not available in this session.");
		await session.setModelTemporary(
			model,
			undefined,
			undefined,
			authorization ? () => authorization.isAuthorized() : undefined,
		);
		if (authorization && !authorization.isAuthorized()) {
			throw new Error("Remote control was revoked before the model change completed.");
		}
		return;
	}
	if (action.kind === "effort") {
		const allowed = session.getAvailableEffortSelectors().map(String);
		if (action.effort !== "auto" && !allowed.includes(action.effort)) {
			throw new Error("That effort level is not available for the current model.");
		}
		session.setThinkingLevel(action.effort as Parameters<AgentSession["setThinkingLevel"]>[0]);
		return;
	}
	if (action.kind === "prompt_preset") {
		if (!isPromptPresetName(action.preset) || !(await hasPromptPreset(session.promptPresetAgentDir, action.preset))) {
			throw new Error("That prompt preset is not available in this session.");
		}
		if (authorization && !authorization.isAuthorized()) {
			throw new Error("Remote control was revoked before the prompt preset change started.");
		}
		await session.setPromptPreset(action.preset);
		if (authorization && !authorization.isAuthorized()) {
			throw new Error("Remote control was revoked before the prompt preset change completed.");
		}
		return;
	}
	if (action.kind === "btw" || action.kind === "compact" || action.kind === "rewind") {
		throw new Error("This remote action must use its dedicated lifecycle handler.");
	}
	if (action.kind === "new_session") throw new Error("New session is handled by the remote controller.");
	const globalFastCommand = parseGlobalFastCommand(action.text);
	if (globalFastCommand !== undefined) {
		if (action.images?.length || action.files?.length) throw new Error("Global Fast does not accept attachments.");
		if (authorization?.isOwner !== true) {
			throw new Error("Only the computer owner can change Global Fast.");
		}
		if (globalFastCommand === "toggle") await session.toggleGlobalFastMode();
		else await session.setGlobalFastMode(globalFastCommand === "on");
		return;
	}

	const onPromptQueued = authorization
		? (messages: readonly AgentMessage[]) => trackRemoteInput(messages, authorization)
		: undefined;
	const onPromptAccepted = () => {
		if (authorization && !authorization.isAuthorized()) return;
		onAccepted?.();
	};
	const sender = sanitizeDisplayLine(actor.name);
	const preparedFiles = action.files?.length
		? await prepareRemoteFileMentions(session, action.files, authorization?.isOwner === true)
		: { messages: [], paths: [] };
	if (authorization && !authorization.isAuthorized()) {
		await removeRemoteFiles(preparedFiles.paths);
		throw new Error("Remote control is no longer active.");
	}
	const text = remoteFileDisplayText(action.text, action.files ?? []);
	const queueOptions = {
		attribution: "user" as const,
		...(sender ? { remoteSender: sender } : {}),
		remoteSenderIdentityId: actor.identityId,
		...(authorization?.isOwner !== undefined ? { remoteSenderIsOwner: authorization.isOwner } : {}),
		...(preparedFiles.messages.length > 0 ? { prependMessages: preparedFiles.messages } : {}),
		...(onPromptQueued ? { onPromptQueued } : {}),
		...(authorization || onAccepted ? { onPromptAccepted } : {}),
	};
	const images = action.images?.map(image => toImage(image));
	try {
		if (action.kind === "steer") {
			await session.steer(text, images, queueOptions);
		} else if (action.kind === "queue") {
			await session.followUp(text, images, queueOptions);
		} else {
			const content: string | (TextContent | ImageContent)[] = images?.length
				? [{ type: "text", text }, ...images]
				: text;
			await session.sendUserMessage(content, queueOptions);
		}
	} catch (error) {
		if (error instanceof PromptDroppedError || (authorization && !authorization.isAuthorized())) {
			await removeRemoteFiles(preparedFiles.paths);
		}
		throw error;
	}
}

function parseGlobalFastCommand(text: string): "on" | "off" | "toggle" | undefined {
	const words = text.trim().split(/\s+/);
	if (words[0]?.toLowerCase() !== "/globalfast") return undefined;
	if (words.length === 1) return "toggle";
	if (words.length === 2) {
		const target = words[1]!.toLowerCase();
		if (target === "on" || target === "off" || target === "toggle") return target;
	}
	throw new Error("Usage: /globalfast [on|off|toggle]");
}

function remoteGoal(
	session: AgentSession,
): { text: string; status: string; tokensUsed: number; tokenBudget?: number; timeUsedSeconds: number } | undefined {
	const goal = session.getGoalModeState()?.goal;
	return goal
		? {
				text: goal.objective,
				status: goal.status,
				tokensUsed: goal.tokensUsed,
				...(goal.tokenBudget !== undefined ? { tokenBudget: goal.tokenBudget } : {}),
				timeUsedSeconds: goal.timeUsedSeconds,
			}
		: undefined;
}

function toImage(image: RemoteImage): ImageContent {
	const data = Buffer.from(image.bytes).toString("base64");
	image.bytes.fill(0);
	return { type: "image", mimeType: image.mime, data };
}
