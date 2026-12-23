import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import { formatModelStringWithRouting } from "../config/model-resolver";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import type { AgentRef } from "../registry/agent-registry";
import type {
	RemoteActor,
	RemoteAgent,
	RemoteAsk,
	RemoteActionAuthorization,
	RemoteDesktopHost,
	RemoteImage,
	RemoteSessionAction,
	RemoteTodo,
} from "./protocol";
import { projectRemoteMessages } from "./session-projection";

export interface RemoteSessionUi {
	getAsk(): RemoteAsk | undefined;
	answerAsk(askId: string, answers: Record<string, string | string[]>): boolean;
	getAgents(): RemoteAgent[];
	getSubagentCount?(): number;
	getTodos(): RemoteTodo[];
	onControlRequest?: RemoteDesktopHost["onControlRequest"];
	onControlStateChanged?: RemoteDesktopHost["onControlStateChanged"];
	subscribe?(listener: () => void): () => void;
	createSession?(authorization?: RemoteActionAuthorization): Promise<string | undefined>;
}

interface PendingRemoteInput {
	messages: readonly AgentMessage[];
	authorization: RemoteActionAuthorization;
	cancelled: boolean;
	release: () => void;
}

const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

function base64ByteLength(data: string): number | undefined {
	if (data.length === 0 || data.length % 4 !== 0) return undefined;
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	const size = (data.length / 4) * 3 - padding;
	return size > 0 ? size : undefined;
}

