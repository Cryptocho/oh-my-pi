import type { AgentSession } from "../../session/agent-session";
import { effectiveStatusSettings } from "../../ui/status/segments";
import type { StatusFacts } from "../../ui/status/facts";
import type { StatusLineSettings } from "../view-model/status-line/types";
import type { ExtensionAskDialogQuestion } from "../../extensibility/extensions";
import { defaultFormData, fieldQuestions, isArrayChoice } from "../../tools/html-form/data";
import { type HtmlForm, spansText } from "../../tools/html-form/parse";
import type { RemoteAsk, RemoteControlRequest } from "../../remote/protocol";
import {
	RemoteReportProvider,
	type DashboardReportRange,
	type RemoteDashboardReport,
	type RemoteReportHandler,
	type RemoteReportReply,
	type RemoteUsageReport,
} from "../../remote/report-provider";
import type {
	RpcControlDecision,
	RpcControlRequestsState,
	RpcControlRequestsUpdateFrame,
	RpcDesktopStatusSnapshot,
	RpcExtensionUIResponse,
	RpcRemoteAskBridge,
} from "./rpc-types";

const LOCAL_REPORT_COMPUTER_ID = "rpc-ui-local";
const LOCAL_REPORT_INSTANCE_ID = "rpc-ui-local";
const LOCAL_REPORT_ACTOR = {
	connectionId: "rpc-ui-local",
	identityId: "rpc-ui-local",
	deviceId: "rpc-ui-local",
	name: "local",
} as const;
const REMOTE_TEXT_INPUT_TYPES = new Set(["text", "search", "tel", "email", "url", "number", "range", "textarea"]);

export interface RpcDesktopStatusSource {
	settings(): StatusLineSettings;
	facts(): StatusFacts;
}

export interface RpcDesktopControlOpen {
	get(sessionId: string): boolean | Promise<boolean>;
	set(sessionId: string, open: boolean): boolean | Promise<boolean>;
	subscribe(listener: (sessionId: string, open: boolean) => void): () => void;
}

export class RpcDesktopControlOpenError extends Error {
	readonly code: "stale_session" | "control_unavailable";

	constructor(code: "stale_session" | "control_unavailable", message: string) {
		super(message);
		this.name = "RpcDesktopControlOpenError";
		this.code = code;
	}
}

export interface RpcDesktopControlRequests {
	get(sessionId: string): RemoteControlRequest[] | undefined;
	decide(sessionId: string, requestId: string, decision: RpcControlDecision): boolean | undefined;
	subscribe(listener: (sessionId: string, requests: readonly RemoteControlRequest[]) => void): () => void;
}

export class RpcDesktopControlRequestError extends Error {
	readonly code: "stale_session" | "control_unavailable";

	constructor(code: "stale_session" | "control_unavailable", message: string) {
		super(message);
		this.name = "RpcDesktopControlRequestError";
		this.code = code;
	}
}

interface ActiveRpcRemoteAsk {
	sessionId: string;
	ask: RemoteAsk;
	answer: (answers: Record<string, string | string[]>) => boolean;
	cancel: () => void;
}

/** Shares the live RPC Ask/Form promise with the local RemoteSessionHost. */
export class RpcRemoteAskBridgeController {
	#active: ActiveRpcRemoteAsk | undefined;
	readonly #listeners = new Set<() => void>();

	constructor(private readonly currentSessionId: () => string) {}

	asBridge(): RpcRemoteAskBridge {
		return {
			getAsk: () => this.getAsk(),
			answerAsk: (askId, answers) => this.answerAsk(askId, answers),
			subscribe: listener => this.subscribe(listener),
		};
	}

	getAsk(): RemoteAsk | undefined {
		this.#cancelIfStale();
		return this.#active?.ask;
	}

	answerAsk(askId: string, answers: Record<string, string | string[]>): boolean {
		this.#cancelIfStale();
		const active = this.#active;
		if (!active || active.ask.askId !== askId || active.ask.unsupported) return false;
		const applied = active.answer(answers);
		if (applied) this.finish(askId);
		return applied;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	activate(active: ActiveRpcRemoteAsk): void {
		this.#active = active;
		this.#notify();
	}

	finish(askId: string): void {
		if (this.#active?.ask.askId !== askId) return;
		this.#active = undefined;
		this.#notify();
	}

	cancelIfStale(): void {
		this.#cancelIfStale();
	}

	#cancelIfStale(): void {
		const active = this.#active;
		if (!active || active.sessionId === this.currentSessionId()) return;
		this.#active = undefined;
		this.#notify();
		active.cancel();
	}

	#notify(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch {
				// A host listener must not break RPC dialog resolution.
			}
		}
	}
}

