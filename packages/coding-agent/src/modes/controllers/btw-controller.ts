import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import { jsx, type KeyEvent, type PasteEvent } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "../../utils/text-width";
import { logger, toError, withTimeout } from "@oh-my-pi/pi-utils";
import {
	type BtwHistoryRecord,
	type BtwHistoryTurn,
	BtwHistoryStore,
	formatBtwConversation,
	getBtwCopyText,
	getBtwLatestTurn,
	getBtwRecordInject,
	getBtwTurnKey,
	getBtwTurns,
} from "../../session/btw-history";
import {
	beginBtwTurn,
	type BtwTurnStart,
	patchLatestBtwTurn,
	renderBtwSteerPrompt,
	runBtwTurn,
} from "../../session/btw-turn";
import { BTW_INJECT_MESSAGE_TYPE } from "../../session/messages";
import { TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { copyToClipboard } from "../../utils/clipboard";
import { BtwHistoryPanel } from "../../ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../ui/overlays/panels/btw-history-panel-model";
import { btwQuestionText } from "../../ui/overlays/panels/btw-question";
import { BtwPanel, BtwPanelState } from "../../ui/overlays/panels/btw-panel";
import type { OverlayHandle } from "../../ui/shell";
import { actionKey } from "../../ui/keys/hints";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import "../../ui/styles/apps/screen/look";
import type { BtwInjectState } from "../view-model/overlays/btw-inject";
import { sanitizeErrorLine } from "../view-model/chrome/error-block";
import type { AgentViewSession, AgentViewSessionManager } from "../../session/agent-session-handle";
import type { RemoteBtwTopic } from "../../remote/protocol";
import type { DroppedPrompt } from "../../session/agent-session-types";
import { cfgBtwInject } from "../settings";
import type { InteractiveModeContext } from "../types";
import { feedback } from "../view-model/chrome/status-notice";

interface BtwRequest extends BtwTurnStart {
	/** The inline panel's state (also drives copy/branch eligibility). */
	panel: BtwPanelState;
	abortController: AbortController;
	question: string;
	images?: ImageContent[];
	leafId: string | null;
	sessionId: string;
	session: AgentViewSession;
	/** Manager of the view that asked; the request outlives focus changes. */
	sessionManager: AgentViewSessionManager;
	store: BtwHistoryStore;
	/** At least one checkpoint belongs to this request; later failures must block lifecycle changes. */
	persisted: boolean;
	/** `btw.inject` eligibility when asked, fixed so instruction, highlighted block, and inject key agree. */
	injectEnabled: boolean;
	/** Set when the request completed while active with visible text: what copy and branch act on. */
	completed?: { copyText: string; assistantMessage: AssistantMessage };
}

function assistantMessageWithReplyText(assistantMessage: AssistantMessage, replyText: string): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	let replacedText = false;
	for (const part of assistantMessage.content) {
		if (part.type === "thinking") {
			content.push({
				type: "thinking",
				thinking: part.thinking,
				...(part.summary !== undefined && { summary: part.summary }),
				...(part.narration && { narration: true }),
			});
		} else if (part.type === "text") {
			if (!replacedText) content.push({ type: "text", text: replyText });
			replacedText = true;
		} else if (part.type !== "redactedThinking") content.push(part);
	}
	if (!replacedText) content.push({ type: "text", text: replyText });
	return { ...assistantMessage, content, providerPayload: undefined };
}

function isRunning(record: BtwHistoryRecord): boolean {
	return getBtwLatestTurn(record).status === "running";
}

/** The answer as the panel shows and copies it; empty until there is visible text. */
function visibleAnswer(panel: BtwPanelState): string {
	return replaceTabs(panel.answer.peek()).trim();
}

/** A completed answer with visible text: it can be copied or branched. */
function isCopyable(panel: BtwPanelState): boolean {
	return panel.status.peek() === "complete" && visibleAnswer(panel).length > 0;
}

