/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Transcript notices: one-line status rows, status blocks, toasts and the
 * boxed notices (rules injected, todo reminders).
 *
 * - `Notice` / `NoticeLine`: a toned row (icon + message, an optional body
 *   under it). A text terminal writes `Warning: …` / `Error: …` in the tone's
 *   color, or draws the notice's own terminal rows.
 * - `StatusBlock`: rows of colored parts in the terminal; natively each row
 *   is a notice row and body rows join the row before them.
 * - `StatusNotice`: a result, receipt or state echo; always a styled line in a text terminal.
 * - `MessageNotice`: a severity-toned card (or an inline section) natively,
 *   an inverse box in the terminal; `TtsrNotice` and `TodoReminder` build on it.
 *
 * Terminal looks: `src/ui/styles/messages/notice.ts`.
 */
import { type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import type { BackgroundTanDispatchDetails, TanResultDetails } from "../../../session/transcript/messages";
import type { NotificationRule } from "../../../session/transcript/ttsr-notification";
import { expandKeyLabel } from "../../keys/hints";
import { ansiSpans } from "./spans";

export type NoticeTone = "info" | "success" | "warning" | "error";

/** The word a warning or error leads with in a text terminal (natively the icon's name for screen readers). */
const TONE_LABEL: Partial<Record<NoticeTone, string>> = {
	warning: "Warning",
	error: "Error",
};

/** A toned notice row. */
export interface NoticeProps {
	readonly tone: NoticeTone;
	/** Plain text or spans. */
	readonly message: Reactive<TspText>;
	/** Icon name (the tone's icon by default). */
	readonly icon?: string;
	readonly nodeKey?: string;
	/** Native rows under the message. */
	readonly body?: JSXNode;
	/** What a text terminal draws instead (painted in place of the row). */
	readonly terminal?: JSXNode;
	/** Terminal-only look facts (a line notice's styled text). */
	readonly term?: Readonly<Record<string, unknown>>;
	readonly hidden?: Reactive<boolean | undefined>;
}

function messageProps(message: TspText): {
	text?: string;
	spans?: readonly TspSpan[];
} {
	return typeof message === "string" ? { text: message } : { spans: message };
}

/** A notice row: the tone's icon, then the message (and its body). */
export function Notice(props: NoticeProps): JSXNode {
	const { tone } = props;
	const message = (): TspText => read(props.message);
	const body = Array.isArray(props.body) && props.body.length === 0 ? undefined : props.body;
	const terminal = props.terminal;
	return (
		<row
			key={props.nodeKey}
			role={`omp.notice.${tone}`}
			tone={tone}
			gap="sm"
			align="start"
			hidden={props.hidden}
			term={{
				...props.term,
				...(terminal !== undefined ? { alt: terminal } : {}),
			}}
		>
			<icon name={props.icon ?? tone} tone={tone === "info" ? undefined : tone} aria={TONE_LABEL[tone]} />
			{body !== undefined ? (
				<col grow={1} shrink={1}>
					<text
						text={() => messageProps(message()).text}
						spans={() => messageProps(message()).spans}
						wrap="word"
					/>
					{body}
				</col>
			) : (
				<text
					grow={1}
					shrink={1}
					text={() => messageProps(message()).text}
					spans={() => messageProps(message()).spans}
					wrap="word"
				/>
			)}
		</row>
	);
}

/** A warning or error line: `Warning: …` in the tone's color (the message may carry SGR attributes). */
export function NoticeLine(props: { tone: "warning" | "error"; message: string }): JSXNode {
	return (
		<Notice
			tone={props.tone}
			message={ansiSpans(props.message)}
			term={{ line: { label: TONE_LABEL[props.tone], message: props.message } }}
		/>
	);
}

/** One status row: colored parts joined by spaces (absent parts skipped). */
export interface StatusRow {
	readonly parts: readonly ({ readonly text: string; readonly color?: string } | undefined)[];
	/** Cells before the row (and its wrapped continuations); default 1. */
	readonly indent?: number;
}

/** A block of terminal status rows (background job lines, dispatch breadcrumbs). */
export function StatusBlock(props: { rows: readonly StatusRow[] }): JSXNode {
	return <col role="omp.status-block" term={{ rows: props.rows }} />;
}

/** Project a status onto the host without making the ANSI transcript depend on its delivery. */
export function StatusNotice(props: {
	/** The message (may carry SGR styling). */
	message: string;
	/** Theme color the terminal draws the line in. */
	color?: string;
}): JSXNode {
	return <col role="omp.toast.status" term={{ message: props.message, color: props.color }} />;
}

/** The idle recap: where the session stands, written while the user was away. */
export function Recap(props: { recap: string }): JSXNode {
	return (
		<row gap="sm" align="start" role="omp.recap" title="Recap while you were away" term={{ recap: props.recap }}>
			<icon key="icon" name="history" />
			<text text={props.recap} wrap="word" />
		</row>
	);
}

/** Tool calls stripped from the resolved branch (tool activity: hidden with it). */
export function StrippedToolCalls(props: { count: number; visible: Reactive<boolean> }): JSXNode {
	const label = `${props.count} tool call${props.count === 1 ? "" : "s"} elided — no result on this branch`;
	return (
		<text
			role="omp.tool.elided"
			spans={[{ t: label, s: "dim em" }]}
			wrap="word"
			hidden={() => (read(props.visible) ? undefined : true)}
		/>
	);
}

/** Characters of a dispatched job's work shown in its breadcrumb. */
const TAN_WORK_PREVIEW = 56;

function previewWork(work: string): string {
	const line = work.replaceAll("\t", "   ").trim().replace(/\s+/g, " ");
	return line.length <= TAN_WORK_PREVIEW ? line : `${line.slice(0, TAN_WORK_PREVIEW - 1)}…`;
}

/** A `/tan` background dispatch breadcrumb: one compact line, never shown to the model. */
export function TangentDispatch(props: { details?: Partial<BackgroundTanDispatchDetails> }): JSXNode {
	const jobId = props.details?.jobId ?? "unknown";
	// Breadcrumbs recorded before they carried the clone's id name its job.
	const agentId = props.details?.agentId;
	const work = props.details?.work ? previewWork(props.details.work) : undefined;
	const symbols = currentTheme().symbols;
	return (
		<StatusBlock
			rows={[
				{
					parts: [
						{
							text: `${symbols.icon("output")} Tangent dispatched`,
							color: "muted",
						},
						agentId ? undefined : { text: "[task]", color: "dim" },
						{ text: agentId ?? jobId, color: "accent" },
						work ? { text: `${symbols.symbol("format.dash")} ${work}`, color: "dim" } : undefined,
					],
				},
			]}
		/>
	);
}

/** A finished `/tan` breadcrumb (or a tangent's reply from Main), never shown to the model. */
export function TangentResult(props: { details?: Partial<TanResultDetails> }): JSXNode {
	const details = props.details;
	const name = details?.agentId ?? details?.jobId ?? "unknown";
	const work = details?.work ? previewWork(details.work) : undefined;
	const duration = typeof details?.durationMs === "number" ? formatDuration(details.durationMs) : undefined;
	const failed = details?.failed === true;
	const title = failed ? "Tangent failed" : "Tangent finished";
	const symbols = currentTheme().symbols;
	const parts: StatusRow["parts"] = [
		{
			text: `${symbols.symbol(failed ? "status.error" : "status.success")} ${title}`,
			color: failed ? "error" : "success",
		},
		{ text: name, color: "accent" },
		work ? { text: `${symbols.symbol("format.dash")} ${work}`, color: "dim" } : undefined,
		duration ? { text: `(${duration})`, color: "dim" } : undefined,
	];
	return <StatusBlock rows={[{ parts }]} />;
}

/** What a boxed notice draws in a text terminal. */
export interface NoticeBox {
	/** Header (may carry SGR attributes; colors conflict with the inverse fill). */
	readonly header: string;
	/** Symbol key of the glyph before the header (`status.warning`). */
	readonly icon?: string;
	/** Body texts under a blank row. */
	readonly body?: readonly string[];
}

/** A boxed transcript notice (tool activity: hidden with it). */
export interface MessageNoticeProps {
	/** `omp.notice.<name>`. */
	readonly role: string;
	/** Theme color of the box (default `warning`). */
	readonly severity?: string;
	/** Background key filling the box instead of the inverse severity color. */
	readonly background?: string;
	/** A blank row above the box (default true). */
	readonly leadingSpace?: boolean;
	readonly expanded: Reactive<boolean>;
	/** Tool activity shown (default true). */
	readonly visible?: Reactive<boolean>;
	/** The terminal box for the expansion state. */
	readonly box: (expanded: boolean) => NoticeBox;
}

/** The box facts the terminal look reads. */
function boxTerm(props: MessageNoticeProps, expanded: () => boolean): () => Record<string, unknown> {
	return () => ({
		box: props.box(expanded()),
		severity: props.severity ?? "warning",
		background: props.background,
		leadingSpace: props.leadingSpace !== false,
	});
}

/** A boxed notice. */
export function MessageNotice(props: MessageNoticeProps): JSXNode {
	const hidden = (): true | undefined => (props.visible === undefined || read(props.visible) ? undefined : true);
	return <col role={props.role} hidden={hidden} term={boxTerm(props, () => read(props.expanded))} />;
}

/** Rules a collapsed multi-rule notice lists before eliding the rest. */
const MAX_COLLAPSED_RULES = 4;

function ruleDescription(rule: NotificationRule): string | undefined {
	return (rule.description || rule.content)?.trim() || undefined;
}

/** The terminal box of a TTSR notice. */
function ttsrBox(rules: readonly NotificationRule[], expanded: boolean): NoticeBox {
	const theme = currentTheme();
	const bold = (text: string) => `\x1b[1m${text}\x1b[22m`;
	const italic = (text: string) => theme.style("em", text);
	const rewind = theme.symbols.icon("rewind");
	const expandHint = expanded ? "" : ` (${expandKeyLabel(theme)} to expand)`;
	if (rules.length === 1) {
		const rule = rules[0]!;
		const header = `Injecting rule: ${bold(rule.name)}  ${rewind}`;
		const desc = ruleDescription(rule);
		if (!desc) return { icon: "status.warning", header };
		const lines = desc.split("\n");
		if (expanded || lines.length <= 2) return { icon: "status.warning", header, body: [italic(desc)] };
		return {
			icon: "status.warning",
			header,
			body: [italic(`${lines.slice(0, 2).join("\n")}…`), italic(expandHint)],
		};
	}
	const visible = expanded ? rules : rules.slice(0, MAX_COLLAPSED_RULES);
	const body: string[] = [];
	let elided = false;
	for (const rule of visible) {
		const desc = ruleDescription(rule);
		let line = bold(rule.name);
		if (desc) {
			const newline = expanded ? -1 : desc.indexOf("\n");
			if (newline !== -1) elided = true;
			line += `: ${italic(newline === -1 ? desc : `${desc.slice(0, newline).trimEnd()}…`)}`;
		}
		body.push(line);
	}
	const hidden = rules.length - visible.length;
	if (hidden > 0) body.push(italic(`… +${hidden} more${expandHint}`));
	else if (elided) body.push(italic(expandHint));
	return {
		icon: "status.warning",
		header: `Injecting ${rules.length} rules:  ${rewind}`,
		body,
	};
}

/** Rules a stream rewind injected (Time Traveling Stream Rules); later matches merge in. */
export function TtsrNotice(props: {
	rules: Reactive<readonly NotificationRule[]>;
	expanded: Reactive<boolean>;
	visible?: Reactive<boolean>;
}): JSXNode {
	const rules = (): readonly NotificationRule[] => read(props.rules);
	return (
		<MessageNotice
			role="omp.notice.ttsr"
			expanded={props.expanded}
			visible={props.visible}
			box={expanded => ttsrBox(rules(), expanded)}
		/>
	);
}

/** An open todo of a reminder. */
export interface ReminderTodo {
	readonly content: string;
	readonly status: string;
}

/** The agent stopped with open todos: a warning box in the transcript. */
export function TodoReminder(props: {
	todos: readonly ReminderTodo[];
	attempt: number;
	maxAttempts: number;
	visible?: Reactive<boolean>;
}): JSXNode {
	const count = props.todos.length;
	const note = `reminder ${props.attempt}/${props.maxAttempts}`;
	const header = `${count} incomplete ${count === 1 ? "todo" : "todos"} - ${note}`;
	const unchecked = currentTheme().symbols.symbol("checkbox.unchecked");
	const list = props.todos.map(todo => `  ${unchecked} ${todo.content}`).join("\n");
	return (
		<col
			role="omp.notice.todo"
			hidden={() => (props.visible === undefined || read(props.visible) ? undefined : true)}
			term={{
				box: {
					icon: "status.warning",
					header,
					body: [currentTheme().style("em", list)],
				},
				severity: "warning",
				leadingSpace: true,
			}}
		/>
	);
}
