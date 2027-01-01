/** @jsxImportSource @oh-my-pi/pi-tui */
/** Shared agent/job status snapshots used by transcript mentions and terminal threads. */
import { signal } from "@oh-my-pi/pi-tui";
import type { TspTrayStatus } from "@oh-my-pi/pi-wire";

/** What an agent is doing now, or its latest call. */
export interface TrayDoing {
	readonly tool: string;
	readonly text: string;
	readonly added: number;
	readonly removed: number;
	readonly callFailed: boolean;
}

/** One active agent represented in the shared status snapshot. */
export interface TrayAgentItem extends TrayDoing {
	readonly item: "agent";
	readonly ref: string;
	readonly status: TspTrayStatus;
	readonly openable: boolean;
}

/** A finished agent represented in the shared status snapshot. */
export interface TrayDoneEntry {
	readonly id: string;
	readonly status: "done" | "failed" | "stopped";
	readonly openable: boolean;
}

/** Statuses of finished agents retained after their active items leave the snapshot. */
export interface TrayDoneItem {
	readonly item: "done";
	readonly ref: string;
	readonly entries: readonly TrayDoneEntry[];
}

export type TrayItem = TrayAgentItem | TrayDoneItem;

/** A background job tracked by the transcript's mentions and threads. */
export interface TrayJob {
	readonly ref: string;
	readonly status: TspTrayStatus;
}

/** One operation in an agent's detail view. */
export interface TrayEvent {
	readonly tool: string;
	readonly text: string;
	readonly state: "ok" | "err" | "run";
	readonly age: number | undefined;
}

/** An agent's task and recent calls, for its unfolded transcript thread. */
export interface TrayAgentDetail {
	readonly task: string;
	readonly tail: readonly TrayEvent[];
}

/** Reactive snapshots shared by mentions, thread actions, and the terminal dock. */
export class TrayModel {
	readonly items = signal<readonly TrayItem[]>([]);
	readonly jobs = signal<readonly TrayJob[]>([]);
}

/** Whether a status is still under way. */
export function isActive(status: TspTrayStatus): status is "running" | "queued" {
	return status === "queued" || status === "running";
}

/** Shared state glyphs for terminal transcript receipts and agent mentions. */
export const TRAY_GLYPHS: Readonly<Record<TspTrayStatus, string>> = {
	failed: "▲",
	queued: "○",
	running: "●",
	done: "✓",
	stopped: "■",
};

/** Plain-language summary used when the composer addresses an agent. */
export function trayDoingText(doing: TrayDoing): string {
	const call = doing.tool ? [doing.tool, doing.text].filter(Boolean).join(" ") : doing.text;
	const changes = [doing.added > 0 ? `+${doing.added}` : "", doing.removed > 0 ? `−${doing.removed}` : ""]
		.filter(Boolean)
		.join(" ");
	const outcome = doing.callFailed ? "failed" : changes;
	return [call, outcome].filter(Boolean).join(" ");
}

/** Stable component key for a job row, independent of its potentially long reference. */
export function trayKey(identity: string): string {
	return Bun.hash(identity).toString(36);
}
