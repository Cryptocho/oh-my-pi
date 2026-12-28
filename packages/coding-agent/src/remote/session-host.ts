import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { getMemoriesDir } from "@oh-my-pi/pi-utils";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import type { ResetCreditTarget } from "../session/auth-storage";
import { toResetUsageAccounts, oneLine } from "../slash-commands/helpers/reset-usage";
import { formatModelStringWithRouting } from "../config/model-resolver";
import { findCompactMode } from "../session/compaction/registry";
import { isUserRequestEntry } from "../session/transcript/transcript-entry";
import { isTranscriptEntry } from "../session/session-context";
import type { CustomMessageEntry, SessionTreeNode } from "../session/session-entries";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import { sessionSpend } from "../session/session-spend";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";
import { DEFAULT_PROMPT_PRESET, hasPromptPreset, isPromptPresetName, listPromptPresets } from "../prompt-presets";
import { SessionManager } from "../session/session-manager";
import type {
	RemoteActor,
	RemoteAgent,
	RemoteAsk,
	RemoteActionAuthorization,
	RemoteDesktopHost,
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
} from "./protocol";
import { projectRemoteMessages } from "./session-projection";

export { remoteAgentSummary } from "./rpc-ui-projection";

export interface RemoteSessionUi {
	getAsk(): RemoteAsk | undefined;
	answerAsk(askId: string, answers: Record<string, string | string[]>): boolean;
	getAgents(): RemoteAgent[];
	getSubagentCount?(): number;
	getTodos(): RemoteTodo[];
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
	getTimeSpentMs?(): number | undefined;
	onControlRequest?: RemoteDesktopHost["onControlRequest"];
	onControlStateChanged?: RemoteDesktopHost["onControlStateChanged"];
	onControlOpenChanged?: RemoteDesktopHost["onControlOpenChanged"];
	subscribe?(listener: () => void): () => void;
	createSession?(authorization?: RemoteActionAuthorization): Promise<string | undefined>;
	resumeSession?(sessionPath: string): Promise<boolean>;
	handleGoalAction?(action: RemoteGoalAction, context: RemoteGoalActionContext): Promise<void>;
}

export interface RemoteGoalActionContext {
	isAuthorized: () => boolean;
	remoteSender?: string;
	remoteSenderIdentityId: string;
	remoteSenderIsOwner?: boolean;
	onPromptQueued: (messages: readonly AgentMessage[]) => void;
}

