/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The working row: what the agent is doing while a turn runs, in the dock's
 * `status` slot.
 *
 * - Natively (role `omp.working`): a `starburst` spinner (a countdown ring
 *   while a retry waits), the elapsed time, a `·`, the label shimmering, a
 *   spacer, an indeterminate bar while compacting, and the stop control
 *   (`kbd` + Stop/Cancel) whose click sends `interrupt`.
 * - In a text terminal (`src/ui/styles/dock/working.ts`): a blank row, then
 *   the interrupt key where a spinner would stand (the status line already
 *   spins) and the label shimmering; maintenance runs (compaction, a retry
 *   countdown) show a spinner and a muted line ending in `(⎋ to cancel)`. A
 *   right-docked trailer (tok/s, a title) follows when there is room.
 *
 * A function label is live: it is re-read on every terminal frame and once a
 * second natively, and kept to its first line.
 */
import {
	type Accessor,
	computed,
	type JSXNode,
	onCleanup,
	type Reactive,
	read,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import type { RemoteCompactionProgress } from "@oh-my-pi/pi-agent-core/compaction";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import "../styles/dock";
import type { WorkingTerm } from "../styles/dock/working";
import { kbdKeys } from "@oh-my-pi/pi-tui/theme/keys";
import { formatTooltipKey } from "../keys/hints";

/** A maintenance run in the working row's place: a retry waiting out its delay, or context compaction. */
export type WorkingVariant =
	| {
			readonly kind: "retry";
			readonly attempt: number;
			readonly max: number;
			/** The wait before the attempt, in ms, counted from the row's `startedAt`. */
			readonly delayMs: number;
			/** Why the last attempt failed (one line), if known. */
			readonly reason?: string;
			/** Epoch ms the account's usage limit resets: the reason ends with a live `resets in …`. */
			readonly resetAt?: number;
	  }
	| { readonly kind: "compaction" }
	| {
			readonly kind: "serverCompaction";
			readonly progress: () => RemoteCompactionProgress;
			readonly shortcutKey?: string;
	  };

/** The session accent the label shimmers in (hex colors). */
export interface WorkingAccent {
	readonly main: string;
	readonly dim: string;
}

/** The label's look: animated sweep, scanner, or none (`display.shimmer`). */
export type WorkingShimmer = "classic" | "kitt" | "disabled";

/** What the working row shows. */
export interface WorkingSpec {
	/** The intent (`Working…`), or a live label re-read per frame; compaction's label (`Compacting context…`). Ignored for a retry, which names its attempt. */
	readonly label: string | (() => string);
	/** Semantic color for a brief label override; bypasses the usual shimmer. */
	readonly labelTone?: "warning";
	/** Epoch ms the work started: the elapsed origin and the retry countdown's start. */
	readonly startedAt: number;
	readonly variant?: WorkingVariant;
	/** Key that interrupts (`escape`); undefined hides the key and cancel hint, and the stop control unless stoppable. */
	readonly interruptKey?: string;
	/** Offer the stop control to the pointer even with no interrupt key. */
	readonly stoppable?: boolean;
	/** The session accent; an accessor follows a rename or an accent toggle mid-run. */
	readonly accent?: Reactive<WorkingAccent | undefined>;
	/** Default `classic`. */
	readonly shimmer?: WorkingShimmer;
	/** Right-docked trailer, already styled: the tok/s reading, a title. */
	readonly trailer?: () => string | undefined;
}

export interface WorkingRowProps {
	readonly spec: WorkingSpec;
	/** A click on the stop control (natively) — the interrupt key's handler. */
	readonly onInterrupt?: () => void;
	/** Wall clock (ms); the native elapsed age and countdown read it. */
	readonly now?: () => number;
	readonly nodeKey?: string;
}

/** Native label palette: the default sweep, or the session accent's. */
const DEFAULT_PALETTE = { low: "dim", mid: "muted", high: "accent" } as const;
const ACCENT_PALETTE = { low: "dim", mid: "accent", high: "accent" } as const;
/** Native repaint cadence of a retry ring and of a live label. */
const NATIVE_TICK_MS = 500;
const LIVE_LABEL_MS = 1000;

/** The first line of a label. */
function oneRow(text: string): string {
	const end = text.indexOf("\n");
	return end < 0 ? text : text.slice(0, end);
}

/** A retry's reason at wall time `now`, its usage-limit reset counted down. */
function retryReason(variant: Extract<WorkingVariant, { kind: "retry" }>, now: number): string | undefined {
	if (variant.resetAt === undefined) return variant.reason;
	const reset = `resets in ${formatDuration(Math.max(0, variant.resetAt - now))}`;
	return variant.reason ? `${variant.reason}; ${reset}` : reset;
}

function clockDuration(milliseconds: number): string {
	const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
	return `${Math.floor(seconds / 60)
		.toString()
		.padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}

function cleanProgressReason(reason: string): string {
	return sanitizeText(reason)
		.replace(/[\r\n\t]+/g, " ")
		.trim()
		.slice(0, 80);
}

function progressReason(reason: string | undefined): string {
	if (!reason) return "";
	return ` · ${cleanProgressReason(reason)}`;
}

function serverCompactionLabel(
	progress: RemoteCompactionProgress,
	now: number,
	shortcutKey: string | undefined,
): string {
	const shortcut = shortcutKey ? `${formatTooltipKey(shortcutKey)} local` : "local fallback";
	if (progress.phase === "attempt") {
		return `Server Compaction · ${shortcut} · ${clockDuration(now - progress.startedAt)} / ${clockDuration(progress.timeoutMs)} · Attempt ${progress.attempt}/${progress.maxAttempts} · ${progress.status}`;
	}
	if (progress.phase === "retry") {
		const remaining = Math.max(0, progress.delayMs - (now - progress.startedAt));
		return `Server Compaction · ${shortcut} · retry ${progress.attempt}/${progress.maxAttempts} after ${cleanProgressReason(progress.reason)} · ${formatDuration(remaining)}`;
	}
	if (progress.phase === "fallback") {
		const reason = progressReason(progress.reason);
		if (progress.method === "v1 server compaction") return `V1 Server Compaction · ${shortcut}${reason}`;
		if (progress.method === "local summary") {
			return `Local summary · server compaction ${progress.reason === "Server compaction stopped" ? "stopped" : "failed"}${reason}`;
		}
		if (progress.method === "native server compaction") return `Native Server Compaction · ${shortcut}${reason}`;
		if (progress.method === "remote summary endpoint") return `Remote summary endpoint${reason}`;
		return `Compaction fallback${reason}`;
	}
	return "Server Compaction complete";
}

/** The intent the native row shows at wall time `now`. */
export function workingLabel(spec: WorkingSpec, now: number): string {
	const variant = spec.variant;
	if (variant?.kind === "retry") {
		const attempt = `Retrying · attempt ${variant.attempt} of ${variant.max}`;
		const reason = retryReason(variant, now);
		return reason ? `${attempt} · ${reason}` : attempt;
	}
	if (variant?.kind === "serverCompaction") {
		return serverCompactionLabel(variant.progress(), now, variant.shortcutKey);
	}
	return oneRow(typeof spec.label === "function" ? spec.label() : spec.label);
}

/** The line a text terminal shows at wall time `now`. */
export function workingMessage(spec: WorkingSpec, now: number, keyLabel: (key: string) => string): string {
	const variant = spec.variant;
	// Only a maintenance line names the cancel key; the working look draws the key as its glyph.
	const cancel =
		variant === undefined || spec.interruptKey === undefined
			? ""
			: variant.kind === "serverCompaction"
				? ` · ${keyLabel(spec.interruptKey)} cancels all`
				: ` (${keyLabel(spec.interruptKey)} to cancel)`;
	if (variant?.kind === "retry") {
		const remaining = Math.max(0, variant.delayMs - (now - spec.startedAt));
		const wait = `Retrying (${variant.attempt}/${variant.max}) in ${formatDuration(remaining)}`;
		const reason = retryReason(variant, now);
		return `${reason ? `${wait} · ${reason}` : `${wait}…`}${cancel}`;
	}
	if (variant?.kind === "serverCompaction") {
		return `${serverCompactionLabel(variant.progress(), now, variant.shortcutKey)}${cancel}`;
	}
	const label = oneRow(typeof spec.label === "function" ? spec.label() : spec.label);
	return variant?.kind === "compaction" ? `${label}${cancel}` : label;
}

/** See the module docs. */
export function WorkingRow(props: WorkingRowProps): JSXNode {
	const spec = props.spec;
	const now = props.now ?? Date.now;
	const variant = spec.variant;
	const shimmer = spec.shimmer ?? "classic";
	// Natively the terminal clocks spinner, elapsed and shimmer; omp only moves a retry ring and a live label.
	const tick = signal(0);
	const live = typeof spec.label === "function" || variant?.kind === "serverCompaction";
	if (live || variant?.kind === "retry") {
		const timer = setInterval(() => tick.set(tick.peek() + 1), live ? LIVE_LABEL_MS : NATIVE_TICK_MS);
		timer.unref?.();
		onCleanup(() => clearInterval(timer));
	}
	const label = computed(() => {
		tick();
		return workingLabel(spec, untrack(now));
	});
	const age = Math.max(0, untrack(now) - spec.startedAt);
	const countdown: Accessor<number> = computed(() => {
		tick();
		if (variant?.kind !== "retry" || variant.delayMs <= 0) return 0;
		const remaining = Math.max(0, variant.delayMs - (untrack(now) - spec.startedAt));
		return Math.round((remaining / variant.delayMs) * 100) / 100;
	});
	const accent = computed(() => read(spec.accent));
	const palette = computed(() =>
		spec.labelTone
			? { low: spec.labelTone, mid: spec.labelTone, high: spec.labelTone }
			: accent()
				? ACCENT_PALETTE
				: DEFAULT_PALETTE,
	);
	const spans = (): TspSpan[] => (label() === "" ? [] : [{ t: label(), s: spec.labelTone ?? palette().mid }]);
	const verb = variant?.kind === "retry" ? "Cancel" : "Stop";
	const term = (): WorkingTerm => ({
		look: variant ? "maintenance" : "working",
		key: spec.interruptKey,
		tone: variant?.kind === "retry" ? "warning" : "accent",
		message: (time, keyLabel) => workingMessage(spec, time, keyLabel),
		live,
		...(spec.labelTone ? { labelTone: spec.labelTone } : {}),
		...(variant?.kind === "retry" ? { countdown: true } : {}),
		...(variant || shimmer === "disabled" ? {} : { shimmer }),
		...(accent() ? { accent: accent() } : {}),
		...(spec.trailer ? { trailer: spec.trailer } : {}),
	});
	return (
		<row
			key={props.nodeKey}
			role="omp.working"
			align="center"
			gap="sm"
			term={term}
			onAction={act => {
				if (act === "interrupt") props.onInterrupt?.();
			}}
		>
			{variant?.kind === "retry" ? (
				<meter key="countdown" value={countdown} style="ring" size="sm" />
			) : (
				<spinner key="spinner" style="starburst" tone="accent" />
			)}
			{variant?.kind !== "serverCompaction" && <elapsed key="elapsed" age={age} format="short" />}
			<text key="sep" text="·" role="omp.working.sep" />
			{shimmer === "disabled" || spec.labelTone ? (
				<text key="label" spans={spans} role="omp.working.label" />
			) : (
				<shimmer key="label" spans={spans} mode={shimmer} palette={palette} role="omp.working.label" />
			)}
			<row key="fill" grow={1} />
			{(variant?.kind === "compaction" || variant?.kind === "serverCompaction") && (
				<progress key="progress" value={null} />
			)}
			{(spec.interruptKey !== undefined || spec.stoppable) && (
				<row
					key="stop"
					role="omp.working.stop"
					gap="xs"
					align="center"
					title={spec.interruptKey === undefined ? verb : `${verb}  ${formatTooltipKey(spec.interruptKey)}`}
					actions={{ click: "interrupt" }}
				>
					{spec.interruptKey !== undefined && <kbd keys={kbdKeys(spec.interruptKey)} />}
					<text text={verb} />
				</row>
			)}
		</row>
	);
}

/** The idle row offering to retry a turn that died on a tool call (`F5 to retry`). */
export function RetryHint(props: { readonly retryKey: string; readonly nodeKey?: string }): JSXNode {
	return (
		<row key={props.nodeKey} role="omp.hint.retry" gap="sm" align="center" term={{ key: props.retryKey }}>
			<icon name="loop" tone="muted" />
			<kbd key="key" keys={kbdKeys(props.retryKey)} />
			<text spans={[{ t: "to retry", s: "muted" }]} />
		</row>
	);
}