export function rpcRemoteAskFromQuestions(askId: string, questions: ExtensionAskDialogQuestion[]): RemoteAsk {
	let unsupported = questions.length === 0;
	const ids = new Set<string>();
	const remoteQuestions: RemoteAsk["questions"] = questions.map(question => {
		if (!question.id || ids.has(question.id)) unsupported = true;
		ids.add(question.id);
		const choices = question.options.map(option => ({ value: option.label, label: option.label }));
		const kind = question.multi ? "multiple" : choices.length === 0 ? "text" : "single";
		const defaultValue =
			question.recommended === undefined ? undefined : question.options[question.recommended]?.label;
		return {
			id: question.id,
			label: question.question,
			kind,
			...(choices.length > 0 ? { choices } : {}),
			...(defaultValue !== undefined ? { default: question.multi ? [defaultValue] : defaultValue } : {}),
			...(kind === "single" ? { allowOther: true } : {}),
		};
	});
	const title = questions.find(question => question.header)?.header;
	return {
		askId,
		...(title ? { title } : {}),
		questions: remoteQuestions,
		...(unsupported ? { unsupported: true } : {}),
	};
}

export function rpcRemoteAskResponse(
	ask: RemoteAsk,
	answers: Record<string, string | string[]>,
): RpcExtensionUIResponse | undefined {
	if (ask.unsupported || Object.keys(answers).some(id => !ask.questions.some(question => question.id === id))) {
		return undefined;
	}
	const responseAnswers: Array<{ id: string; selectedOptions: string[]; customInput?: string }> = [];
	for (const question of ask.questions) {
		const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : question.default;
		const choices = question.choices?.map(choice => choice.value) ?? [];
		if (question.required && answer === undefined) return undefined;
		if (question.kind === "text") {
			if (answer !== undefined && typeof answer !== "string") return undefined;
			responseAnswers.push({
				id: question.id,
				selectedOptions: [],
				...(answer !== undefined ? { customInput: answer } : {}),
			});
			continue;
		}
		if (question.kind === "single") {
			if (answer === undefined) {
				responseAnswers.push({ id: question.id, selectedOptions: [] });
				continue;
			}
			if (typeof answer !== "string") return undefined;
			if (choices.includes(answer)) {
				responseAnswers.push({ id: question.id, selectedOptions: [answer] });
			} else if (question.allowOther) {
				responseAnswers.push({ id: question.id, selectedOptions: [], customInput: answer });
			} else {
				return undefined;
			}
			continue;
		}
		if (answer === undefined) {
			responseAnswers.push({ id: question.id, selectedOptions: [] });
			continue;
		}
		if (!Array.isArray(answer) || answer.some(value => typeof value !== "string" || !choices.includes(value))) {
			return undefined;
		}
		responseAnswers.push({ id: question.id, selectedOptions: answer });
	}
	return { type: "extension_ui_response", id: ask.askId, answers: responseAnswers };
}