export class BtwController {
	readonly #remoteMain: boolean;
	readonly #remoteOnly: boolean;
	#activeRequest: BtwRequest | undefined;
	#branchInFlight = false;
	#copyInFlight = false;
	#visible = false;
	#starting = false;
	#transitionCount = 0;
	#generation = 0;
	#store: BtwHistoryStore | undefined;
	#storePromise: Promise<BtwHistoryStore> | undefined;
	/** {@link #viewStoreKey} of the view whose store is open (or opening). */
	#storeKey: string | undefined;
	#historyPanel: BtwHistoryModel | undefined;
	#historyOverlay: OverlayHandle | undefined;
	readonly #writes = new Set<Promise<boolean>>();
	readonly #remoteListeners = new Set<(topic: RemoteBtwTopic) => void>();
	readonly #failedWrites = new Map<BtwRequest, Error>();
	/**
	 * Inject state per answer turn (`getBtwTurnKey`): only turns answered in this process with the
	 * instruction and a closed block, so older history never sends. Entries outlive session changes.
	 */
	readonly #injects = new Map<string, "ready" | "sending" | "sent">();
	/**
	 * Sends awaiting dispatch, by text (the session reports drops by text alone): a dropped prompt
	 * comes back here instead of the editor. An idle send keeps its entry until its turn settles.
	 */
	readonly #droppedSends = new Map<string, (prompt: DroppedPrompt) => void>();
	/** Quote status per latest turn; a new follow-up gets a new key and may be quoted again. */
	readonly #quotes = new Map<string, "sending" | "sent">();

	constructor(
		private readonly ctx: InteractiveModeContext,
		options: { remoteMain?: boolean; remoteOnly?: boolean } = {},
	) {
		this.#remoteMain = options.remoteMain === true;
		this.#remoteOnly = options.remoteOnly === true;
	}

	/** /btw asks about the transcript on screen: the focused agent's session, else main. */
	get #sessionManager(): AgentViewSessionManager {
		if (this.#remoteMain) return this.ctx.sessionManager;
		return this.ctx.focusedAgentId ? this.ctx.viewSession.sessionManager : this.ctx.sessionManager;
	}

	/** Focused agents share main's artifacts directory; scope their history by session id. */
	get #historyScope(): string | undefined {
		if (this.#remoteMain) return undefined;
		return this.ctx.focusedAgentId ? this.#sessionManager.getSessionId() : undefined;
	}

	#viewStoreKey(): string {
		const manager = this.#sessionManager;
		return JSON.stringify([manager.getSessionId(), manager.getArtifactsDir() ?? null, this.#historyScope ?? null]);
	}

	/** Shows a dim status; returns `false` so refusals read `return this.#hint(…)`. */
	#hint(message: string): false {
		if (!this.#remoteOnly) this.ctx.showStatus(message, { dim: true });
		return false;
	}

	/** Shows a sanitized error; returns `false` for failed actions. */
	#error(error: unknown): false {
		if (!this.#remoteOnly) this.ctx.showError(sanitizeErrorLine(error));
		return false;
	}

	#busy(): boolean {
		return this.#starting || this.#branchInFlight || this.#transitionCount > 0;
	}

