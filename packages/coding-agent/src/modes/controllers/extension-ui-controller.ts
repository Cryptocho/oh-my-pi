import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	computed,
	createRoot,
	effect,
	type JSXNode,
	onCleanup,
	type Signal,
	signal,
	type UiNode,
	untrack,
} from "@oh-my-pi/pi-tui";
import { bubblePaste, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { widgetContext, widgetFor } from "@oh-my-pi/pi-tui/term/widgets";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import type {
	CompactOptions,
	ExtensionActions,
	ExtensionApprovalAnswer,
	ExtensionApprovalPrompt,
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResult,
	ExtensionCommandContextActions,
	ExtensionComposerVimState,
	ExtensionContextActions,
	ExtensionCustomFactory,
	ExtensionCustomOptions,
	ExtensionError,
	ExtensionFormDialogResult,
	ExtensionFormDismissal,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionUISearchSource,
	ExtensionUISelectItem,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
	SendMessageHandler,
	SendUserMessageHandler,
	TerminalInputHandler,
} from "../../extensibility/extensions";
import { getSessionSlashCommands } from "../../extensibility/extensions/get-commands-handler";
import { extensionLinkClicksAvailable } from "../../extensibility/extensions/link-clicks";
import type { ExtensionHostUIContext } from "../../extensibility/extensions/runner";
import type { ExtensionUiHost } from "../../extensibility/extensions/render-types";
import { cfgExtensionAssistantTextRenderers } from "../../extensibility/settings";
import { cfgToolsApprovalKeys } from "../../tools/settings";
import type { ComposerOwner, InteractiveModeContext, InteractiveSelectorDialogOptions } from "../../modes/types";
import type { SessionUiTeardown } from "../../session/agent-session";
import { computeSessionContextBreakdownWithSavings } from "../../session/context-usage-runtime";
import { normalizeCustomMessagePayload, USER_INTERRUPT_LABEL } from "../../session/messages";
import { launchTerminal } from "../../subprocess/terminal-launch";
import { approvalAnswerForChoice, approvalOnceLabel } from "../../tools/approval";
import {
	cardQuestion,
	choiceValue,
	defaultFormData,
	fieldError,
	fieldQuestions,
	textValue,
	type HtmlFormData,
	type HtmlFormResult,
} from "../../tools/html-form/data";
import { type HtmlForm, parseHtmlForm, spansText } from "../../tools/html-form/parse";
import { extensionOutput, extensionTheme, renderExtension, singleNode } from "../../ui/extensions/render-output";
import {
	formMedia,
	type HtmlFormAction,
	HtmlFormDialog,
	HtmlFormModel,
	SwipeDeckDialog,
	SwipeDeckModel,
} from "../../ui/forms/html-form";
import { htmlFormKeyHints } from "../../ui/styles/forms/html-form";
import { swipeDeckKeyHints } from "../../ui/styles/forms/swipe-deck";
import { formatKeyHint } from "../../ui/keys/hints";
import { type ApprovalChoice, ApprovalDialog } from "../../ui/overlays/panels/approval-dialog";
import { AskDialog, AskDialogModel } from "../../ui/overlays/panels/ask-dialog";
import { HookEditor, type HookEditorHandle, HookInput } from "../../ui/overlays/panels/hook-dialogs";
import {
	type SecretPasteAnswer,
	SecretPastePrompt,
	type SecretPasteQuestion,
} from "../../ui/overlays/panels/secret-paste-prompt";
import { HookSelector } from "../../ui/overlays/pickers/hook-selector";
import { SearchSelector } from "../../ui/overlays/pickers/search-selector";
import { type OverlayHandle, type OverlayOptions, within } from "../../ui/shell";
import { findNode } from "../../ui/node-tree";
import { registerComposerShape } from "../../ui/styles/composer/shapes";
import { getAvailableThemesWithPaths, getThemeByName, setTheme } from "../../ui/theme/service";
import { getEditorCommand, openInEditor } from "../../utils/external-editor";
import { type DialogKind, holdBlockedStatus } from "../../utils/run-status";
import { setExtensionTerminalTitle, setSessionTerminalTitle } from "../../utils/title-generator";
import {
	type AskDialogPrompt,
	type AskDialogPromptDraft,
	type AskDialogPromptValue,
	normalizeDialogQuestions,
} from "../view-model/overlays/ask-dialog";
import type { HookEditorOptions } from "../view-model/overlays/hook-editor";
import type { HookSelectorSlider } from "../view-model/overlays/hook-selector";
import { extensionOverlay } from "./extension-ui-blocks";
import type { RemoteAsk } from "../../remote/protocol";

/** What an inline ask warns while sending the composer's draft would skip it. */
const ASK_SKIP_NOTICE = "Sending your message skips these questions";

/** The local ask shown above the composer (`#mountAsk`). */
interface MountedAsk {
	readonly node: UiNode;
	/** Settles the ask unanswered, as its Cancel does (the composer's Esc with no turn to interrupt). */
	cancel(): void;
	/** The view draws whether it holds the keys (the HTML form's faint state). */
	setFocused?(focused: boolean): void;
	/** Its keys on one line, for the composer under it to show while the ask holds them. */
	keyHints?(): string;
}

function linkedSignal(parent: AbortSignal | undefined, controller: AbortController): AbortSignal {
	return parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
}

/** Overlay focus on the first node of `kinds` (in order of preference) inside the view, else its root. */
function focusKind(...kinds: string[]): OverlayOptions {
	return {
		focus: root => {
			for (const kind of kinds) {
				const node = findNode(root, candidate => candidate.kind === kind);
				if (node) return node;
			}
			return root;
		},
	};
}

/**
 * The clock an ask's countdown reads, ticking while one runs (`timeout` set). Call inside the ask's view: its
 * cleanup stops the ticks.
 */
function askClock(timeout: number | undefined): () => number {
	const now = signal(Date.now());
	if (timeout !== undefined) {
		const ticker = setInterval(() => now.set(Date.now()), Math.min(250, Math.max(1, timeout)));
		onCleanup(() => clearInterval(ticker));
	}
	return now;
}

/** What a form held beyond its defaults (changed values, saved notes, pasted images); undefined when nothing was given. */
function givenFormAnswers(form: HtmlForm, given: HtmlFormResult): ExtensionFormDialogResult | undefined {
	const defaults = defaultFormData(form);
	const data: HtmlFormData = {};
	let changed = (given.notes?.length ?? 0) > 0 || (given.images?.size ?? 0) > 0;
	for (const name in given.data) {
		if (Bun.deepEquals(given.data[name], defaults[name])) continue;
		data[name] = given.data[name]!;
		changed = true;
	}
	return changed ? { ...given, data } : undefined;
}

const REMOTE_TEXT_INPUT_TYPES = new Set(["text", "search", "tel", "email", "url", "number", "range"]);

/** Project only native text/choice controls; unsupported forms stay local and cannot be guessed at remotely. */
export function projectRemoteHtmlForm(form: HtmlForm, askId: string): RemoteAsk {
	const defaults = defaultFormData(form);
	const questions: RemoteAsk["questions"] = [];
	let unsupported = form.cards.length > 0;
	const fields = form.fields.filter(field => field.name);
	const names = new Set<string>();
	const captions = fieldQuestions(form);
	if (fields.length === 0 || form.fields.some(field => !field.name && field.required)) unsupported = true;

	for (const field of fields) {
		if (names.has(field.name)) unsupported = true;
		names.add(field.name);
		if (field.kind === "text") {
			if (!REMOTE_TEXT_INPUT_TYPES.has(field.type) && field.type !== "textarea") {
				unsupported = true;
				continue;
			}
			const inputType = field.type === "textarea" ? "text" : field.type;
			const defaultValue = defaults[field.name];
			questions.push({
				id: field.name,
				label: captions.get(field) || field.name,
				kind: "text",
				required: field.required,
				default: String(defaultValue ?? field.value),
				...(inputType !== "text" ? { inputType: inputType as RemoteAsk["questions"][number]["inputType"] } : {}),
				...(field.multiline ? { multiline: true } : {}),
				...(field.placeholder ? { placeholder: field.placeholder } : {}),
				...(field.min !== undefined ? { min: field.min } : {}),
				...(field.max !== undefined ? { max: field.max } : {}),
				...(field.minLength !== undefined ? { minLength: field.minLength } : {}),
				...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
				...(field.pattern !== undefined ? { pattern: field.pattern } : {}),
			});
			continue;
		}

		const choices = field.options
			.filter(option => !option.disabled)
			.map(option => ({ value: option.value, label: spansText(option.label) }));
		if (choices.length === 0) unsupported = true;
		const value = defaults[field.name];
		const kind = field.multi ? "multiple" : "single";
		questions.push({
			id: field.name,
			label: captions.get(field) || field.name,
			kind,
			choices,
			required: field.required,
			...(field.other ? { allowOther: true } : {}),
			...(typeof value === "string"
				? { default: field.multi ? [value] : value }
				: Array.isArray(value)
					? { default: value.map(String) }
					: {}),
		});
	}
	const title = form.sections.map(section => spansText(section.title)).find(Boolean);
	return {
		askId,
		...(title ? { title } : {}),
		questions,
		...(unsupported ? { unsupported: true } : {}),
	};
}

/** Validate literal mobile answers with the original native HTML field semantics. */
export function answerRemoteHtmlForm(
	form: HtmlForm,
	ask: RemoteAsk,
	answers: RemoteAnswerMap,
): ExtensionFormDialogResult | undefined {
	if (ask.unsupported) return undefined;
	const questions = new Map(ask.questions.map(question => [question.id, question]));
	if (Object.keys(answers).some(id => !questions.has(id))) return undefined;
	const fields = new Map(form.fields.filter(field => field.name).map(field => [field.name, field]));
	if (fields.size !== form.fields.filter(field => field.name).length || fields.size !== ask.questions.length)
		return undefined;
	const data = defaultFormData(form);

	for (const question of ask.questions) {
		const field = fields.get(question.id);
		if (!field) return undefined;
		const hasAnswer = Object.hasOwn(answers, question.id);
		const answer = answers[question.id];
		if (field.kind === "text") {
			if (question.kind !== "text") return undefined;
			const raw = hasAnswer ? answer : String(data[field.name] ?? field.value);
			if (typeof raw !== "string") return undefined;
			const value = textValue(field, raw);
			if (fieldError(field, value) !== undefined) return undefined;
			data[field.name] = value;
			continue;
		}

		const expectedKind = field.multi ? "multiple" : "single";
		if (question.kind !== expectedKind) return undefined;
		if (!hasAnswer) {
			if (fieldError(field, data[field.name]) !== undefined) return undefined;
			continue;
		}
		if (field.multi) {
			if (!Array.isArray(answer)) return undefined;
			const selected = new Set<number>();
			const seen = new Set<string>();
			let other: string | undefined;
			for (const value of answer) {
				let index = field.options.findIndex(option => option.value === value);
				let customValue: string | undefined;
				if (index < 0 && field.other) {
					const trimmed = value.trim();
					const trimmedIndex = field.options.findIndex(option => option.value === trimmed);
					if (trimmedIndex >= 0) index = trimmedIndex;
					else if (trimmed) customValue = trimmed;
					else continue;
				}
				if (index >= 0) {
					if (field.options[index]!.disabled) return undefined;
					const canonical = field.options[index]!.value;
					if (seen.has(canonical)) return undefined;
					seen.add(canonical);
					selected.add(index);
					continue;
				}
				if (!field.other || customValue === undefined || other !== undefined) return undefined;
				const canonical = `other:${customValue}`;
				if (seen.has(canonical)) return undefined;
				seen.add(canonical);
				other = customValue;
			}
			const value = choiceValue(field, selected, other);
			if (fieldError(field, value) !== undefined) return undefined;
			if (value === undefined) delete data[field.name];
			else data[field.name] = value;
			continue;
		}

		if (typeof answer !== "string") return undefined;
		if (answer === "") {
			if (fieldError(field, undefined) !== undefined) return undefined;
			delete data[field.name];
			continue;
		}
		let index = field.options.findIndex(option => option.value === answer);
		const trimmed = field.other ? answer.trim() : answer;
		if (index < 0 && field.other) index = field.options.findIndex(option => option.value === trimmed);
		let value: HtmlFormData[string] | undefined;
		if (index >= 0) {
			if (field.options[index]!.disabled) return undefined;
			value = choiceValue(field, new Set([index]));
		} else {
			if (!field.other) return undefined;
			value = trimmed ? choiceValue(field, new Set(), trimmed) : undefined;
		}
		if (fieldError(field, value) !== undefined) return undefined;
		if (value === undefined) delete data[field.name];
		else data[field.name] = value;
	}
	return { data };
}

function remoteAskDialogResult(
	ask: RemoteAsk,
	answers: RemoteAnswerMap,
): Extract<ExtensionAskDialogResult, { kind: "submit" }> | undefined {
	if (Object.keys(answers).some(id => !ask.questions.some(question => question.id === id))) return undefined;
	const results: Extract<ExtensionAskDialogResult, { kind: "submit" }>["results"] = [];
	for (const question of ask.questions) {
		const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : question.default;
		const choices = question.choices?.map(choice => choice.value) ?? [];
		if (answer === undefined) {
			results.push({
				id: question.id,
				question: question.label,
				options: choices,
				multi: question.kind === "multiple",
				selectedOptions: [],
			});
			continue;
		}
		if (question.kind === "text") {
			if (typeof answer !== "string") return undefined;
			results.push({
				id: question.id,
				question: question.label,
				options: choices,
				multi: false,
				selectedOptions: [],
				customInput: answer,
			});
			continue;
		}
		if (question.kind === "single") {
			if (typeof answer !== "string") return undefined;
			results.push({
				id: question.id,
				question: question.label,
				options: choices,
				multi: false,
				selectedOptions: choices.includes(answer) ? [answer] : [],
				...(choices.includes(answer) ? {} : { customInput: answer }),
			});
			continue;
		}
		if (!Array.isArray(answer) || answer.some(choice => !choices.includes(choice))) return undefined;
		results.push({
			id: question.id,
			question: question.label,
			options: choices,
			multi: true,
			selectedOptions: answer,
		});
	}
	return { kind: "submit", results };
}

type RemoteAnswerMap = Record<string, string | string[]>;

interface RemoteAskState {
	ask: RemoteAsk;
	submit: (answers: RemoteAnswerMap) => boolean;
}

/** The Decline button of a declinable form; see `ExtensionUIContext.declinableFormDialog`. */
const DECLINE_ACTIONS: readonly HtmlFormAction[] = [{ id: "decline", label: "Decline" }];

export class ExtensionUiController {
	#extensionTerminalInputEntries = new Set<{ active: boolean; unsubscribe: () => void }>();
	#unsubscribeBeforeSessionSwitch?: () => void;
	#composerShapeDisposers: Array<() => void> = [];
	// One dialog at a time in the composer's place; see `#presentDialog`.
	#dialogActive = false;
	#dialogQueue: Array<() => void> = [];
	readonly #ask = signal<MountedAsk | undefined>(undefined);
	#remoteAsk: RemoteAskState | undefined;
	readonly #remoteAskListeners = new Set<() => void>();
	/**
	 * The steering messages that last denied an approval. Steering waits for the tool batch to
	 * end, so while any of them is still pending, later approvals of that batch (an exclusive call
	 * asks only after the denied one settles) are denied by it as well. Tracked by identity: once
	 * they are delivered, an equal-looking newer steer (another `[Image]` chip) predates its prompt
	 * and does not answer it.
	 */
	#denyingSteering: readonly AgentMessage[] | undefined;
	#toolUIContext: ExtensionUIContext | undefined;
	constructor(private ctx: InteractiveModeContext) {}

	/** Current Ask dialog, including forms that remain desktop-only. */
	getRemoteAsk(): RemoteAsk | undefined {
		return this.#remoteAsk?.ask;
	}

	subscribeRemoteAsk(listener: () => void): () => void {
		this.#remoteAskListeners.add(listener);
		return () => this.#remoteAskListeners.delete(listener);
	}

	/** Submit a remote answer through the same live AskDialog promise as local input. */
	answerRemoteAsk(askId: string, answers: Record<string, string | string[]>): boolean {
		const remoteAsk = this.#remoteAsk;
		if (!remoteAsk || remoteAsk.ask.askId !== askId || remoteAsk.ask.unsupported) return false;
		return remoteAsk.submit(answers);
	}

	/** Ctrl+G in a dialog editor: the editor gets the terminal, the TUI stops rendering and reading keys until it exits. */
	#editDialogExternally = async (text: string): Promise<string | null> => {
		const command = getEditorCommand();
		return command ? this.ctx.suspend(() => openInEditor(command, text)) : null;
	};

	#syncExtensionComposerShapes(): void {
		this.disposeComposerShapes();
		for (const definition of this.ctx.session.extensionRunner?.getComposerShapes() ?? []) {
			this.#composerShapeDisposers.push(registerComposerShape(definition));
		}
		this.ctx.syncComposerShape();
		this.ctx.syncExtensionLinks();
	}

	/** Remove extension-owned composer styles from the process registries. */
	disposeComposerShapes(): void {
		for (const dispose of this.#composerShapeDisposers.splice(0)) dispose();
	}

	/**
	 * Redraw every transcript block of the reply sent at `timestamp` (and the link browser's copy) so
	 * the assistant text renderers run anew; rows already in scrollback rebuild it.
	 */
	#rerenderAssistantMessage(timestamp: number): void {
		if (!cfgExtensionAssistantTextRenderers.get(this.ctx.settings)) return;
		this.ctx.rerenderInLinkBrowser(timestamp);
		this.ctx.redrawTranscriptBlocks(this.ctx.shell.transcript.blocks(), (_block, entry) => {
			if (entry?.kind !== "assistant") return false;
			const message = entry.view.message.peek();
			if (message?.timestamp !== timestamp) return false;
			entry.view.message.set({ ...message });
			return true;
		});
	}

	async #reloadTranscript(): Promise<void> {
		await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
		await this.ctx.reloadTodos();
	}

	/** Initialize the hook system with TUI-based UI context. */
	async initHooksAndCustomTools(): Promise<void> {
		const uiContext: ExtensionHostUIContext = {
			timeoutStartsOnPresentation: true,
			supportsEditor: true,
			select: (title, options, dialogOptions) => this.showHookSelector(title, options, dialogOptions),
			searchSelect: (title, source, dialogOptions) => this.showSearchSelector(title, source, dialogOptions),
			confirm: (title, message, dialogOptions) => this.showHookConfirm(title, message, dialogOptions),
			input: (title, placeholder, dialogOptions) => this.showHookInput(title, placeholder, dialogOptions),
			askDialog: (questions, dialogOptions) => this.showAskDialog(questions, dialogOptions),
			formDialog: (html, dialogOptions) => this.showFormDialog(html, dialogOptions),
			declinableFormDialog: (html, dialogOptions) => this.showDeclinableFormDialog(html, dialogOptions),
			approve: (prompt, dialogOptions) => this.showApproval(prompt, dialogOptions),
			notify: (message, type) => this.showHookNotify(message, type),
			onTerminalInput: handler => this.addExtensionTerminalInputListener(handler),
			rerenderMessage: timestamp => this.#rerenderAssistantMessage(timestamp),
			refreshTranscript: ids => this.ctx.refreshTranscriptPresentation(new Set(ids)),
			getLinkClicksAvailable: extensionLinkClicksAvailable,
			setStatus: (key, text) => this.setHookStatus(key, text),
			setWorkingMessage: message => this.ctx.setWorkingMessage(message),
			setWidget: (key, content, options) => this.setHookWidget(key, content, options),
			setOwnedWidget: (owner, key, content, options) => this.setHookWidget(key, content, options, owner),
			setTitle: title => setExtensionTerminalTitle(title),
			custom: (factory, options) => this.showHookCustom(factory, options),
			setEditorText: text => this.ctx.composer.setText(text),
			pasteToEditor: text => {
				// Through the composer's paste handling (image paths, large pastes collapsed into a
				// chip) while the composer takes the keys; otherwise straight into the draft.
				if (this.#composerFocused() && this.ctx.shell.paste(text)) return;
				this.ctx.composer.insertText(text);
			},
			getEditorText: () => this.ctx.composer.text(),
			editor: (title, prefill, dialogOptions, editorOptions) =>
				this.showHookEditor(title, prefill, dialogOptions, editorOptions),
			addAutocompleteProvider: factory => this.ctx.addAutocompleteProvider(factory),
			composer: {
				addKeyHandler: handler => this.ctx.composer.addKeyHandler(key => handler(key)),
				addDecorator: decorator => this.ctx.composer.addDecorator(decorator),
				setSubmitTransform: transform => this.ctx.composer.setSubmitTransform(transform),
				setShape: (id, paddingX) => {
					if (id === undefined) this.ctx.syncComposerShape();
					else this.ctx.composer.setShape(id, paddingX);
				},
				vimState: () => this.#vimState(),
				onVimChange: listener => {
					const entry = { active: true, unsubscribe: () => {} };
					const dispose = createRoot(disposeRoot => {
						let initial = true;
						effect(() => {
							const state = this.#vimState();
							if (initial) {
								initial = false;
								return;
							}
							if (!entry.active) return;
							// A throwing extension listener must never abort the keystroke that changed the state.
							untrack(() => {
								try {
									listener(state);
								} catch (error) {
									logger.warn("Extension Vim listener failed", { error: String(error) });
								}
							});
						});
						return disposeRoot;
					});
					// Torn down with the extension input listeners (session switch, shutdown), or by the caller.
					entry.unsubscribe = dispose;
					this.#extensionTerminalInputEntries.add(entry);
					return (): void => {
						entry.active = false;
						if (this.#extensionTerminalInputEntries.delete(entry)) {
							entry.unsubscribe();
						}
					};
				},
			},
			get theme() {
				return extensionTheme(currentTheme());
			},
			getAllThemes: async () =>
				(await getAvailableThemesWithPaths()).map(t => ({
					name: t.name,
					path: t.path,
				})),
			getTheme: async name => {
				const theme = await getThemeByName(name);
				return theme && extensionTheme(theme);
			},
			// A theme object passed directly is not supported.
			setTheme: async themeArg =>
				typeof themeArg === "string"
					? await setTheme(themeArg)
					: { success: false, error: "Direct theme object not supported" },
			setFooter: () => {},
			setHeader: () => {},
			getToolsExpanded: () => this.ctx.toolOutputExpanded,
			setToolsExpanded: expanded => this.ctx.setToolsExpanded(expanded),
			openTerminal: launchTerminal,
		};
		this.ctx.setToolUIContext(uiContext, true);
		this.#toolUIContext = uiContext;
		this.ctx.session.setUsageFallbackConfirmer?.((confirmation, signal) => {
			const reserve =
				confirmation.remainingPercent === undefined
					? "inside the configured reserve margin"
					: `${confirmation.remainingPercent.toFixed(1)}% remaining`;
			return this.showHookConfirm(
				"Coding-plan reserve reached",
				`${confirmation.from} has ${reserve}. Switch to ${confirmation.to}? Choose No to keep using the current plan.`,
				{ signal },
			);
		});
		this.#unsubscribeBeforeSessionSwitch?.();
		this.#unsubscribeBeforeSessionSwitch = this.ctx.session.onBeforeSessionSwitchHooks(() =>
			this.#stageSessionSwitchTeardown(),
		);

		const extensionRunner = this.ctx.session.extensionRunner;
		this.#syncExtensionComposerShapes();
		if (!extensionRunner) return;

		const session = this.ctx.session;
		const sessionManager = this.ctx.sessionManager;
		const actions: ExtensionActions = {
			sendMessage: this.#sendExtensionMessage,
			sendUserMessage: this.#sendExtensionUserMessage,
			appendEntry: (customType, data) => {
				sessionManager.appendCustomEntry(customType, data);
			},
			setLabel: (targetId, label) => {
				sessionManager.appendLabelChange(targetId, label);
			},
			getActiveTools: () => session.getEnabledToolNames(),
			getAllTools: () => session.getAllToolInfos(),
			setActiveTools: toolNames => session.setActiveToolsByName(toolNames),
			setModel: async model => {
				const key = await session.modelRegistry.getApiKey(model);
				if (!key) return false;
				await session.setModel(model);
				return true;
			},
			getThinkingLevel: () => session.thinkingLevel,
			setThinkingLevel: level => session.setThinkingLevel(level),
			getServiceTiers: () => session.serviceTierByFamily,
			setServiceTier: (family, tier) => session.setServiceTierFamily(family, tier),
			getCommands: () => getSessionSlashCommands(session),
			getSessionName: () => sessionManager.getSessionName(),
			setSessionName: async name => {
				await sessionManager.setSessionName(name, "user");
			},
		};
		const contextActions: ExtensionContextActions = {
			getModel: () => session.model,
			isIdle: () => !session.isStreaming,
			abort: () => session.abort({ reason: USER_INTERRUPT_LABEL }),
			hasPendingMessages: () => session.queuedMessageCount > 0,
			shutdown: () => this.ctx.requestShutdown(),
			resolvePlanReview: (reviewId, choice, input) => this.ctx.resolvePlanReview(reviewId, choice, input),
			getPendingPlanReview: () => this.ctx.getPendingPlanReview(),
			openPlanReview: () => this.ctx.openPlanReview({ fromExtension: true }),
			sessionModes: this.ctx.sessionModes,
			keybindings: this.ctx.keybindings,
			getContextUsage: () => session.getContextUsage(),
			compact: instructionsOrOptions => this.#compactSession(instructionsOrOptions),
			getSystemPrompt: () => session.systemPrompt,
			getSkills: () => session.skills,
			setSkillHidden: (name, hidden) => session.setSkillHidden(name, hidden),
			getContextBreakdown: () => computeSessionContextBreakdownWithSavings(session),
			runEphemeralTurn: args => session.runEphemeralTurn(args),
			startLive: options => this.ctx.startRemoteLive(options),
		};
		const commandActions: ExtensionCommandContextActions = {
			getContextUsage: () => session.getContextUsage(),
			waitForIdle: () => session.agent.waitForIdle(),
			reload: async () => {
				await session.reload();
				await this.#reloadTranscript();
			},
			newSession: async options => {
				await this.ctx.prepareSessionSwitch();
				if (!(await session.newSession({ parentSession: options?.parentSession }))) return { cancelled: true };
				await this.ctx.unfocusSession();
				this.ctx.eventController.resetTranscriptAnchors();
				setSessionTerminalTitle(sessionManager.getSessionName(), sessionManager.getCwd());
				await options?.setup?.(sessionManager);
				this.ctx.statusLine.refresh();
				this.ctx.statusLine.resetActiveTime();
				this.ctx.clearTransientSessionUi({ sessionReplaced: true });
				this.ctx.resetTranscript();
				await this.ctx.reloadTodos();
				return { cancelled: false };
			},
			branch: async entryId => {
				await this.ctx.prepareSessionSwitch();
				const result = await session.branch(entryId);
				if (result.cancelled) return { cancelled: true };
				await this.ctx.unfocusSession();
				this.ctx.eventController.resetTranscriptAnchors();
				this.ctx.clearTransientSessionUi({ sessionReplaced: true });
				await this.#reloadTranscript();
				this.ctx.composer.setDraft(result.selectedText, result.selectedImages);
				return { cancelled: false };
			},
			navigateTree: async (targetId, options) => {
				const result = await session.navigateTree(targetId, {
					summarize: options?.summarize,
				});
				if (result.cancelled) return { cancelled: true };
				await this.#reloadTranscript();
				if (result.editorText && !this.ctx.composer.text().trim()) {
					this.ctx.composer.setDraft(result.editorText, result.editorImages);
				}
				return { cancelled: false };
			},
			compact: async instructionsOrOptions => {
				await this.ctx.executeCompaction(instructionsOrOptions, false);
			},
			switchSession: async sessionPath => {
				await this.ctx.prepareSessionSwitch();
				let modelFallbackWarning: string | undefined;
				const result = await session.switchSession(sessionPath, {
					onModelFallback: warning => {
						modelFallbackWarning = warning;
					},
				});
				if (!result) return { cancelled: true };
				await this.ctx.unfocusSession();
				this.ctx.eventController.resetTranscriptAnchors();
				this.ctx.clearTransientSessionUi({ sessionReplaced: true });
				setSessionTerminalTitle(sessionManager.getSessionName(), sessionManager.getCwd());
				await this.#reloadTranscript();
				if (modelFallbackWarning) this.ctx.showWarning(modelFallbackWarning);
				return { cancelled: false };
			},
		};

		extensionRunner.initialize(actions, contextActions, commandActions, uiContext, "tui");
		extensionRunner.onError((error: ExtensionError) => {
			this.showExtensionError(error.extensionPath, error.error);
		});
		await extensionRunner.emit({ type: "session_start" });
	}

	/** The tool calls' `context.ui` (`undefined` before init); `/tree` `ask` re-answer (issue #5642) reuses it. */
	getToolUIContext(): ExtensionUIContext | undefined {
		return this.#toolUIContext;
	}

	/**
	 * Set widget `key` above or below the composer: lines as they are; a factory's output (pi-tui
	 * nodes or a rows object) adapted, repainting rows when the factory's host asks.
	 */
	setHookWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions, owner?: string): void {
		const placement = options?.placement ?? "aboveEditor";
		if (content === undefined || Array.isArray(content)) {
			this.ctx.hud.widgets.set(key, content, placement, owner);
			return;
		}
		if (typeof content !== "function") {
			// Extensions load without type checking, so a plain-JS caller can pass a rows object.
			this.ctx.hud.widgets.set(key, undefined, placement, owner);
			this.#reportRenderError(
				`widget "${key}"`,
				new TypeError("widget content must be a string array or a render function"),
			);
			return;
		}
		let reported = false;
		this.ctx.hud.widgets.set(
			key,
			() => {
				const revision = signal(0);
				return renderExtension(() => content(this.#uiHost(revision), extensionTheme(currentTheme())), {
					revision,
					onError: error => {
						if (reported) return;
						reported = true;
						this.#reportRenderError(`widget "${key}"`, error);
					},
				});
			},
			placement,
			owner,
		);
	}

	/** What extension UI factories receive: `requestRender` bumps `revision`, which rows views read. */
	#uiHost(revision: Signal<number>): ExtensionUiHost {
		return {
			requestRender: () => revision.set(revision.peek() + 1),
			size: () => this.ctx.shell.size(),
			suspend: run => this.ctx.suspend(run),
		};
	}

	#reportRenderError(what: string, error: unknown): void {
		this.ctx.showWarning(`Extension ${what} failed to render: ${errorMessage(error)}`);
	}

	/** Emit session event to all extension tools. */
	async emitCustomToolSessionEvent(
		reason: "start" | "switch" | "branch" | "tree" | "shutdown",
		previousSessionFile?: string,
	): Promise<void> {
		const runner = this.ctx.session.extensionRunner;
		const ui = runner?.getUIContext();
		if (!runner || !ui) return;
		for (const { definition } of runner.getAllRegisteredTools()) {
			if (!definition.onSession) continue;
			try {
				await definition.onSession(
					{ reason, previousSessionFile },
					{
						...runner.createContext(),
						ui,
						hasUI: true,
						compact: instructionsOrOptions => this.#compactSession(instructionsOrOptions),
					},
				);
			} catch (err) {
				this.showToolError(definition.name, errorMessage(err));
			}
		}
	}

	/** Show a tool error in the chat. */
	showToolError(toolName: string, error: string): void {
		this.ctx.showError(`Tool "${toolName}": ${error}`);
	}

	/** Set hook status text in the footer. */
	setHookStatus(key: string, text: string | undefined): void {
		this.ctx.statusLine.setHookStatus(key, text);
	}

	/**
	 * The tool-approval prompt in the composer's place (compact, the expand key shows the full one).
	 * composer stays beneath and takes the typing: a user message queued as steering while the call
	 * waits (even while still queued behind another dialog) denies it, telling the agent why.
	 */
	async showApproval(
		prompt: ExtensionApprovalPrompt,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<ExtensionApprovalAnswer> {
		const sessionLabel = prompt.session;
		const onceLabel = approvalOnceLabel(prompt);
		const session = this.ctx.session;
		const agent = session.agent;
		const pendingSteering = agent.peekSteeringQueue();
		if (this.#denyingSteering?.some(message => pendingSteering.includes(message))) return "deny";
		this.#denyingSteering = undefined;
		const steered = new AbortController();
		let steeringBaseline = session.getQueuedMessages().steering.length;
		let knownSteering = new Set(pendingSteering);
		const unsubscribe = session.subscribe(event => {
			if (event.type !== "queue_update" || steered.signal.aborted) return;
			const current = agent.peekSteeringQueue();
			if (event.steering.length > steeringBaseline) {
				const added = current.filter(message => !knownSteering.has(message));
				this.#denyingSteering = added;
				// One-at-a-time delivery takes the oldest steer at the batch boundary; the
				// message that denied this call must be the one that lands after the denial.
				agent.prioritizeSteering(added);
				steered.abort();
			} else {
				steeringBaseline = event.steering.length;
				knownSteering = new Set(current);
			}
		});
		try {
			const choice = await this.#presentDialog(
				{ kind: "permission", msg: prompt.compact },
				linkedSignal(dialogOptions?.signal, steered),
				settle => {
					const composer = this.ctx.composer;
					const grants = prompt.grants ?? [];
					const answer = (choice: ApprovalChoice): void => {
						if (choice.kind === "once") settle(onceLabel);
						else if (choice.kind === "session") settle(sessionLabel);
						else {
							const grant = grants[choice.index];
							settle(grant && (choice.remember ? grant.alwaysLabel : grant.label));
						}
					};
					// Keep focus on the dialog, but give edits, pastes and undo to the real composer field.
					const field = composer.field;
					const path = pathTo([composer.node], field);
					const fieldContext = () =>
						widgetContext(path, {
							focus: node => this.ctx.shell.focus(node),
							pageRows: this.ctx.shell.size().rows,
						});
					this.ctx.closeLinkBrowser();
					// Right over the composer, which stays and takes the typing the dialog hands it.
					const slot = this.ctx.shell.dock.slot("approval");
					let node: UiNode | undefined;
					slot.set(
						() =>
							(node = singleNode(
								ApprovalDialog({
									prompt: prompt.compact,
									onApprove: answer,
									onDeny: () => settle("Deny"),
									options: {
										fullPrompt: prompt.full,
										shellCommand: prompt.shellCommand,
										strictKeys: cfgToolsApprovalKeys.get(this.ctx.settings) === "strict",
										timeout: dialogOptions?.timeout,
										onTimeout: dialogOptions?.onTimeout,
										onTimeoutStart: dialogOptions?.onTimeoutStart,
										onTimeoutReset: dialogOptions?.onTimeoutReset,
										...(sessionLabel ? { session: { label: sessionLabel } } : {}),
										...(grants.length > 0 ? { grants } : {}),
										draft: {
											hasDraft: () => composer.text().length > 0 || composer.pendingImages.length > 0,
											handleInput: key => {
												if (this.ctx.keybindings.matches(key, "app.clear")) composer.clearDraft();
												else if (this.ctx.keybindings.matches(key, "app.clipboard.pasteImage"))
													void this.ctx.handleImagePaste();
												else if (!composer.handleDraftKey(key))
													widgetFor(field)?.key?.(field, key, fieldContext());
											},
											handlePaste: paste => {
												if (!bubblePaste(path, paste))
													widgetFor(field)?.paste?.(field, paste, fieldContext());
											},
										},
									},
								}),
							)),
					);
					// The dialog holds focus, so the draft's terminal caret follows the dialog's focus.
					const releaseCaretFocus = node ? composer.lendCaretFocus(node) : () => {};
					if (node) this.ctx.shell.focus(node);
					// Its submissions steer this (main) session, even from a focused agent's view.
					this.ctx.approvalOwnsComposer = true;
					const releaseComposerOwner = node ? this.#claimComposerOwner(node, () => true) : () => {};
					return () => {
						this.ctx.approvalOwnsComposer = false;
						releaseCaretFocus();
						releaseComposerOwner();
						slot.clear();
						this.#focusComposer();
					};
				},
			);
			return approvalAnswerForChoice(prompt, choice);
		} finally {
			unsubscribe();
		}
	}

	async showAskDialog(
		questions: ExtensionAskDialogQuestion[],
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<ExtensionAskDialogResult | undefined> {
		const normalized = normalizeDialogQuestions(questions);
		return this.#showLocalAskDialog(normalized, dialogOptions?.signal, dialogOptions);
	}

	/**
	 * An agent-written HTML form in the composer's place: a `<booldeck>` deck as a stack of cards
	 * ({@link SwipeDeckDialog}), any other form whole ({@link HtmlFormDialog}).
	 */
	async showFormDialog(
		html: string,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<ExtensionFormDialogResult | undefined> {
		const answer = await this.#formDialog(html, dialogOptions, false);
		return typeof answer === "string" ? undefined : answer;
	}

	/** {@link showFormDialog} with Decline beside Cancel: see `ExtensionUIContext.declinableFormDialog`. */
	async showDeclinableFormDialog(
		html: string,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<ExtensionFormDialogResult | ExtensionFormDismissal> {
		return (await this.#formDialog(html, dialogOptions, true)) ?? "cancel";
	}

	async #formDialog(
		html: string,
		dialogOptions: ExtensionUIDialogOptions | undefined,
		declinable: boolean,
	): Promise<ExtensionFormDialogResult | ExtensionFormDismissal | undefined> {
		const form = parseHtmlForm(html);
		const askId = randomUUID();
		const remoteAsk: RemoteAskState = { ask: projectRemoteHtmlForm(form, askId), submit: () => false };
		this.#remoteAsk = remoteAsk;
		for (const listener of this.#remoteAskListeners) listener();
		try {
			return form.cards.length > 0
				? await this.#showLocalSwipeDeck(form, dialogOptions?.signal, dialogOptions)
				: await this.#showLocalFormDialog(form, dialogOptions?.signal, dialogOptions, declinable, remoteAsk);
		} finally {
			if (this.#remoteAsk?.ask.askId === askId) {
				this.#remoteAsk = undefined;
				for (const listener of this.#remoteAskListeners) listener();
			}
		}
	}

	/**
	 * What the composer shows about the ask waiting above it: `pending` while one waits, `skip` while
	 * sending its draft would skip it; undefined with no ask or with the composer talking to a `/btw` note.
	 */
	composerAsk(): "pending" | "skip" | undefined {
		if (!this.#ask() || this.ctx.isBtwFocused) return undefined;
		return this.#draftSkipsAsk() ? "skip" : "pending";
	}

	/** Whether an ask waits above the composer while the keys are away from the composer (it draws faint). */
	askHoldsKeys(): boolean {
		return this.#ask() !== undefined && !this.#composerFocused();
	}

	/** In rows, the keys of the ask holding them, which the faint composer under it shows. */
	askKeyHints(): string | undefined {
		return this.askHoldsKeys() ? this.#ask()?.keyHints?.() : undefined;
	}

	/** Gives the keys to the ask waiting above the composer; false when none waits. */
	focusAsk(): boolean {
		const ask = this.#ask.peek();
		if (!ask) return false;
		this.ctx.shell.focus(ask.node);
		ask.setFocused?.(true);
		return true;
	}

	/**
	 * Cancels the ask waiting above the composer, as its Cancel does; false when none waits. The
	 * composer's Esc calls it when no turn runs whose interrupt would cancel the ask (#21272).
	 */
	cancelAsk(): boolean {
		const ask = this.#ask.peek();
		if (!ask) return false;
		ask.cancel();
		return true;
	}

	/** Gives the keys to the composer (Tab past an ask's last stop, the ask closing). */
	#focusComposer(): void {
		this.#ask.peek()?.setFocused?.(false);
		this.ctx.shell.focus(this.ctx.composer.field);
	}

	/** The composer's Vim state (reactive: reads its signals). */
	#vimState(): ExtensionComposerVimState {
		const composer = this.ctx.composer;
		return {
			mode: composer.vimMode(),
			pending: composer.vimPendingText(),
			selectedLines: composer.vimSelectedLines(),
		};
	}

	#composerFocused(): boolean {
		return this.ctx.shell.focused() === this.ctx.composer.field;
	}

	/**
	 * Whether sending the composer's draft now skips the ask shown: a plain message, which reaches the
	 * agent as the user's and closes the ask, not a command, a shell run or a `/btw` follow-up.
	 */
	#draftSkipsAsk(): boolean {
		if (!this.#ask() || this.ctx.isBtwFocused || this.ctx.isBashMode || this.ctx.isPythonMode || this.ctx.isBtwMode)
			return false;
		const draft = this.ctx.composer.text().trim();
		return draft.length > 0 && !draft.startsWith("/");
	}

	/** The ask's warning while sending the composer's draft would skip it, with the key back to it. */
	#skipNotice(): string | undefined {
		if (!this.#draftSkipsAsk()) return undefined;
		const back = this.ctx.keybindings.keysFor("app.thinking.cycle")[0];
		return this.#composerFocused() && back
			? `${ASK_SKIP_NOTICE} · ${formatKeyHint(back)} answers them`
			: ASK_SKIP_NOTICE;
	}

	/**
	 * Shows a local ask above the composer, which stays; the ask takes the keys unless the composer
	 * holds a draft. `cancel` settles it unanswered. Returns the unmount, which gives the composer its
	 * place and the keys back.
	 */
	#mountAsk(
		view: () => JSXNode,
		cancel: () => void,
		setFocused?: (focused: boolean) => void,
		keyHints?: () => string,
	): () => void {
		this.ctx.closeLinkBrowser();
		const slot = this.ctx.shell.dock.slot("ask");
		let node: UiNode | undefined;
		slot.set(() => (node = singleNode(view())));
		const ask: MountedAsk = { node: node!, cancel, setFocused, keyHints };
		this.#ask.set(ask);
		this.ctx.statusLine.setAwaitingAnswer(true);
		if (this.ctx.composer.text().trim()) setFocused?.(false);
		else this.focusAsk();
		return () => {
			if (this.#ask.peek() === ask) this.#ask.set(undefined);
			slot.clear();
			this.ctx.statusLine.setAwaitingAnswer(this.#ask.peek() !== undefined);
			this.#focusComposer();
		};
	}

	/** Image pastes stop going to the prompt at `node` (it closed). */
	#releasePromptPasteTarget(node: UiNode): void {
		if (this.ctx.promptPasteTarget?.node === node) this.ctx.promptPasteTarget = undefined;
	}

	/** Registers `node` as the composer's owner; the returned release clears it only if it is still registered. */
	#claimComposerOwner(node: UiNode, owns: () => boolean): () => void {
		const owner: ComposerOwner = { node, owns };
		this.ctx.composerOwner = owner;
		return () => {
			if (this.ctx.composerOwner === owner) this.ctx.composerOwner = undefined;
		};
	}

	#showLocalFormDialog(
		form: HtmlForm,
		signal: AbortSignal | undefined,
		dialogOptions: ExtensionUIDialogOptions = {},
		declinable: boolean,
		remoteAsk?: RemoteAskState,
	): Promise<ExtensionFormDialogResult | ExtensionFormDismissal | undefined> {
		const first = form.fields.find(field => field.name);
		const prompt = {
			kind: "question",
			msg: first && fieldQuestions(form).get(first),
		} as const;
		return this.#presentDialog<ExtensionFormDialogResult | ExtensionFormDismissal>(prompt, signal, settle => {
			let settled = false;
			const complete = (result: ExtensionFormDialogResult | ExtensionFormDismissal | undefined): void => {
				if (settled) return;
				settled = true;
				if (remoteAsk && this.#remoteAsk === remoteAsk) remoteAsk.submit = () => false;
				settle(result);
			};
			const model = new HtmlFormModel(
				form,
				{
					onSubmit: result => complete(result),
					onCancel: () => complete(undefined),
					onAction: id => complete(id === "decline" ? "decline" : undefined),
					onTimeout: result => {
						dialogOptions.onTimeout?.();
						complete({ ...result, timedOut: true });
					},
					claimKeys: () => this.focusAsk(),
					releaseKeys: () => this.#focusComposer(),
					// Clipboard text lands in the focused box through the dialog's paste; images are refused there.
					onPasteClipboard: () => this.ctx.handleImagePaste(),
					...(dialogOptions.acceptImages
						? {
								onPasteImage: () => void this.ctx.handleImagePaste(),
								onPasteImagePath: (path: string) => void this.ctx.handleImagePathPaste(path),
							}
						: {}),
				},
				{
					focused: false,
					vim: this.ctx.dialogVim(),
					native: () => this.ctx.shell.native(),
					actions: declinable ? DECLINE_ACTIONS : undefined,
				},
			);
			if (remoteAsk && !remoteAsk.ask.unsupported) {
				remoteAsk.submit = answers => {
					if (settled || this.#remoteAsk !== remoteAsk) return false;
					const result = answerRemoteHtmlForm(form, remoteAsk.ask, answers);
					if (!result) return false;
					complete(result);
					return true;
				};
			}
			const media = formMedia(form, this.ctx.sessionManager.getCwd());
			const timeout = dialogOptions.timeout;
			const unmount = this.#mountAsk(
				() =>
					HtmlFormDialog({
						model,
						media,
						now: askClock(timeout),
						timeout,
						terminalRows: () => this.ctx.shell.size().rows,
						skipNotice: () => this.#skipNotice(),
						// The composer's caret mode (`showHardwareCursor`), live as the setting changes.
						terminalCursor: () => this.ctx.composer.caret() === "terminal",
					}),
				() => complete(undefined),
				focused => model.focused.set(focused),
				() => htmlFormKeyHints(model),
			);
			// Option notes and free-text answers (a text field, a choice's Other) take pasted images while open.
			const askNode = this.#ask.peek()?.node;
			const stopImagePaste =
				dialogOptions.acceptImages && askNode
					? createRoot(dispose => {
							const target: NonNullable<InteractiveModeContext["promptPasteTarget"]> = {
								node: askNode,
								attachImage: (image, dims) => void model.attachImage(image, dims),
								setText: text => void model.setBoxText(text),
								insertText: text => model.insertText(text),
							};
							const takesImages = computed(() => model.imagesTaken());
							effect(() => {
								if (takesImages()) this.ctx.promptPasteTarget = target;
								else this.#releasePromptPasteTarget(askNode);
							});
							return () => {
								dispose();
								this.#releasePromptPasteTarget(askNode);
							};
						})
					: undefined;
			return () => {
				stopImagePaste?.();
				// Closed by its signal (a message sent instead, the turn aborted): what was answered goes along.
				if (signal?.aborted) {
					const given = givenFormAnswers(form, model.result());
					if (given) dialogOptions.onAbandon?.(given);
				}
				unmount();
			};
		});
	}

	/** A `<booldeck>` deck in the composer's place ({@link SwipeDeckDialog}). */
	#showLocalSwipeDeck(
		form: HtmlForm,
		signal: AbortSignal | undefined,
		dialogOptions: ExtensionUIDialogOptions = {},
	): Promise<ExtensionFormDialogResult | undefined> {
		const prompt = {
			kind: "question",
			msg: cardQuestion(form.cards[0]!),
		} as const;
		return this.#presentDialog<ExtensionFormDialogResult>(prompt, signal, settle => {
			const model = new SwipeDeckModel(
				form,
				{
					onSubmit: result => settle(result),
					onCancel: () => settle(undefined),
					onTimeout: result => {
						dialogOptions.onTimeout?.();
						settle({ ...result, timedOut: true });
					},
					claimKeys: () => this.focusAsk(),
					releaseKeys: () => this.#focusComposer(),
				},
				{ focused: false, native: () => this.ctx.shell.native() },
			);
			const media = formMedia(form, this.ctx.sessionManager.getCwd());
			const timeout = dialogOptions.timeout;
			const unmount = this.#mountAsk(
				() =>
					SwipeDeckDialog({
						model,
						media,
						now: askClock(timeout),
						timeout,
						terminalRows: () => this.ctx.shell.size().rows,
						skipNotice: () => this.#skipNotice(),
					}),
				() => settle(undefined),
				focused => model.focused.set(focused),
				() => swipeDeckKeyHints(model),
			);
			return () => {
				// Closed by its signal (a message sent instead, the turn aborted): the cards swiped so far go along.
				if (signal?.aborted) {
					const given = givenFormAnswers(form, model.result());
					if (given) dialogOptions.onAbandon?.(given);
				}
				unmount();
			};
		});
	}

	#showLocalAskDialog(
		questions: ExtensionAskDialogQuestion[],
		signal: AbortSignal | undefined,
		dialogOptions: ExtensionUIDialogOptions = {},
	): Promise<ExtensionAskDialogResult | undefined> {
		type PromptAnswer = AskDialogPromptValue | AskDialogPromptDraft | undefined;
		const prompt = { kind: "question", msg: questions[0]?.question } as const;
		return this.#presentDialog<ExtensionAskDialogResult>(prompt, signal, settle => {
			const askId = randomUUID();
			const remoteQuestions = questions.map(question => {
				const choices = question.options.map(option => ({ value: option.label, label: option.label }));
				const kind = question.multi ? "multiple" : choices.length > 0 ? "single" : "text";
				const defaultChoice = question.options[question.recommended ?? -1]?.label;
				return {
					id: question.id,
					label: question.question,
					kind: kind as "text" | "single" | "multiple",
					...(choices.length > 0 ? { choices } : {}),
					...(defaultChoice ? { default: question.multi ? [defaultChoice] : defaultChoice } : {}),
				};
			});
			const remoteAsk: RemoteAskState = {
				ask: {
					askId,
					...(questions[0]?.header ? { title: questions[0].header } : {}),
					questions: remoteQuestions,
					...(questions.some(question => question.multi && question.options.length === 0)
						? { unsupported: true }
						: {}),
				},
				submit: answers => {
					if (this.#remoteAsk !== remoteAsk) return false;
					const result = remoteAskDialogResult(remoteAsk.ask, answers);
					if (!result) return false;
					remoteAsk.submit = () => false;
					settle(result);
					return true;
				},
			};
			this.#remoteAsk = remoteAsk;
			for (const listener of this.#remoteAskListeners) listener();
			let promptEditor: OverlayHandle | undefined;
			let promptResolve: ((value: PromptAnswer) => void) | undefined;
			let closed = false;

			const closePrompt = (value: PromptAnswer): void => {
				const resolvePrompt = promptResolve;
				promptResolve = undefined;
				if (promptEditor) {
					this.#releasePromptPasteTarget(promptEditor.node);
					promptEditor.close();
				}
				promptEditor = undefined;
				resolvePrompt?.(value);
			};

			const finishPrompt = (value: PromptAnswer): void => {
				closePrompt(value);
				// Let the ask apply the answer and clear its prompt guard before making it
				// interactive again (the composer back, the keys to the ask). This single-hop
				// deferral relies on the model clearing its prompt guard in the synchronous resume
				// after its lone `await` of the prompt (no await before the `finally`); adding one
				// there reopens the drop-Enter race, so revisit this deferral then.
				queueMicrotask(() => {
					if (!closed) this.focusAsk();
				});
			};

			// The answer goes through `map` inside the resolve itself: no extra hop the deferral above relies on.
			const askPrompt = <V>(
				prompt: AskDialogPrompt,
				prefill: string | undefined,
				options: HookEditorOptions,
				map: (value: PromptAnswer) => V | undefined,
			): Promise<V | undefined> => {
				if (closed) return Promise.resolve(undefined);
				const { promise, resolve } = Promise.withResolvers<V | undefined>();
				promptResolve = value => resolve(map(value));
				let editor: HookEditorHandle | undefined;
				promptEditor = this.#showEditorAreaDialog(
					() =>
						HookEditor({
							ref: handle => {
								editor = handle;
							},
							title: prompt.title,
							prefill,
							options: {
								promptStyle: true,
								externalEditor: this.#editDialogExternally,
								question: prompt.question,
								maxHeight: this.#dialogEditorRows(),
								autocomplete: this.ctx.composer.autocomplete(),
								...options,
							},
							vim: this.ctx.dialogVim(),
							onSubmit: (text, images) => finishPrompt({ text, images: images && [...images] }),
							onCancel: (text, images) =>
								finishPrompt({
									draft: { text, images: images && [...images] },
								}),
						}),
					focusKind("editor"),
				);
				// Image pastes (the paste-image key, an image-only clipboard, dropped paths) attach to the answer.
				if (options.acceptImages)
					this.ctx.promptPasteTarget = {
						node: promptEditor.node,
						attachImage: (image, dims) => {
							const marker = editor?.attachImage(image, dims);
							if (marker) editor?.paste(marker);
						},
						setText: text => editor?.setText(text),
						insertText: text => editor?.paste(text),
					};
				return promise;
			};

			const model = new AskDialogModel(
				questions,
				{
					onSubmit: result => settle(result),
					onCancel: () => settle(undefined),
					onPrompt: (prompt, prefill) =>
						askPrompt(prompt, prefill, {}, value =>
							value === undefined || "draft" in value ? value : value.text,
						),
					onImagePrompt: dialogOptions.acceptImages
						? (prompt, prefill) =>
								askPrompt(
									prompt,
									prefill?.text,
									{
										acceptImages: true,
										images: prefill?.images,
										onPasteImage: () => this.ctx.handleImagePaste(),
										onPasteImagePath: path => this.ctx.handleImagePathPaste(path),
									},
									value => value,
								)
						: undefined,
				},
				{
					timeout: dialogOptions.timeout,
					onTimeout: dialogOptions.onTimeout,
					skipNotice: () => this.#skipNotice(),
					claimKeys: () => this.focusAsk(),
					releaseKeys: () => this.#focusComposer(),
					terminalRows: () => this.ctx.shell.size().rows,
				},
			);
			const unmount = this.#mountAsk(
				() => AskDialog({ model }),
				() => settle(undefined),
			);

			return () => {
				closed = true;
				if (this.#remoteAsk?.ask.askId === askId) {
					this.#remoteAsk = undefined;
					for (const listener of this.#remoteAskListeners) listener();
				}
				closePrompt(undefined);
				unmount();
			};
		});
	}

	/** A dialog in the composer's place, the link browser closed first. */
	#showEditorAreaDialog(view: () => JSXNode, options?: OverlayOptions): OverlayHandle {
		this.ctx.closeLinkBrowser();
		return this.ctx.showEditorAreaDialog(view, options);
	}

	/**
	 * Show a selector for hooks; it reports a `question` unless `extra.kind` says otherwise. Tern draws it as
	 * a card over the composer (`inline`) unless the caller says otherwise; `extra.confirm` asks a yes/no
	 * question there with the options as buttons.
	 */
	showHookSelector(
		title: string,
		options: ExtensionUISelectItem[],
		dialogOptions?: InteractiveSelectorDialogOptions,
		extra?: { slider?: HookSelectorSlider; kind?: DialogKind; confirm?: boolean },
	): Promise<string | undefined> {
		return this.#presentDialog({ kind: extra?.kind ?? "question", msg: title }, dialogOptions?.signal, settle => {
			const maxVisible = Math.max(4, Math.min(15, this.ctx.shell.size().rows - 12));
			// Left/Right report the key, then dismiss the selector.
			const thenCancel = (key: "onLeft" | "onRight") =>
				dialogOptions?.[key] &&
				(() => {
					dialogOptions[key]?.();
					settle(undefined);
				});
			this.ctx.hookSelector = this.#showEditorAreaDialog(
				() =>
					HookSelector({
						...dialogOptions,
						inline: dialogOptions?.inline ?? this.ctx.shell.native(),
						confirm: extra?.confirm,
						initialIndex: dialogOptions?.initialIndex,
						title,
						options,
						onSelect: option => settle(option),
						onCancel: () => settle(undefined),
						onLeft: thenCancel("onLeft"),
						onRight: thenCancel("onRight"),
						maxVisible,
						slider: extra?.slider,
					}),
				focusKind("picker", "list"),
			);
			return () => this.hideHookSelector();
		});
	}

	/**
	 * Show a selector over options `source` fetches as the user types.
	 */
	showSearchSelector<T>(
		title: string,
		source: ExtensionUISearchSource<T>,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<T | undefined> {
		return this.#presentDialog<T>({ kind: "question", msg: title }, dialogOptions?.signal, settle => {
			const maxVisible = Math.max(4, Math.min(15, this.ctx.shell.size().rows - 12));
			this.ctx.hookSelector = this.#showEditorAreaDialog(
				() =>
					SearchSelector({
						title,
						source,
						onSelect: value => settle(value),
						onCancel: () => settle(undefined),
						maxVisible,
						helpText: dialogOptions?.helpText,
						anchor: this.ctx.shell.native() ? "composer" : undefined,
						windowed: () => this.ctx.shell.native() && this.ctx.shell.host?.feature("window") === true,
					}),
				focusKind("picker", "list"),
			);
			return () => this.hideHookSelector();
		});
	}

	hideHookSelector(): void {
		this.ctx.hookSelector?.close();
		this.ctx.hookSelector = undefined;
	}

	/** Show a Yes/No confirmation dialog for hooks; it reports a `permission` unless `extra.kind` says otherwise. */
	async showHookConfirm(
		title: string,
		message: string,
		dialogOptions?: InteractiveSelectorDialogOptions,
		extra?: { kind?: DialogKind },
	): Promise<boolean> {
		const result = await this.showHookSelector(`${title}\n${message}`, ["Yes", "No"], dialogOptions, {
			kind: extra?.kind ?? "permission",
			confirm: true,
		});
		return result === "Yes";
	}

	/** Show a text input for hooks; it reports a `question` unless `extra.kind` says otherwise. */
	showHookInput(
		title: string,
		placeholder?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		extra?: { kind?: DialogKind },
	): Promise<string | undefined> {
		return this.#presentDialog({ kind: extra?.kind ?? "question", msg: title }, dialogOptions?.signal, settle => {
			this.ctx.hookInput = this.#showEditorAreaDialog(
				() =>
					HookInput({
						title,
						placeholder,
						options: {
							timeout: dialogOptions?.timeout,
							onTimeout: dialogOptions?.onTimeout,
							secret: dialogOptions?.secret,
						},
						onSubmit: value => settle(value),
						onCancel: () => settle(undefined),
					}),
				focusKind("input"),
			);
			return () => this.hideHookInput();
		});
	}

	hideHookInput(): void {
		this.ctx.hookInput?.close();
		this.ctx.hookInput = undefined;
	}

	/**
	 * Ask how to keep a secret the user pasted (see {@link SecretPastePrompt}); its `validate` refuses a typed
	 * name in place. The user opened it, so it reports no blocked status. It is the open hook input meanwhile,
	 * so the paste's input hold lets its keys through.
	 */
	showSecretPastePrompt(question: SecretPasteQuestion): Promise<SecretPasteAnswer | undefined> {
		return this.#presentDialog<SecretPasteAnswer>({ kind: "user", msg: question.title }, undefined, settle => {
			this.ctx.hookInput = this.#showEditorAreaDialog(
				() => SecretPastePrompt({ ...question, onAnswer: settle }),
				focusKind("input"),
			);
			return () => this.hideHookInput();
		});
	}

	/** Rows a dialog's editor may fill before it scrolls: the terminal's, less the room its chrome and the status rows take. */
	#dialogEditorRows(): number {
		return Math.max(3, this.ctx.shell.size().rows - 12);
	}

	/**
	 * Show a multi-line editor for hooks (with Ctrl+G support); it reports a `question` unless
	 * `extra.kind` says otherwise.
	 */
	showHookEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		extra?: { promptStyle?: boolean; kind?: DialogKind },
	): Promise<string | undefined> {
		return this.#presentDialog({ kind: extra?.kind ?? "question", msg: title }, dialogOptions?.signal, settle => {
			this.ctx.hookEditor = this.#showEditorAreaDialog(
				() =>
					HookEditor({
						title,
						prefill,
						options: {
							promptStyle: extra?.promptStyle,
							externalEditor: this.#editDialogExternally,
							maxHeight: this.#dialogEditorRows(),
							autocomplete: this.ctx.composer.autocomplete(),
						},
						vim: this.ctx.dialogVim(),
						onSubmit: value => settle(value),
						onCancel: () => settle(undefined),
					}),
				focusKind("editor"),
			);
			return () => this.hideHookEditor();
		});
	}

	hideHookEditor(): void {
		this.ctx.hookEditor?.close();
		this.ctx.hookEditor = undefined;
	}

	/** Show a notification for hooks. */
	showHookNotify(message: string, type?: "info" | "warning" | "error"): void {
		if (type === "error") this.ctx.showError(message);
		else if (type === "warning") this.ctx.showWarning(message);
		// `notify` is shared by every extension: an info notice gets its own line so it neither
		// overwrites nor is overwritten by another extension's notice or omp's own status.
		else this.ctx.showStatus(message, { collapse: false });
	}

	/**
	 * `ctx.ui.custom`: the factory's view (pi-tui nodes, or a rows object drawn as a canvas that
	 * receives keys and pastes) with keyboard focus, in the composer's place or, with
	 * `options.overlay`, as an overlay (the whole screen with `fullscreen`). `done` closes it and
	 * resolves; an abort of `options.signal` closes it and rejects.
	 */
	async showHookCustom<T>(factory: ExtensionCustomFactory<T>, options?: ExtensionCustomOptions): Promise<T> {
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const revision = signal(0);
		let handle: OverlayHandle | undefined;
		let closed = false;

		const finish = (settle: () => void) => {
			if (closed) return;
			closed = true;
			options?.signal?.removeEventListener("abort", onAbort);
			try {
				handle?.close();
			} finally {
				settle();
			}
		};
		const fail = (error: unknown) => finish(() => reject(error));
		const onAbort = () => fail(options?.signal?.reason ?? new DOMException("Dialog aborted", "AbortError"));
		const done = (result: T) => finish(() => resolve(result));

		if (options?.signal?.aborted) {
			onAbort();
			return promise;
		}
		options?.signal?.addEventListener("abort", onAbort, { once: true });

		Promise.try(() => factory(this.#uiHost(revision), extensionTheme(currentTheme()), this.ctx.keybindings, done))
			.then(output => {
				if (closed) {
					// Settled while the factory ran: the view never mounts, but its rows still get disposed.
					if (output && typeof output === "object" && "dispose" in output) output.dispose?.();
					return;
				}
				// The view (and a rows object's `dispose`) lives in the mounted root.
				const view = (): UiNode =>
					singleNode(
						extensionOutput(output, {
							revision,
							input: true,
							onError: error => this.#reportRenderError("custom view", error),
						}) ?? [],
					);
				if (!options?.overlay) {
					handle = this.#showEditorAreaDialog(view);
					return;
				}
				const fullscreen = options.fullscreen === true;
				const native = this.ctx.shell.native();
				let node: UiNode | undefined;
				handle = this.ctx.shell.overlays.show(() => extensionOverlay((node = view()), fullscreen, native), {
					// A view that is its own sheet takes the keys on the screen inside it.
					focus: root => (node && node !== root ? node : (root.children()[0] ?? root)),
					blockUnderlyingFocus: fullscreen && !native,
					mouse: options.mouse,
				});
				options.onHandle?.({
					get closed() {
						return handle?.closed ?? true;
					},
					close: () => handle?.close(),
					isFocused: () => {
						if (!handle || handle.closed) return false;
						const holder = this.ctx.shell.focused();
						return holder !== null && (holder === handle.node || within(holder, handle.node));
					},
				});
			})
			.catch(fail);
		return promise;
	}

	/**
	 * Raw terminal input for an extension: each key's bytes and each paste (bracketed) before the
	 * focused view sees them; a `consume` answer swallows the input, a `data` answer replaces it
	 * (decoded again, it continues to the older listeners and the focused view; empty drops it).
	 */
	addExtensionTerminalInputListener(handler: TerminalInputHandler): () => void {
		const entry = { active: true, unsubscribe: () => {} };
		const unsubscribe = this.ctx.interceptInput(event => {
			if (!entry.active) return false;
			const data =
				event.type === "key"
					? event.key.raw
					: event.type === "paste"
						? `\x1b[200~${event.paste.text}\x1b[201~`
						: undefined;
			if (data === undefined) return false;
			const result = handler(data);
			if (result?.consume) return true;
			if (result?.data === undefined || result.data === data) return false;
			return decodeInput(result.data, {
				kitty: this.ctx.shell.host?.driver.capabilities.kittyKeyboard,
			});
		});
		entry.unsubscribe = unsubscribe;
		this.#extensionTerminalInputEntries.add(entry);
		return () => {
			entry.active = false;
			if (this.#extensionTerminalInputEntries.delete(entry)) {
				entry.unsubscribe();
			}
		};
	}

	disposeSessionSwitchSubscription(): void {
		this.#unsubscribeBeforeSessionSwitch?.();
		this.#unsubscribeBeforeSessionSwitch = undefined;
	}

	clearHookWidgets(): void {
		this.ctx.hud.widgets.clear();
	}

	/** Park the outgoing conversation's hook widgets and terminal input listeners; see `onBeforeSessionSwitchHooks`. */
	#stageSessionSwitchTeardown(): SessionUiTeardown {
		const outgoingListeners = new Set(this.#extensionTerminalInputEntries);
		for (const entry of outgoingListeners) {
			entry.active = false;
		}
		const outgoingWidgets = this.ctx.hud.widgets.snapshot();
		this.ctx.hud.widgets.clear();
		return {
			commit: () => {
				for (const entry of outgoingListeners) {
					if (this.#extensionTerminalInputEntries.delete(entry)) {
						entry.unsubscribe();
					}
				}
			},
			rollback: () => {
				for (const entry of Array.from(this.#extensionTerminalInputEntries)) {
					if (!outgoingListeners.has(entry)) {
						entry.active = false;
						this.#extensionTerminalInputEntries.delete(entry);
						entry.unsubscribe();
					}
				}
				for (const entry of outgoingListeners) {
					if (this.#extensionTerminalInputEntries.has(entry)) {
						entry.active = true;
					}
				}
				this.ctx.hud.widgets.restore(outgoingWidgets);
			},
		};
	}

	clearExtensionTerminalInputListeners(): void {
		for (const entry of this.#extensionTerminalInputEntries) {
			entry.active = false;
			entry.unsubscribe();
		}
		this.#extensionTerminalInputEntries.clear();
	}

	showExtensionError(extensionPath: string, error: string): void {
		this.ctx.showError(`Extension "${extensionPath}": ${error}`);
	}

	async #compactSession(instructionsOrOptions: string | CompactOptions | undefined): Promise<void> {
		const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
		const options =
			instructionsOrOptions && typeof instructionsOrOptions === "object" ? instructionsOrOptions : undefined;
		await this.ctx.session.compact(instructions, options);
	}

	#sendExtensionMessage: SendMessageHandler = (message, options) => {
		const normalized = normalizeCustomMessagePayload(message);
		// A row kept out of context never starts a turn, whatever its options ask (see `sendCustomMessage`).
		const startsTurn =
			normalized.excludeFromContext !== true &&
			(options?.triggerTurn === true ||
				options?.deliverAs === "steer" ||
				options?.deliverAs === "followUp" ||
				options?.deliverAs === "aside");
		const wasStreaming = this.ctx.session.isStreaming;
		const messageCountBefore = this.ctx.session.messages.length;
		this.ctx.session
			.sendCustomMessage(normalized, options)
			.then(() => {
				// `deliverAs: "nextTurn"` without a trigger is the one idle arm that appends
				// to the session silently (no message_start/message_end), so nothing else
				// paints it and nothing else in the transcript changed.
				const silentAppend = options?.deliverAs === "nextTurn" && !startsTurn;
				this.#applyCustomMessageDisplay(wasStreaming, normalized, silentAppend ? messageCountBefore : undefined);
			})
			.catch((err: unknown) => {
				this.ctx.showError(`Extension sendMessage failed: ${errorMessage(err)}`);
			});
	};

	/** Every `sendUserMessage` form prompts or queues a user turn (see `AgentSession.sendUserMessage`). */
	#sendExtensionUserMessage: SendUserMessageHandler = (content, options) => {
		const task = this.ctx.session.sendUserMessage(content, options);
		task.catch((err: unknown) => {
			this.ctx.showError(`Extension sendUserMessage failed: ${errorMessage(err)}`);
		});
		return task;
	};

	/**
	 * @param silentAppendBaseline message count before a silent idle `nextTurn` append,
	 *   or `undefined` when the send was not such an append.
	 */
	#applyCustomMessageDisplay(
		wasStreaming: boolean,
		message: { customType: string; display?: boolean },
		silentAppendBaseline: number | undefined,
	): void {
		// Streaming cases update via message_end. Gate on initialChatRendered (#1955): a session_start
		// sendMessage({display:true}) before renderInitialMessages would otherwise be duplicated.
		if (wasStreaming || !message.display || !this.ctx.initialChatRendered) return;
		if (silentAppendBaseline !== undefined && !this.ctx.session.isStreaming) {
			// Append only the new message instead of replaying the whole transcript (#12183), unless
			// it did not land as a plain append (queued behind a turn that began meanwhile).
			const messages = this.ctx.session.messages;
			const appended = messages.at(-1);
			if (
				messages.length === silentAppendBaseline + 1 &&
				appended?.role === "custom" &&
				appended.customType === message.customType
			) {
				this.ctx.addMessageToChat(appended);
				return;
			}
		}
		this.ctx.rebuildChatFromMessages();
	}

	/**
	 * Present a modal dialog in the composer's place: `present` shows it, given the `settle` its view
	 * fires, and returns its hide. A second dialog would orphan the first, so they queue (FIFO); a
	 * request aborted before its turn resolves `undefined` unshown. While presented, the run reports
	 * `blocked` on `prompt` (OSC 7501 and the title), unless the user opened it (`user`).
	 */
	#presentDialog<T = string>(
		prompt: { readonly kind: DialogKind; readonly msg?: string },
		signal: AbortSignal | undefined,
		present: (settle: (value: T | undefined) => void) => () => void,
	): Promise<T | undefined> {
		const { promise, resolve, reject } = Promise.withResolvers<T | undefined>();
		let settled = false;
		let started = false;
		let hide: (() => void) | undefined;
		let release: (() => void) | undefined;

		const onAbort = (): void => settle(undefined);
		// Present the next dialog before releasing this one, so no `working`/`done` report slips out between.
		const handOff = (): void => {
			this.#dialogActive = false;
			this.#advanceDialogQueue();
			release?.();
		};
		const settle = (value: T | undefined): void => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			if (started) {
				hide?.();
				handOff();
			}
			resolve(value);
		};

		const startPresentation = (): void => {
			// Aborted before its turn arrived: never present, hand off the place.
			if (settled) return this.#advanceDialogQueue();
			started = true;
			this.#dialogActive = true;
			// Held before `present` so a synchronous settle still releases it.
			const { kind, msg } = prompt;
			if (kind !== "user") release = holdBlockedStatus({ state: "blocked", kind, msg });
			try {
				hide = present(settle);
			} catch (error) {
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				handOff();
				reject(error);
			}
		};

		if (signal?.aborted) {
			resolve(undefined);
			return promise;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		if (this.#dialogActive) this.#dialogQueue.push(startPresentation);
		else startPresentation();
		return promise;
	}

	#advanceDialogQueue(): void {
		this.#dialogQueue.shift()?.();
	}
}