export function rpcRemoteAskFromForm(form: HtmlForm, askId: string): RemoteAsk {
	const defaults = defaultFormData(form);
	const captions = fieldQuestions(form);
	const fields = form.fields.filter(field => field.name);
	let unsupported =
		form.cards.length > 0 || fields.length === 0 || form.fields.some(field => !field.name && field.required);
	const names = new Set<string>();
	const questions: RemoteAsk["questions"] = [];
	for (const field of fields) {
		if (names.has(field.name)) unsupported = true;
		names.add(field.name);
		const label = captions.get(field) || field.name;
		if (field.kind === "text") {
			if (!REMOTE_TEXT_INPUT_TYPES.has(field.type)) {
				unsupported = true;
				continue;
			}
			const value = defaults[field.name] ?? field.value;
			questions.push({
				id: field.name,
				label,
				kind: "text",
				default: String(value),
				required: field.required,
				...(field.type !== "text" && field.type !== "textarea"
					? { inputType: field.type as RemoteAsk["questions"][number]["inputType"] }
					: {}),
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
		const arrayChoice = isArrayChoice(field);
		questions.push({
			id: field.name,
			label,
			kind: arrayChoice ? "multiple" : "single",
			choices,
			required: field.required,
			...(field.other ? { allowOther: true } : {}),
			...(typeof value === "string"
				? { default: arrayChoice ? [value] : value }
				: Array.isArray(value)
					? { default: value.map(String) }
					: {}),
		});
	}
	const title = form.sections.map(section => spansText(section.title)).find(Boolean);
	return { askId, ...(title ? { title } : {}), questions, ...(unsupported ? { unsupported: true } : {}) };
}

export function getRpcDesktopStatus(source: RpcDesktopStatusSource | undefined): RpcDesktopStatusSnapshot {
	if (!source) return { available: false };
	const settings = effectiveStatusSettings(source.settings());
	if (settings.leftSegments.length === 0 && settings.rightSegments.length === 0) return { available: false };
	return { available: true, settings, facts: source.facts() };
}

export async function getRpcDesktopControlOpen(
	source: RpcDesktopControlOpen | undefined,
	sessionId: string,
	currentSessionId: () => string,
): Promise<{ sessionId: string; open: boolean }> {
	return rpcDesktopControlOpen(source, sessionId, currentSessionId, { type: "get" });
}

export async function setRpcDesktopControlOpen(
	source: RpcDesktopControlOpen | undefined,
	sessionId: string,
	open: boolean,
	currentSessionId: () => string,
): Promise<{ sessionId: string; open: boolean }> {
	return rpcDesktopControlOpen(source, sessionId, currentSessionId, { type: "set", open });
}

async function rpcDesktopControlOpen(
	source: RpcDesktopControlOpen | undefined,
	sessionId: string,
	currentSessionId: () => string,
	action: { type: "get" } | { type: "set"; open: boolean },
): Promise<{ sessionId: string; open: boolean }> {
	assertCurrentControlSession(sessionId, currentSessionId);
	if (!source)
		throw new RpcDesktopControlOpenError("control_unavailable", "Open control is unavailable for this session.");
	try {
		const open = action.type === "get" ? await source.get(sessionId) : await source.set(sessionId, action.open);
		assertCurrentControlSession(sessionId, currentSessionId);
		return { sessionId, open };
	} catch (cause) {
		if (currentSessionId() !== sessionId) {
			throw new RpcDesktopControlOpenError("stale_session", "The requested session is no longer current.");
		}
		if (cause instanceof RpcDesktopControlOpenError) throw cause;
		throw new RpcDesktopControlOpenError(
			"control_unavailable",
			cause instanceof Error ? cause.message : "Open control is unavailable for this session.",
		);
	}
}

export function getRpcDesktopControlRequests(
	source: RpcDesktopControlRequests | undefined,
	sessionId: string,
	currentSessionId: () => string,
): RpcControlRequestsState {
	assertCurrentRequestSession(sessionId, currentSessionId);
	if (!source) {
		throw new RpcDesktopControlRequestError("control_unavailable", "Remote control requests are unavailable.");
	}
	try {
		const requests = source.get(sessionId);
		assertCurrentRequestSession(sessionId, currentSessionId);
		if (requests === undefined) {
			throw new RpcDesktopControlRequestError("control_unavailable", "Remote control requests are unavailable.");
		}
		return { sessionId, requests: projectRpcControlRequests(requests) };
	} catch (cause) {
		throw controlRequestFailure(cause, sessionId, currentSessionId);
	}
}

export function decideRpcDesktopControlRequest(
	source: RpcDesktopControlRequests | undefined,
	sessionId: string,
	requestId: string,
	decision: RpcControlDecision,
	currentSessionId: () => string,
): { sessionId: string; requestId: string; applied: boolean } {
	assertCurrentRequestSession(sessionId, currentSessionId);
	if (!source) {
		throw new RpcDesktopControlRequestError("control_unavailable", "Remote control decisions are unavailable.");
	}
	try {
		const applied = source.decide(sessionId, requestId, decision);
		assertCurrentRequestSession(sessionId, currentSessionId);
		if (applied === undefined) {
			throw new RpcDesktopControlRequestError("control_unavailable", "Remote control decisions are unavailable.");
		}
		return { sessionId, requestId, applied };
	} catch (cause) {
		throw controlRequestFailure(cause, sessionId, currentSessionId);
	}
}

export function projectRpcControlRequests(
	requests: readonly RemoteControlRequest[],
): RpcControlRequestsState["requests"] {
	return requests.map(request => ({
		requestId: request.requestId,
		deviceId: request.deviceId,
		deviceLabel: request.name,
		action: request.action,
		expiresAt: request.expiresAt,
	}));
}

export function rpcControlRequestsUpdate(
	sessionId: string,
	requests: readonly RemoteControlRequest[],
): RpcControlRequestsUpdateFrame {
	return { type: "control_requests_update", sessionId, requests: projectRpcControlRequests(requests) };
}

/** Reuse the report-provider's local Stats and usage-history collectors and its report wire shapes. */
export function createRpcDesktopReportProvider(
	session: Pick<AgentSession, "getCachedUsageReportsWithResetUsage" | "fetchUsageReports">,
): RemoteReportProvider {
	return new RemoteReportProvider({
		computerId: LOCAL_REPORT_COMPUTER_ID,
		instanceId: LOCAL_REPORT_INSTANCE_ID,
		liveUsage: {
			async load({ refresh }) {
				const reports = refresh
					? ((await session.fetchUsageReports(AbortSignal.timeout(2_000), true, true)) ??
						(await session.getCachedUsageReportsWithResetUsage()))
					: await session.getCachedUsageReportsWithResetUsage();
				return reports ? { reports, unavailableAccounts: [] } : undefined;
			},
		},
	});
}

export class RpcDesktopReportError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "RpcDesktopReportError";
		this.code = code;
	}
}

export async function getRpcDesktopUsageReport(
	provider: RemoteReportHandler,
	refresh = false,
): Promise<RemoteUsageReport> {
	const reply = await provider.handle(
		{
			type: "report",
			id: "rpc-ui-local-usage",
			computerId: LOCAL_REPORT_COMPUTER_ID,
			instanceId: LOCAL_REPORT_INSTANCE_ID,
			report: "usage",
			refresh,
		},
		LOCAL_REPORT_ACTOR,
	);
	return reportData(reply, "usage");
}

export async function getRpcDesktopStatisticsReport(
	provider: RemoteReportHandler,
	range: DashboardReportRange = "24h",
): Promise<RemoteDashboardReport> {
	const reply = await provider.handle(
		{
			type: "report",
			id: "rpc-ui-local-statistics",
			computerId: LOCAL_REPORT_COMPUTER_ID,
			instanceId: LOCAL_REPORT_INSTANCE_ID,
			report: "dashboard",
			range,
		},
		LOCAL_REPORT_ACTOR,
	);
	return reportData(reply, "dashboard");
}

function reportData<K extends "usage" | "dashboard">(
	reply: RemoteReportReply,
	report: K,
): K extends "usage" ? RemoteUsageReport : RemoteDashboardReport {
	if (reply.type === "error") throw new RpcDesktopReportError(reply.code, reply.message);
	if (reply.report !== report) {
		throw new RpcDesktopReportError("report_unavailable", `Expected a ${report} report response.`);
	}
	return reply.data as K extends "usage" ? RemoteUsageReport : RemoteDashboardReport;
}

function assertCurrentControlSession(sessionId: string, currentSessionId: () => string): void {
	if (sessionId.length === 0) throw new RpcDesktopControlOpenError("stale_session", "sessionId is required.");
	if (sessionId !== currentSessionId()) {
		throw new RpcDesktopControlOpenError("stale_session", "The requested session is no longer current.");
	}
}

function assertCurrentRequestSession(sessionId: string, currentSessionId: () => string): void {
	if (sessionId.length === 0) {
		throw new RpcDesktopControlRequestError("stale_session", "sessionId is required.");
	}
	if (sessionId !== currentSessionId()) {
		throw new RpcDesktopControlRequestError("stale_session", "The requested session is no longer current.");
	}
}

function controlRequestFailure(
	cause: unknown,
	sessionId: string,
	currentSessionId: () => string,
): RpcDesktopControlRequestError {
	if (sessionId !== currentSessionId()) {
		return new RpcDesktopControlRequestError("stale_session", "The requested session is no longer current.");
	}
	if (cause instanceof RpcDesktopControlRequestError) return cause;
	return new RpcDesktopControlRequestError(
		"control_unavailable",
		cause instanceof Error ? cause.message : "Remote control requests are unavailable.",
	);
}