/** Adapt a real AgentSession to the controller's narrow, testable host contract. */
export function createRemoteDesktopHost(session: AgentSession, ui: RemoteSessionUi): RemoteDesktopHost {
	let projectedSessionId = session.sessionManager.getSessionId();
	const attachments = new Map<string, { mime: string; data: string }>();
	const stableMessageIds = new WeakMap<AgentMessage, string>();
	let liveAssistantMessage: AgentMessage | undefined;
	const partialToolResults = new Map<string, Extract<AgentMessage, { role: "toolResult" }>>();
	const runningToolCallIds = new Set<string>();
	const pendingRemoteInputs = new Set<PendingRemoteInput>();
	const redact = (text: string): string => session.obfuscator?.obfuscate(text) ?? text;
	const clearTransientMessages = (): void => {
		liveAssistantMessage = undefined;
		partialToolResults.clear();
		runningToolCallIds.clear();
	};
	const observeStreamEvent = (event: AgentSessionEvent): void => {
		const sessionId = session.sessionManager.getSessionId();
		if (sessionId !== projectedSessionId) {
			projectedSessionId = sessionId;
			attachments.clear();
			clearTransientMessages();
		}
		if (event.type === "message_update" && event.message.role === "assistant") {
			liveAssistantMessage = event.message;
		} else if (event.type === "message_end") {
			if (event.message.role === "assistant") liveAssistantMessage = undefined;
			if (event.message.role === "toolResult") {
				partialToolResults.set(event.message.toolCallId, event.message);
				runningToolCallIds.delete(event.message.toolCallId);
			}
		} else if (event.type === "tool_execution_start") {
			runningToolCallIds.add(event.toolCallId);
		} else if (event.type === "tool_execution_update" || event.type === "tool_execution_end") {
			runningToolCallIds.add(event.toolCallId);
			const result = (event.type === "tool_execution_update" ? event.partialResult : event.result) as
				| { content?: unknown; isError?: unknown }
				| undefined;
			if (result && Array.isArray(result.content)) {
				partialToolResults.set(event.toolCallId, {
					role: "toolResult",
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					content: result.content as Extract<AgentMessage, { role: "toolResult" }>["content"],
					isError: result.isError === true,
					timestamp: Date.now(),
				});
			}
			if (event.type === "tool_execution_end") runningToolCallIds.delete(event.toolCallId);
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

	const currentProjection = (before?: number, limit?: number) => {
		const sessionId = session.sessionManager.getSessionId();
		if (sessionId !== projectedSessionId) {
			projectedSessionId = sessionId;
			attachments.clear();
		}
		const entries = session.sessionManager.getBranch();
		const persistedIds = new Map<AgentMessage, string>();
		for (const entry of entries) {
			if (entry.type === "message") persistedIds.set(entry.message, entry.id);
		}
		const messages = [...session.messages];
		if (before === undefined) {
			if (liveAssistantMessage && !messages.includes(liveAssistantMessage)) messages.push(liveAssistantMessage);
			for (const [toolCallId, result] of partialToolResults) {
				if (messages.some(message => message.role === "toolResult" && message.toolCallId === toolCallId)) {
					partialToolResults.delete(toolCallId);
				} else {
					messages.push(result);
				}
			}
		}
		const ids = new Map<AgentMessage, string>();
		messages.forEach((message, index) => {
			let id = stableMessageIds.get(message);
			if (!id) {
				id = persistedIds.get(message) ?? `m:${index}`;
				stableMessageIds.set(message, id);
			}
			ids.set(message, id);
		});
		const projection = projectRemoteMessages({
			sessionId,
			messages,
			messageIds: ids,
			streaming: session.isStreaming,
			runningToolCallIds,
			obfuscator: session.obfuscator,
			before,
			limit,
		});
		for (const [id, image] of projection.attachments) {
			const size = base64ByteLength(image.data);
			if (size !== undefined && size <= MAX_ATTACHMENT_BYTES) attachments.set(id, image);
		}
		while (attachments.size > 200) attachments.delete(attachments.keys().next().value!);
		return projection;
	};

	const getAgents = (): RemoteAgent[] => {
		return ui.getAgents().map(agent => ({
			...agent,
			title: redact(agent.title),
			status: redact(agent.status),
			result: agent.result ? redact(agent.result) : undefined,
		}));
	};
	const getTodos = (): RemoteTodo[] => {
		return ui.getTodos().map(todo => ({ ...todo, text: redact(todo.text), status: redact(todo.status) }));
	};

	const getStatus = () => {
		const sessionId = session.sessionManager.getSessionId();
		const cwd = session.sessionManager.getCwd();
		const header = session.sessionManager.getHeader();
		const ask = getAsk();
		const subagentCount = ui.getSubagentCount?.() ?? getAgents().length;
		const state = ask ? "waiting" : session.isStreaming ? "working" : session.isRunActive ? "waiting" : "idle";
		const context = session.getContextUsage();
		const rate = session.tokenRate.rate();
		const effort = session.configuredThinkingLevel();
		const status = {
			sessionId,
			project: redact(path.basename(cwd) || cwd),
			title: redact(header?.title || "Untitled session"),
			state,
			...(session.model ? { model: redact(formatModelStringWithRouting(session.model)) } : {}),
			...(effort ? { effort: redact(effort) } : {}),
			...(session.runStartedAt !== undefined ? { elapsedMs: Math.max(0, Date.now() - session.runStartedAt) } : {}),
			...(context ? { contextUsed: context.tokens, contextLimit: context.contextWindow } : {}),
			...(rate !== null ? { tokenRate: rate } : {}),
			...(subagentCount > 0 ? { subagentCount } : {}),
		} as const;
		return status;
	};

	return {
		getSessionId: () => session.sessionManager.getSessionId(),
		getStatus,
		getSnapshot: () => {
			const projection = currentProjection();
			return {
				blocks: projection.blocks.map(block => ({
					...block,
					attachments: block.attachments?.filter(attachment => attachments.has(attachment.attachmentId)),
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
			};
		},
		getHistory: async (before, limit) => {
			const currentSessionId = session.sessionManager.getSessionId();
			let end: number | undefined;
			if (before) {
				const separator = before.lastIndexOf(":");
				const cursorSession = before.slice(0, separator);
				const cursorEnd = Number(before.slice(separator + 1));
				if (
					separator < 0 ||
					cursorSession !== currentSessionId ||
					!Number.isSafeInteger(cursorEnd) ||
					cursorEnd < 0
				) {
					return { blocks: [] };
				}
				end = cursorEnd;
			}
			const page = currentProjection(end, Math.max(1, Math.min(50, limit)));
			return { blocks: page.blocks, before: page.before };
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
		subscribe: listener => {
			const unSession = session.subscribe(event => {
				observeStreamEvent(event);
				pruneRemoteInputs();
				listener();
			});
			const unUi = ui.subscribe?.(listener);
			return () => {
				unSession();
				unUi?.();
			};
		},
		applyAction: async (action, actor, authorization) =>
			applyRemoteAction(session, ui, getAsk, trackRemoteInput, action, actor, authorization),
		createSession: async (actor, authorization) => {
			void recordRemoteAttribution(session, actor, "new_session").catch(() => {});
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
	void recordRemoteAttribution(session, actor, action.kind).catch(() => {});
	if (authorization && !authorization.isAuthorized()) throw new Error("Remote control is no longer active.");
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
		await session.setModelTemporary(model);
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
	if (action.kind === "new_session") throw new Error("New session is handled by the remote controller.");

	const onPromptQueued = authorization
		? (messages: readonly AgentMessage[]) => trackRemoteInput(messages, authorization)
		: undefined;
	const queueOptions = { attribution: "user" as const, ...(onPromptQueued ? { onPromptQueued } : {}) };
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

function remoteGoal(session: AgentSession): { text: string; status: string } | undefined {
	const goal = session.getGoalModeState()?.goal;
	return goal ? { text: goal.objective, status: goal.status } : undefined;
}

async function recordRemoteAttribution(
	session: AgentSession,
	actor: RemoteActor,
	action: RemoteSessionAction["kind"],
): Promise<void> {
	await session.sendCustomMessage({
		customType: "remote:sender",
		content: `Remote ${action.replace("_", " ")} requested by ${actor.name} (device ${actor.deviceId})`,
		display: true,
		details: { name: actor.name, deviceId: actor.deviceId, action },
		attribution: "user",
		excludeFromContext: true,
	});
}

function toImage(image: RemoteImage): ImageContent {
	const data = Buffer.from(image.bytes).toString("base64");
	image.bytes.fill(0);
	return { type: "image", mimeType: image.mime, data };
}

/** The history projection is shared with agent status so no raw child path is sent. */
export function remoteAgentSummary(ref: AgentRef): RemoteAgent {
	return {
		id: ref.id,
		title: ref.displayName,
		status: ref.status,
	};
}