interface RemoteActorState {
	actor: Pick<RemoteActor, "identityId" | "deviceId" | "name">;
	authorization: RemoteActionAuthorization;
	operations: Map<string, RemoteOperation>;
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
	const segments = requestedPath.split(/[\\/]+/).filter(segment => segment !== "" && segment !== ".");
	if (segments.some(segment => segment === "..") || (authorization.isOwner !== true && segments.includes(".omp"))) {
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
	if (!isWithinDirectory(root, directory)) return undefined;
	let privateMemoryRoot: string | undefined;
	if (authorization.isOwner !== true) {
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
	if (authorization.isOwner !== true && privateMemoryRoot && isWithinDirectory(privateMemoryRoot, directory)) {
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
				if (authorization.isOwner === true) return true;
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

interface RemoteBlockTextSource {
	message: AgentMessage;
	messageId: string;
	branchRevision: number;
	cachedBlock?: RemoteBlock;
}

/** Adapt a real AgentSession to the controller's narrow, testable host contract. */
export function createRemoteDesktopHost(session: AgentSession, ui: RemoteSessionUi): RemoteDesktopHost {
	let projectedSessionId = session.sessionManager.getSessionId();
	let projectedBranchRevision = session.sessionManager.branchNavigationRevision ?? 0;
	const attachments = new Map<string, { mime: string; data: string }>();
	const blockTextSources = new Map<string, RemoteBlockTextSource>();
	const stableMessageIds = new WeakMap<AgentMessage, string>();
	let liveAssistantMessage: AgentMessage | undefined;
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
	const transients = new Map<string, { event: RemoteTransientEvent; timer: ReturnType<typeof setTimeout> }>();
	const listeners = new Set<() => void>();
	const redact = (text: string): string => session.obfuscator?.obfuscate(text) ?? text;
	const isSessionBusy = (): boolean => session.isStreaming || session.isRunActive || getAsk() !== undefined;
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
	const agentDir = session.settings?.getAgentDir();
	if (agentDir) {
		void listPromptPresets(agentDir)
			.then(next => {
				if (Bun.deepEquals(promptPresets, next)) return;
				promptPresets = next;
				notify();
			})
			.catch(() => undefined);
	}
	const actorKey = (actor: Pick<RemoteActor, "identityId" | "deviceId">): string =>
		`${actor.identityId}\u0000${actor.deviceId}`;
	const clearActorState = (key: string): void => {
		const state = actorStates.get(key);
		if (!state) return;
		actorStates.delete(key);
		state.releaseRevocation();
		state.operations.clear();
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
			operations: new Map(),
			releaseRevocation: () => {},
		};
		created.releaseRevocation = authorization.onRevoke(() => {
			if (actorStates.get(key) !== created) return;
			actorStates.delete(key);
			created.operations.clear();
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
		liveToolResults.clear();
		runningToolCallIds.clear();
	};
	const observeStreamEvent = (event: AgentSessionEvent): void => {
		const sessionId = session.sessionManager.getSessionId();
		if (sessionId !== projectedSessionId) {
			projectedSessionId = sessionId;
			attachments.clear();
			blockTextSources.clear();
			projectedBranchRevision = session.sessionManager.branchNavigationRevision ?? 0;
			pointIdsByEntry.clear();
			pointBindings.clear();
			for (const key of actorStates.keys()) clearActorState(key);
			clearTransients();
			clearTransientMessages();
		}
		if (event.type === "irc_message") {
			transientFromIrc(event.message);
		} else if (event.type === "message_update" && event.message.role === "assistant") {
			liveAssistantMessage = event.message;
		} else if (event.type === "message_end") {
			if (event.message.role === "assistant") {
				if (event.message.content.some(part => part.type === "toolCall")) {
					const liveId = liveAssistantMessage ? stableMessageIds.get(liveAssistantMessage) : undefined;
					if (liveId) stableMessageIds.set(event.message, liveId);
				}
				liveAssistantMessage = undefined;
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

	const currentProjection = (before?: number, limit?: number) => {
		const sessionId = session.sessionManager.getSessionId();
		const branchRevision = session.sessionManager.branchNavigationRevision ?? 0;
		if (sessionId !== projectedSessionId) {
			projectedSessionId = sessionId;
			attachments.clear();
			blockTextSources.clear();
			projectedBranchRevision = branchRevision;
			pointIdsByEntry.clear();
			pointBindings.clear();
			for (const key of actorStates.keys()) clearActorState(key);
			clearTransients();
			clearTransientMessages();
		} else if (branchRevision !== projectedBranchRevision) {
			blockTextSources.clear();
			projectedBranchRevision = branchRevision;
		}
		const entries = session.sessionManager.getBranch();
		const persistedIds = new Map<AgentMessage, string>();
		for (const entry of entries) {
			if (entry.type === "message") persistedIds.set(entry.message, entry.id);
		}
		const messages = [...session.messages];
		const customEntries = entries.filter((entry): entry is CustomMessageEntry => entry.type === "custom_message");
		for (const message of messages) {
			if (message.role !== "custom") continue;
			const matchingIndex = customEntries.findIndex(
				entry =>
					entry.customType === message.customType &&
					Date.parse(entry.timestamp) === message.timestamp &&
					JSON.stringify(entry.content) === JSON.stringify(message.content),
			);
			if (matchingIndex >= 0) {
				persistedIds.set(message, customEntries[matchingIndex]!.id);
				customEntries.splice(matchingIndex, 1);
			}
		}
		const projectedPartialToolCallIds = new Set<string>();
		if (before === undefined) {
			if (liveAssistantMessage && !messages.includes(liveAssistantMessage)) messages.push(liveAssistantMessage);
			for (const [toolCallId, liveResult] of liveToolResults) {
				const terminalMessage = messages.find(
					message => message.role === "toolResult" && message.toolCallId === toolCallId,
				);
				if (terminalMessage?.role === "toolResult") {
					if (liveResult.message !== terminalMessage || liveResult.partial) {
						liveToolResults.set(toolCallId, { message: terminalMessage, partial: false });
					}
				} else {
					messages.push(liveResult.message);
					if (liveResult.partial) projectedPartialToolCallIds.add(toolCallId);
				}
			}
		}
		const ids = new Map<AgentMessage, string>();
		messages.forEach((message, index) => {
			let id = stableMessageIds.get(message);
			if (!id) {
				const hasToolCall = message.role === "assistant" && message.content.some(part => part.type === "toolCall");
				id = hasToolCall ? `m:${index}` : (persistedIds.get(message) ?? `m:${index}`);
				stableMessageIds.set(message, id);
			}
			ids.set(message, id);
		});
		const visibleBlockIds = new Set<string>();
		const projection = projectRemoteMessages({
			sessionId,
			messages,
			messageIds: ids,
			messageEntryIds: persistedIds,
			rewindPointForEntry: (entryId, blockId) => getPointHandle(sessionId, entryId, blockId),
			streaming: session.isStreaming,
			runningToolCallIds,
			partialToolCallIds: projectedPartialToolCallIds,
			obfuscator: session.obfuscator,
			taskResultMode: "receipt",
			onBlockProjected: (block, message) => {
				if (block.kind !== "user" && block.kind !== "assistant") return;
				const messageId = ids.get(message);
				if (!messageId) return;
				visibleBlockIds.add(block.blockId);
				const previous = blockTextSources.get(block.blockId);
				if (
					previous?.message === message &&
					previous.messageId === messageId &&
					previous.branchRevision === branchRevision
				) {
					if (previous.cachedBlock) previous.cachedBlock = block;
					return;
				}
				blockTextSources.set(block.blockId, {
					message,
					messageId,
					branchRevision,
				});
			},
			before,
			limit,
		});
		for (const blockId of blockTextSources.keys()) {
			if (!visibleBlockIds.has(blockId)) blockTextSources.delete(blockId);
		}
		for (const [id, image] of projection.attachments) {
			const size = base64ByteLength(image.data);
			if (size !== undefined && size <= MAX_ATTACHMENT_BYTES) attachments.set(id, image);
		}
		while (attachments.size > 200) attachments.delete(attachments.keys().next().value!);
		const beforeIndex = projection.before?.split(":").at(-1);
		return {
			...projection,
			...(beforeIndex !== undefined ? { before: `${sessionId}:${branchRevision}:${beforeIndex}` } : {}),
			branchRevision,
		};
	};

	const getAgents = (): RemoteAgent[] => {
		return ui.getAgents().map(agent => ({
			...agent,
			title: redact(agent.title),
			...(agent.activity ? { activity: redact(agent.activity) } : {}),
			result: agent.result ? redact(agent.result) : undefined,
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
		const treeCost = ui.getSubagentTreeCost?.() ?? session.getSubagentTreeSpend?.().cost ?? 0;
		const spend = sessionSpend(usage.cost, usage.subagentCost ?? 0, treeCost);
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
		if (action.blockId && !session.sessionManager.getBranch().some(item => item.id === binding.entryId)) {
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

	const privateProjection = (actor?: RemoteActor): Partial<Pick<RemoteSessionProjection, "operations">> => {
		if (!actor) return {};
		const state = actorStates.get(actorKey(actor));
		if (!state) return {};
		if (!state.authorization.isAuthorized()) {
			clearActorState(actorKey(actor));
			return {};
		}
		return {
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

	return {
		getSessionId: () => session.sessionManager.getSessionId(),
		getStatus,
		getBranchRevision: () => session.sessionManager.branchNavigationRevision ?? 0,
		getSnapshot: () => {
			const projection = currentProjection();
			const queued = session.getQueuedMessages?.();
			return {
				blocks: projection.blocks.map(block => ({
					...block,
					attachments: block.attachments?.filter(attachment => attachments.has(attachment.attachmentId)),
				})),
				branchRevision: projection.branchRevision,
				queuedMessages: {
					steering: queued?.steering.map(redact) ?? [],
					followUp: queued?.followUp.map(redact) ?? [],
					liveSteered: queued?.liveSteered ?? 0,
				},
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
			const branchRevision = session.sessionManager.branchNavigationRevision ?? 0;
			let end: number | undefined;
			if (before) {
				const parts = before.split(":");
				const cursorSession = parts[0];
				const cursorRevision = parts.length === 3 ? Number(parts[1]) : 0;
				const cursorEnd = Number(parts.at(-1));
				if (
					(parts.length !== 2 && parts.length !== 3) ||
					cursorSession !== currentSessionId ||
					cursorRevision !== branchRevision ||
					!Number.isSafeInteger(cursorEnd) ||
					cursorEnd < 0
				) {
					return { blocks: [], branchRevision, stale: true };
				}
				end = cursorEnd;
			}
			const page = currentProjection(end, Math.max(1, Math.min(50, limit)));
			return { blocks: page.blocks, rewindPoints: page.rewindPoints, before: page.before, branchRevision };
		},
		getBlockText: (blockId, field) => {
			const branchRevision = session.sessionManager.branchNavigationRevision ?? 0;
			const source = blockTextSources.get(blockId);
			if (!source || source.branchRevision !== branchRevision) return undefined;
			let block = source.cachedBlock;
			if (!block) {
				block = projectRemoteMessages({
					sessionId: session.sessionManager.getSessionId(),
					messages: [source.message],
					messageIds: new Map([[source.message, source.messageId]]),
					obfuscator: session.obfuscator,
					targetBlockId: blockId,
				}).blocks[0];
				if (!block) return undefined;
				source.cachedBlock = block;
			}
			if (field === "editableText" && block.kind !== "user") return undefined;
			return block[field];
		},
		getAttachment: async (attachmentId, offset, length) => {
			const image = attachments.get(attachmentId);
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
		getProjectFiles: (requestedPath, cursor, authorization) =>
			listProjectFiles(session, requestedPath, cursor, authorization),
		listResumeSessions: async expectedSessionId => {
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
			const candidates = await resumeCandidates(expectedSessionId);
			if (!candidates || session.sessionManager.getSessionId() !== expectedSessionId) return false;
			const selected = candidates.find(info => info.id === targetSessionId);
			if (!selected || !ui.resumeSession || isSessionBusy()) return false;
			return ui.resumeSession(selected.path);
		},
		subscribe: listener => {
			listeners.add(listener);
			const unSession = session.subscribe(event => {
				observeStreamEvent(event);
				pruneRemoteInputs();
				listener();
			});
			const unUi = ui.subscribe?.(notify);
			return () => {
				listeners.delete(listener);
				unSession();
				unUi?.();
			};
		},
		applyAction: async (action, actor, authorization) => {
			if (action.kind === "compact") {
				startCompact(action, actor, authorization);
				return;
			}
			if (action.kind === "rewind") {
				startRewind(action, actor, authorization);
				return;
			}
			await applyRemoteAction(session, ui, getAsk, trackRemoteInput, action, actor, authorization);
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
		onControlRequest: ui.onControlRequest,
		onControlStateChanged: ui.onControlStateChanged,
		onControlOpenChanged: ui.onControlOpenChanged,
	};
}

async function applyRemoteAction(
	session: AgentSession,
	ui: RemoteSessionUi,
	getAsk: () => RemoteAsk | undefined,
	trackRemoteInput: (messages: readonly AgentMessage[], authorization: RemoteActionAuthorization) => void,
	action: RemoteSessionAction,
	actor: RemoteActor,
	authorization?: RemoteActionAuthorization,
): Promise<void> {
	if (authorization && !authorization.isAuthorized()) throw new Error("Remote control is no longer active.");
	if (action.kind === "goal") {
		if (!authorization || !ui.handleGoalAction) {
			throw new Error("电脑上的 OMP 版本不支持目标操作，请更新后重试。");
		}
		const remoteSender = sanitizeDisplayLine(actor.name);
		const context: RemoteGoalActionContext = {
			isAuthorized: () => authorization.isAuthorized(),
			...(remoteSender ? { remoteSender } : {}),
			remoteSenderIdentityId: actor.identityId,
			remoteSenderIsOwner: authorization.isOwner,
			onPromptQueued: messages => trackRemoteInput(messages, authorization),
		};
		await ui.handleGoalAction(action, context);
		if (!authorization.isAuthorized()) throw new Error("Remote control is no longer active.");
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
		const agentDir = session.settings.getAgentDir();
		if (!isPromptPresetName(action.preset) || !(await hasPromptPreset(agentDir, action.preset))) {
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
	if (action.kind === "compact" || action.kind === "rewind") {
		throw new Error("This remote action must use its dedicated lifecycle handler.");
	}
	if (action.kind === "new_session") throw new Error("New session is handled by the remote controller.");
	const globalFastCommand = parseGlobalFastCommand(action.text);
	if (globalFastCommand !== undefined) {
		if (action.images?.length) throw new Error("Global Fast does not accept images.");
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
	const sender = sanitizeDisplayLine(actor.name);
	const queueOptions = {
		attribution: "user" as const,
		...(sender ? { remoteSender: sender } : {}),
		remoteSenderIdentityId: actor.identityId,
		...(authorization?.isOwner !== undefined ? { remoteSenderIsOwner: authorization.isOwner } : {}),
		...(onPromptQueued ? { onPromptQueued } : {}),
	};
	const images = action.images?.map(image => toImage(image));
	if (action.kind === "steer") {
		await session.steer(action.text, images, queueOptions);
	} else if (action.kind === "queue") {
		await session.followUp(action.text, images, queueOptions);
	} else {
		const content: string | (TextContent | ImageContent)[] = images?.length
			? [{ type: "text", text: action.text }, ...images]
			: action.text;
		await session.sendUserMessage(content, queueOptions);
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