	#answering(): boolean {
		return this.#activeRequest !== undefined && isRunning(this.#activeRequest.record);
	}

	/** Whether /btw owns Escape: its inline panel or history overlay. */
	hasActiveRequest(): boolean {
		return this.#visible || this.#historyOverlay !== undefined;
	}

	canBranch(): boolean {
		return this.#branchUnavailableReason() === undefined;
	}

	/** The answer lives in the inline panel or the open history overlay. */
	#answerShown(): boolean {
		return this.#visible || this.#historyOverlay !== undefined;
	}

	/** Whether plain `b` is currently reserved for a completed or pending branch action. */
	handlesBranchKey(): boolean {
		if (this.#branchInFlight) return true;
		const request = this.#activeRequest;
		if (!this.#answerShown() || !request || !isCopyable(request.panel)) return false;
		// Branch promotion rewrites the main session; focused-subagent answers stay side-only.
		return request.session === this.ctx.session && !this.ctx.focusedAgentId && request.completed !== undefined;
	}

	#branchUnavailableReason(): string | undefined {
		if (this.#branchInFlight) return "a branch is already in progress";
		if ([...this.#injects.values(), ...this.#quotes.values()].includes("sending"))
			return "a /btw prompt is still sending";
		if (this.#transitionCount > 0) return "a session operation is in progress";
		const request = this.#activeRequest;
		const shown = this.#answerShown();
		if (!shown || !request || !isCopyable(request.panel)) return "the answer is not ready";
		if (request.session !== this.ctx.session || this.ctx.focusedAgentId)
			return "only main-session answers can be branched";
		// Inline branch promotion carries one pair; do not drop earlier side turns.
		if (request.history?.length) return "multi-turn side conversations remain in BTW history";
		if (!request.completed) return "the answer is unavailable";
		if (!request.leafId) return "the session has no branch point";
		if (
			request.sessionId !== this.ctx.sessionManager.getSessionId() ||
			request.leafId !== this.ctx.sessionManager.getLeafId()
		)
			return "the session changed since /btw started";
		if (this.ctx.session.isStreaming) return "a turn is still running";
		return undefined;
	}

	canCopy(): boolean {
		const request = this.#activeRequest;
		return this.#visible && !this.#copyInFlight && request?.completed !== undefined && isCopyable(request.panel);
	}

	async #copyAnswer(answer: string, historyRecordId?: string, what = "answer"): Promise<boolean> {
		if (this.#copyInFlight || !answer.trim()) return false;
		this.#copyInFlight = true;
		// Clipboard writes settle asynchronously; the user may close this panel or
		// start another /btw before they do. Confirm only the still-active surface.
		const inlineRequest = historyRecordId === undefined ? this.#activeRequest : undefined;
		try {
			await copyToClipboard(replaceTabs(answer).trim());
			this.ctx.showStatus(`Copied /btw ${what} to clipboard`, feedback.receipt);
			if (historyRecordId !== undefined) this.#historyPanel?.markCopied(historyRecordId, answer);
			else if (inlineRequest && this.#visible && this.#activeRequest === inlineRequest)
				inlineRequest.panel.markCopied();
		} catch (error) {
			this.#error(error);
		} finally {
			this.#copyInFlight = false;
		}
		return true;
	}

	async handleCopy(): Promise<boolean> {
		const completed = this.#activeRequest?.completed;
		if (!completed || !this.canCopy()) return false;
		return this.#copyAnswer(completed.copyText);
	}

	async handleBranch(): Promise<boolean> {
		const unavailableReason = this.#branchUnavailableReason();
		if (unavailableReason) return this.#hint(`/btw branch unavailable: ${unavailableReason}`);
		const request = this.#activeRequest;
		const completed = request?.completed;
		const leafId = request?.leafId;
		if (!request || !completed || !leafId) return false;
		this.#branchInFlight = true;
		request.panel.markBranching();
		try {
			await this.flush();
			const { question, sessionId, images } = request;
			await this.ctx.handleBtwBranch(question, completed.assistantMessage, leafId, sessionId, images);
			return true;
		} catch (error) {
			return this.#error(`Cannot branch /btw: ${toError(error).message}`);
		} finally {
			this.#branchInFlight = false;
			if (this.#activeRequest === request) request.panel.markComplete();
		}
	}

	handleEscape(): boolean {
		if (this.#branchInFlight) {
			this.#hint("/btw branch is in progress");
			return true;
		}
		if (!this.#visible) return false;
		if (!this.handleCancel()) this.#hideInline();
		return true;
	}

	canFollowUp(): boolean {
		const request = this.#activeRequest;
		return (
			this.#visible &&
			!this.#busy() &&
			request !== undefined &&
			this.#isActiveRequest(request) &&
			// Follow-ups reopen the request's own history; leaving its view parks them.
			request.sessionId === this.#sessionManager.getSessionId() &&
			getBtwLatestTurn(request.record).status === "complete"
		);
	}

	handleFollowUp(): boolean {
		const request = this.#activeRequest;
		if (!request || !this.canFollowUp()) return false;
		return this.#showHistory(request.store).openFollowUp(request.record.id);
	}

	canInject(): boolean {
		const request = this.#activeRequest;
		return this.#visible && request !== undefined && this.#isActiveRequest(request) && this.#canSend(request.record);
	}

	handleInject(): boolean {
		const request = this.#activeRequest;
		if (!request || !this.canInject()) return false;
		void this.#inject(request.record);
		return true;
	}

	/** Whether answers asked now may steer the main session (`btw.inject` on, main session in view). */
	#injectEnabled(): boolean {
		return cfgBtwInject.get(this.ctx.settings) && !this.ctx.focusedAgentId;
	}

	/** The topic's latest answer is ready to send, and no branch or session move would race the new main-session turn. */
	#canSend(record: BtwHistoryRecord): boolean {
		return !this.#busy() && this.#injects.get(getBtwTurnKey(record)) === "ready";
	}

	/** How a turn's `<inject>` block shows in history: sent, pending on the latest turn, or plain text. */
	#injectState(record: BtwHistoryRecord, turnIndex: number): BtwInjectState | undefined {
		const state = this.#injects.get(getBtwTurnKey(record, turnIndex));
		if (state === "sent") return "sent";
		return state && turnIndex === getBtwTurns(record).length - 1 ? "pending" : undefined;
	}

	/** Takes back a dropped prompt that was a /btw send in flight, so it can be retried; returns whether it was. */
	reclaimDroppedPrompt(prompt: DroppedPrompt): boolean {
		const reclaim = this.#droppedSends.get(prompt.text);
		if (!reclaim) return false;
		this.#droppedSends.delete(prompt.text);
		reclaim(prompt);
		return true;
	}

	/**
	 * Steers the main session with the topic's prompt. A send dropped or refused turns back to ready
	 * (the inject key retries it).
	 */
	async #inject(record: BtwHistoryRecord): Promise<void> {
		const text = getBtwRecordInject(record);
		if (!text) return;
		const key = getBtwTurnKey(record);
		const settle = (sent: boolean, reason?: string): void => {
			this.#injects.set(key, sent ? "sent" : "ready");
			// Only the turn that was sent: a follow-up may have taken the panel while the send waited.
			const request = this.#activeRequest;
			if (request && getBtwTurnKey(request.record) === key) request.panel.setInjected(sent);
			this.#refreshHistory();
			if (sent) return;
			if (reason) {
				this.#error(`Cannot inject /btw prompt: ${reason}`);
				return;
			}
			const retry = actionKey("app.btw.inject", this.ctx.keybindings);
			this.#hint(retry ? `/btw prompt not sent · ${retry} to retry` : "/btw prompt not sent");
		};
		this.#injects.set(key, "sending");
		await this.#sendToMain(text, key, settle);
	}

	/** Whether the topic's conversation may be quoted to Main now: answered, settled, and not sent for this turn yet. */
	#canQuote(record: BtwHistoryRecord): boolean {
		return (
			!this.#busy() &&
			!this.ctx.focusedAgentId &&
			!isRunning(record) &&
			!this.#quotes.has(getBtwTurnKey(record)) &&
			this.#conversation(record) !== undefined
		);
	}

	/** The topic's questions and answers as its note shows them. */
	#conversation(record: BtwHistoryRecord): string | undefined {
		return formatBtwConversation(record, turn => btwQuestionText(turn));
	}

	/** Quotes the topic's whole conversation through the existing Main steer path, once per latest turn. */
	async #quote(record: BtwHistoryRecord): Promise<void> {
		const conversation = this.#conversation(record);
		if (!conversation) return;
		const key = getBtwTurnKey(record);
		this.#quotes.set(key, "sending");
		this.#refreshHistory();
		const images = getBtwTurns(record).flatMap(turn => turn.images ?? []);
		await this.#sendToMain(
			renderBtwSteerPrompt(conversation),
			`quote:${key}`,
			(sent, reason) => {
				if (sent) this.#quotes.set(key, "sent");
				else this.#quotes.delete(key);
				this.#refreshHistory();
				if (sent) this.ctx.showStatus("Quoted the /btw conversation to Main", feedback.receipt);
				else if (reason) this.#error(`Cannot quote /btw to Main: ${reason}`);
				else this.#hint("/btw conversation not sent");
			},
			images,
		);
	}

	/**
	 * Sends an explicit /btw request to Main as a `btw → main` message, never as a command. `settle` hears whether it
	 * was admitted or refused before reaching the transcript or steer queue. A later failure stays sent so it is
	 * never sent twice.
	 */
	async #sendToMain(
		text: string,
		key: string,
		settle: (sent: boolean, reason?: string) => void,
		images?: readonly ImageContent[],
	): Promise<void> {
		const session = this.ctx.session;
		let admitted = false;
		let queued = false;
		let reclaimed = false;
		const lastUserMessage = () =>
			session.messages.findLast(
				message =>
					message.role === "user" || (message.role === "custom" && message.customType === BTW_INJECT_MESSAGE_TYPE),
			);
		const userBefore = lastUserMessage();
		const reclaim = (prompt: DroppedPrompt): void => {
			reclaimed = true;
			settle(false, prompt.reason);
		};
		this.#droppedSends.set(text, reclaim);
		const delivery = {
			streamingBehavior: "steer" as const,
			throwOnDrop: true,
			onPromptQueued: () => (queued = true),
			onPromptAdmitted: () => {
				admitted = true;
				settle(true);
			},
		};
		try {
			await session.promptCustomMessage(
				{
					customType: BTW_INJECT_MESSAGE_TYPE,
					content: images?.length ? [{ type: "text", text }, ...images] : text,
					display: true,
					attribution: "user",
				},
				{ ...delivery, queueChipText: text },
			);
			// A drop while queueing resolves without admission: nothing was sent.
			if (!admitted && !reclaimed) settle(false);
		} catch (error) {
			if (reclaimed) return;
			const message = toError(error).message;
			// Already in the steer queue or the transcript: it was sent, so keep the mark.
			if (queued || lastUserMessage() !== userBefore) this.#error(message);
			else settle(false, message);
		} finally {
			if (this.#droppedSends.get(text) === reclaim) this.#droppedSends.delete(text);
		}
	}

	handleCancel(): boolean {
		const request = this.#activeRequest;
		if (!request || !isRunning(request.record)) return false;
		this.#updateRequest(request, { status: "cancelled", updatedAt: Date.now() });
		request.abortController.abort();
		request.panel.markAborted();
		this.#persist(request);
		this.#publish(request);
		return true;
	}

	async dispose(): Promise<void> {
		this.#generation++;
		this.#transitionCount++;
		try {
			this.handleCancel();
			// A timeout must stop the caller before it moves/deletes the old path.
			// Keep the current view/store available until outstanding writes settle.
			await this.flush();
			this.#historyOverlay?.close();
			if (!this.#remoteOnly) this.#hideInline();
			this.#activeRequest?.panel.close();
			this.#activeRequest = undefined;
			this.#store = undefined;
			this.#storePromise = undefined;
			this.#storeKey = undefined;
		} finally {
			this.#transitionCount--;
		}
	}

	async flush(timeoutMs = 10_000): Promise<void> {
		await withTimeout(
			this.#drainWrites(),
			timeoutMs,
			"BTW history is still being saved. The session operation was stopped; retry when storage responds.",
		);
	}

	async #drainWrites(): Promise<void> {
		// Retrying a session operation retries already-failed snapshots without
		// rebasing their disk revisions. Newly failing writes still reject below.
		for (const request of Array.from(this.#failedWrites.keys())) await this.#persist(request, true);
		while (this.#writes.size > 0) await Promise.all(this.#writes);
		const failure = this.#failedWrites.values().next().value;
		if (!failure) return;
		throw new Error(
			sanitizeErrorLine(
				`BTW history could not be saved: ${sanitizeErrorLine(failure)}. The session operation was stopped; retry after fixing storage. Unsaved answers remain in /btw.`,
				TRUNCATE_LENGTHS.RECAP,
			),
			{ cause: failure },
		);
	}

	async withSessionMove(operation: () => Promise<boolean>): Promise<boolean> {
		if (this.#busy() || this.#answering())
			return this.#hint("Wait for the current /btw answer to finish or cancel it before moving.");
		this.#transitionCount++;
		try {
			await this.flush();
			const moved = await operation();
			if (moved) await this.dispose();
			return moved;
		} catch (error) {
			return this.#error(error);
		} finally {
			this.#transitionCount--;
		}
	}

	async #loadHistory(): Promise<BtwHistoryStore> {
		const key = this.#viewStoreKey();
		const artifactsDir = this.#sessionManager.getArtifactsDir() ?? undefined;
		const scope = this.#historyScope;
		if (this.#storeKey !== key) {
			await this.dispose();
			if (this.#viewStoreKey() !== key) throw new Error("The session changed while opening BTW history.");
			this.#storeKey = key;
		}
		this.#storePromise ??= BtwHistoryStore.open(artifactsDir, scope);
		const pending = this.#storePromise;
		try {
			const store = await pending;
			if (this.#storePromise === pending) this.#store = store;
			return store;
		} catch (error) {
			if (this.#storePromise === pending) this.#storePromise = undefined;
			throw error;
		}
	}

	/**
	 * Ask a side question; resolves `false` when no question started and no history opened.
	 * `title` heads the topic instead of the question, e.g. `/sitrep` rather than its expanded template.
	 */
	start(question: string, images?: ImageContent[], title?: string): Promise<boolean> {
		return this.#start(question, undefined, undefined, images, title);
	}

	async startFollowUp(
		recordId: string,
		question: string,
		signal?: AbortSignal,
		images?: ImageContent[],
	): Promise<boolean> {
		if (!question.trim()) return false;
		return this.#start(question, recordId, signal, images);
	}

	/** Start a remote side question through the established ephemeral BTW lifecycle. */
	async startRemote(
		question: string,
		topicId?: string,
		signal?: AbortSignal,
		images?: ImageContent[],
	): Promise<string | undefined> {
		const started = topicId
			? await this.startFollowUp(topicId, question, signal, images)
			: await this.#start(question, undefined, signal, images);
		return started ? this.#activeRequest?.record.id : undefined;
	}

	/** Project only topic IDs explicitly associated with one remote device. */
	remoteTopics(topicIds: readonly string[]): RemoteBtwTopic[] {
		const allowed = new Set(topicIds);
		const store = this.#store;
		if (!store) return [];
		return this.#historyRecords(store)
			.filter(record => allowed.has(record.id))
			.map(record => this.#remoteTopic(record));
	}

	cancelRemote(topicId: string): boolean {
		return this.#activeRequest?.record.id === topicId ? this.handleCancel() : false;
	}

	subscribeRemote(listener: (topic: RemoteBtwTopic) => void): () => void {
		this.#remoteListeners.add(listener);
		return () => this.#remoteListeners.delete(listener);
	}

	async #start(
		question: string,
		recordId?: string,
		signal?: AbortSignal,
		images?: ImageContent[],
		title?: string,
	): Promise<boolean> {
		if (signal?.aborted) return false;
		const trimmedQuestion = question.trim();
		if (this.#busy()) return this.#hint("A /btw action is in progress. Please wait.");
		const viewSession = this.#remoteMain
			? this.ctx.session
			: this.ctx.focusedAgentId
				? this.ctx.viewSession
				: this.ctx.session;
		const sessionId = this.#sessionManager.getSessionId();
		const active = this.#activeRequest;
		if (active && isRunning(active.record)) {
			if (active.session !== viewSession) {
				// Opening this view's store would dispose (cancel) the other view's live question.
				return this.#hint(
					"A /btw question is still running in another session view. Wait for it or cancel it first.",
				);
			}
			if (trimmedQuestion && active.sessionId === sessionId)
				return this.#hint("A /btw question is still running. Open /btw to view it or cancel it first.");
		}
		this.#starting = true;
		try {
			const store = await this.#loadHistory();
			const generation = this.#generation;
			const stale = (): boolean =>
				signal?.aborted === true ||
				generation !== this.#generation ||
				store !== this.#store ||
				sessionId !== this.#sessionManager.getSessionId();
			if (stale()) return false;
			if (!trimmedQuestion) {
				this.#showHistory(store);
				return true;
			}
			// A just-cancelled/completed turn may still be publishing its checkpoint.
			await this.flush();
			if (stale()) return false;
			const previous = recordId ? store.getRecords().find(record => record.id === recordId) : undefined;
			if (recordId && (!previous || isRunning(previous)))
				return this.#hint("This side conversation is unavailable or still running.");
			if (!viewSession.model) return this.#error("No active model available for /btw.");
			await this.#sessionManager.ensureOnDisk();
			if (stale()) return false;
			if (!previous) this.#historyOverlay?.close();
			this.#activeRequest?.panel.close();
			const leafId = this.#sessionManager.getLeafId();
			const request: BtwRequest = {
				...beginBtwTurn(trimmedQuestion, leafId, previous, images, title),
				panel: new BtwPanelState(title),
				abortController: new AbortController(),
				question: trimmedQuestion,
				images,
				leafId,
				sessionId,
				session: viewSession,
				sessionManager: this.#sessionManager,
				store,
				persisted: false,
				injectEnabled: !this.#remoteOnly && this.#injectEnabled(),
			};
			this.#activeRequest = request;
			this.#visible = !this.#remoteOnly && (!previous || !this.#historyOverlay);
			if (this.#visible) this.#mountInline(request);
			else if (!this.#remoteOnly) this.ctx.shell.dock.slot("btw").clear();
			if (!(await this.#persist(request))) {
				if (this.#activeRequest === request) {
					this.#activeRequest = undefined;
					request.panel.close();
					this.#hideInline();
					this.#store = undefined;
					this.#storePromise = undefined;
					this.#historyPanel?.update(store.getRecords());
				}
				return false;
			}
			if (generation !== this.#generation || !this.#isActiveRequest(request) || !isRunning(request.record))
				return false;
			if (signal?.aborted) {
				// The initial checkpoint may already own a topic lease. Finish it as
				// cancelled before accepting another turn, without dispatching a model.
				this.handleCancel();
				await this.flush();
				return false;
			}
			this.#refreshHistory();
			this.#notifyRemote(request.record);
			void this.#answer(request);
			return true;
		} catch (error) {
			return this.#error(`Cannot open /btw history: ${toError(error).message}`);
		} finally {
			this.#starting = false;
		}
	}

	#showHistory(store: BtwHistoryStore): BtwHistoryModel {
		if (this.#historyOverlay && this.#historyPanel) {
			this.#refreshHistory();
			return this.#historyPanel;
		}
		this.#hideInline();
		const historySessionId = this.#sessionManager.getSessionId();
		const [injectKey] = this.ctx.keybindings.keysFor("app.btw.inject");
		const isActive = (record: BtwHistoryRecord): boolean => record.id === this.#activeRequest?.record.id;
		const panel = new BtwHistoryModel({
			records: this.#historyRecords(store),
			onClose: () => this.#historyOverlay?.close(),
			onCopy: record => {
				const answer = getBtwCopyText(record);
				if (answer !== undefined) void this.#copyAnswer(answer, record.id);
			},
			onCancel: record => {
				if (isActive(record)) this.handleCancel();
			},
			canQuote: record => historySessionId === this.#sessionManager.getSessionId() && this.#canQuote(record),
			onQuote: record => {
				if (historySessionId === this.#sessionManager.getSessionId() && this.#canQuote(record))
					void this.#quote(record);
			},
			canBranch: record => isActive(record) && this.canBranch(),
			onBranch: record => {
				if (isActive(record)) void this.handleBranch();
			},
			canFollowUp: record => !this.#busy() && !isRunning(record) && !this.#answering(),
			onFollowUp: (record, question, signal, images) =>
				historySessionId === this.#sessionManager.getSessionId()
					? this.startFollowUp(record.id, question, signal, images)
					: Promise.resolve(false),
			onPasteImage: () => this.ctx.handleImagePaste(),
			onPasteImagePath: path => this.ctx.handleImagePathPaste(path),
			spaceHoldKeys: this.ctx.keybindings.keysFor("app.stt.pushToTalk").map(canonicalKeyId),
			spaceHold: target => this.ctx.dictationSpaceHold(target),
			inject: this.#injectEnabled()
				? {
						state: (record, turnIndex) => this.#injectState(record, turnIndex),
						canSend: record => this.#canSend(record),
						send: record => void this.#inject(record),
					}
				: undefined,
			injectKey: injectKey === undefined ? undefined : canonicalKeyId(injectKey),
			terminalRows: () => this.ctx.shell.size().rows,
			escapeHides: false,
		});
		this.#historyPanel = panel;
		// The sheet rebuilds its node on every change, so the overlay (stable) holds focus and feeds the model.
		const handle = this.ctx.shell.overlays.show(
			() =>
				jsx("overlay", {
					size: "full",
					role: "omp.app.screen",
					onKey: (key: KeyEvent) => panel.key(key),
					onPaste: (paste: PasteEvent) => {
						if (!panel.composer) return false;
						panel.paste(paste.text);
						return true;
					},
					children: BtwHistoryPanel({ model: panel }),
				}),
			// The terminal sheet covers the whole screen: a prompt that asks for the keys meanwhile
			// (an ask, an approval) gets them when the sheet closes, not while it hides that prompt.
			{ onClose: () => this.#historyClosed(handle), blockUnderlyingFocus: true },
		);
		this.#historyOverlay = handle;
		// Image pastes (Ctrl+V, dropped paths) attach to the follow-up being written.
		this.ctx.promptPasteTarget = {
			node: handle.node,
			attachImage: image => {
				const marker = panel.attachImage(image);
				if (marker) panel.insertText(marker);
			},
			setText: text => panel.setDraft({ text, cursor: text.length }),
			insertText: text => panel.insertText(text),
		};
		return panel;
	}

	#historyRecords(store: BtwHistoryStore): readonly BtwHistoryRecord[] {
		const records = store.getRecords();
		const request = this.#activeRequest;
		if (!request || request.store !== store) return records;
		return records.map(record => (record.id === request.record.id ? request.record : record));
	}

	#refreshHistory(): void {
		if (this.#historyPanel && this.#store) this.#historyPanel.update(this.#historyRecords(this.#store));
	}

	/** The history page closed (Esc, Close, or the shell closing every overlay); focus went back where it was. */
	#historyClosed(handle: OverlayHandle): void {
		if (this.#historyOverlay !== handle) return;
		this.#historyOverlay = undefined;
		this.#historyPanel?.dispose();
		this.#historyPanel = undefined;
		if (this.ctx.promptPasteTarget?.node === handle.node) this.ctx.promptPasteTarget = undefined;
		// Closing while a BTW still answers keeps it running and returns to its inline panel.
		const request = this.#activeRequest;
		if (!request || !this.#isActiveRequest(request) || !isRunning(request.record)) return;
		request.panel.setAnswer(getBtwLatestTurn(request.record).answer);
		this.#visible = true;
		this.#mountInline(request);
	}

	#mountInline(request: BtwRequest): void {
		this.ctx.shell.dock.slot("btw").set(() =>
			BtwPanel({
				question: btwQuestionText(request),
				images: request.images,
				showImages: () => this.ctx.assistantImagesVisible,
				state: request.panel,
				canFollowUp: () => this.canFollowUp(),
				canBranch: () => this.canBranch(),
				canInject: request.injectEnabled ? () => this.canInject() : undefined,
				onCancel: () => this.handleCancel(),
				onClose: () => this.#hideInline(),
				onCopy: () => void this.handleCopy(),
				onBranch: () => void this.handleBranch(),
				onInject: () => this.handleInject(),
				onFollowUp: () => this.handleFollowUp(),
			}),
		);
	}

	#persist(request: BtwRequest, retry = false): Promise<boolean> {
		const pending = retry ? request.store.retry(request.record) : request.store.upsert(request.record);
		const write = pending.then(
			() => {
				request.persisted = true;
				this.#failedWrites.delete(request);
				return true;
			},
			error => {
				// An initial rejection never dispatched a model or owned a disk
				// checkpoint; terminal failures must survive removal from #writes.
				if (request.persisted) this.#failedWrites.set(request, toError(error));
				logger.error("BTW history save failed", { error });
				if (request.sessionId === request.sessionManager.getSessionId()) {
					this.#error(`Could not save /btw history: ${toError(error).message}`);
				}
				return false;
			},
		);
		this.#writes.add(write);
		const forget = () => this.#writes.delete(write);
		void write.then(forget, forget);
		return write;
	}

	#updateRequest(request: BtwRequest, patch: Partial<BtwHistoryTurn>): void {
		request.record = patchLatestBtwTurn(request.record, patch);
	}

	#publish(request: BtwRequest): void {
		this.#refreshHistory();
		this.#notifyRemote(request.record);
	}

	#notifyRemote(record: BtwHistoryRecord): void {
		const topic = this.#remoteTopic(record);
		for (const listener of this.#remoteListeners) listener(topic);
	}

	#remoteTopic(record: BtwHistoryRecord): RemoteBtwTopic {
		return {
			topicId: record.id,
			...(record.title ? { title: record.title } : {}),
			status: getBtwLatestTurn(record).status,
			turns: getBtwTurns(record).map(turn => ({
				question: turn.question,
				answer: turn.answer,
				status: turn.status,
				...(turn.status === "error" ? { error: "Side question failed." } : {}),
			})),
		};
	}

	async #answer(request: BtwRequest): Promise<void> {
		try {
			const { replyText, assistantMessage } = await runBtwTurn(request.session, {
				question: request.question,
				images: request.images,
				history: request.history,
				// The same eligibility as the block and the key: no instruction where a block could never be sent.
				inject: request.injectEnabled,
				conversationKey: request.conversationKey,
				onTextDelta: delta => {
					const latest = getBtwLatestTurn(request.record);
					if (latest.status !== "running") return;
					this.#updateRequest(request, { answer: latest.answer + delta, updatedAt: Date.now() });
					if (!this.#isActiveRequest(request)) return;
					if (this.#visible) request.panel.appendText(delta);
					this.#publish(request);
				},
				signal: request.abortController.signal,
			});
			if (!isRunning(request.record)) return;
			this.#updateRequest(request, { answer: replyText, status: "complete", updatedAt: Date.now() });
			// Only an answer asked with the inject instruction can be sent, even if the setting is turned on later.
			const key = getBtwTurnKey(request.record);
			const held = request.injectEnabled && !this.#injects.has(key) ? getBtwRecordInject(request.record) : undefined;
			if (held !== undefined) this.#injects.set(key, "ready");
			if (this.#isActiveRequest(request)) {
				request.panel.setAnswer(replyText);
				request.panel.markComplete();
				if (isCopyable(request.panel)) {
					request.completed = {
						copyText: visibleAnswer(request.panel),
						assistantMessage: assistantMessageWithReplyText(assistantMessage, replyText),
					};
				}
			}
		} catch (error) {
			if (!isRunning(request.record)) return;
			const cancelled = request.abortController.signal.aborted;
			const message = toError(error).message;
			this.#updateRequest(request, {
				status: cancelled ? "cancelled" : "error",
				updatedAt: Date.now(),
				...(cancelled ? {} : { error: message }),
			});
			if (this.#isActiveRequest(request)) {
				if (cancelled) request.panel.markAborted();
				else request.panel.markError(message);
			}
		}
		this.#persist(request);
		if (this.#isActiveRequest(request)) this.#publish(request);
	}

	#hideInline(): void {
		if (this.#remoteOnly) return;
		const wasVisible = this.#visible;
		this.#visible = false;
		if (wasVisible) this.ctx.shell.dismissDock("btw");
		else this.ctx.shell.dock.slot("btw").clear();
	}

	/** The request is current and its own session is still loaded, whichever view is on screen. */
	#isActiveRequest(request: BtwRequest): boolean {
		return this.#activeRequest === request && request.sessionId === request.sessionManager.getSessionId();
	}
}
