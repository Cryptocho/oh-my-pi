import type { TspTrayStatus } from "@oh-my-pi/pi-wire";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi } from "../async";
import type { AsyncJobSnapshot } from "../session/agent-session-types";
import type { AgentRecordLike } from "../registry/agent-hub-types";
import type { ObservableSession } from "../task/session-observer-registry";
import {
	isActive,
	type TrayAgentDetail,
	type TrayAgentItem,
	type TrayDoneEntry,
	type TrayDoneItem,
	type TrayEvent,
	type TrayItem,
	type TrayJob,
	type TrayModel,
} from "../ui/dock";

const TRAY_CALL_ELAPSED_MIN_MS = 5000;
const TRAY_TAIL_LIMIT = 5;

/** Agent and job state used by fleet mentions and transcript threads. */
export interface TrayInput {
	readonly sessions: readonly ObservableSession[];
	readonly refs: readonly AgentRecordLike[];
	readonly jobs: readonly AsyncJob[];
	consumed(jobId: string): boolean;
	canOpen(ref: AgentRecordLike): boolean;
	readonly reviving: ReadonlySet<string>;
}

/** Sources for the current fleet snapshot. */
export interface TraySources {
	readonly observers: { getSessions(): ObservableSession[] };
	readonly refs: readonly AgentRecordLike[];
	readonly manager: AsyncJobManagerApi | undefined;
	snapshot(): AsyncJobSnapshot | null;
	readonly reviving: ReadonlySet<string>;
	canOpen(ref: AgentRecordLike): boolean;
}

/** Collect the shared agent/job snapshot from the live registries. */
export function collectTrayInput(sources: TraySources): TrayInput {
	const jobs: AsyncJob[] = [];
	const snapshot = sources.manager ? sources.snapshot() : null;
	for (const entry of [...(snapshot?.running ?? []), ...(snapshot?.recent ?? [])]) {
		if (entry.agentId !== undefined) continue;
		const job = sources.manager?.getJob(entry.id);
		if (job) jobs.push(job);
	}
	return {
		sessions: sources.observers.getSessions(),
		refs: sources.refs,
		jobs,
		consumed: id => sources.manager?.isJobResultConsumed(id) ?? false,
		canOpen: sources.canOpen,
		reviving: sources.reviving,
	};
}

/** The minimum actions needed by terminal fleet mentions and thread buttons. */
export interface TrayHost {
	input(): TrayInput;
	focusAgent(id: string): void;
	stopTurn(id: string): void;
	killAgent(id: string): void;
	retryJob(id: string): void;
	cancelJob(id: string): void;
	openThread(ref: string): void;
	canOpenThread(ref: string): boolean;
}

/** Maintains the reactive status snapshot consumed by FleetThreads. */
export class TrayFeed {
	readonly #host: TrayHost;
	readonly #model: TrayModel;
	readonly #itemsByRef = new Map<string, TrayAgentItem>();
	readonly #doneById = new Map<string, TrayDoneEntry>();

	constructor(host: TrayHost, model: TrayModel) {
		this.#host = host;
		this.#model = model;
	}

	get items(): readonly TrayItem[] {
		return this.#model.items.peek();
	}

	refresh(): boolean {
		const input = this.#host.input();
		const sessions = new Map(input.sessions.map(session => [session.id, session]));
		const active: TrayAgentItem[] = [];
		const settled: TrayDoneEntry[] = [];
		for (const ref of input.refs) {
			if (ref.kind !== "sub") continue;
			const session = sessions.get(ref.id);
			const status = agentStatus(ref, session, input.reviving.has(ref.id));
			if (!status) continue;
			const openable = input.canOpen(ref);
			if (isActive(status)) {
				active.push(agentItem(ref, session, status, openable));
			} else {
				settled.push({ id: ref.id, status, openable });
			}
		}
		const nextItems: TrayItem[] = [
			...active,
			...(settled.length > 0 ? [{ item: "done", ref: "done", entries: settled } satisfies TrayDoneItem] : []),
		];
		const nextJobs = input.jobs
			.filter(
				job =>
					!job.foreground &&
					job.agentId === undefined &&
					(job.status === "running" || (job.status !== "cancelled" && !input.consumed(job.id))),
			)
			.map(job => ({ ref: job.id, status: jobStatus(job) }));

		const previousItems = this.#model.items.peek();
		const previousJobs = this.#model.jobs.peek();
		const itemsChanged = !sameItems(previousItems, nextItems);
		const jobsChanged = !sameJobs(previousJobs, nextJobs);
		if (itemsChanged) this.#model.items.set(nextItems);
		if (jobsChanged) this.#model.jobs.set(nextJobs);
		this.#indexItems(itemsChanged ? nextItems : previousItems);
		return itemsChanged || jobsChanged;
	}

	dispose(): void {
		this.#itemsByRef.clear();
		this.#doneById.clear();
	}

	/** Route the terminal's fleet action to a local agent, job or transcript thread. */
	act(act: string, ref: string): void {
		this.#indexItems(this.#model.items.peek());
		const item = this.#itemsByRef.get(ref);
		const job = this.#job(ref);
		switch (act) {
			case "fleet.open":
				this.#open(ref, false);
				return;
			case "tray.thread":
				this.#open(ref, true);
				return;
			case "tray.stop":
				if (item && isActive(item.status)) this.#host.stopTurn(ref);
				else if (job && isActive(jobStatus(job))) this.#host.cancelJob(ref);
				return;
			case "tray.kill":
				if (item && isActive(item.status)) this.#host.killAgent(ref);
				else if (job && isActive(jobStatus(job))) this.#host.cancelJob(ref);
				return;
			case "tray.retry":
				if (job?.status === "failed") this.#host.retryJob(ref);
				return;
		}
	}

	/** Mentions are clickable only when they can focus an agent or unfold a transcript thread. */
	openableMentions(refs: Iterable<string>, canOpenThread: (ref: string) => boolean): ReadonlySet<string> {
		this.#indexItems(this.#model.items.peek());
		const openable = new Set<string>();
		for (const ref of refs) {
			if (this.#canFocus(ref) || canOpenThread(ref)) openable.add(ref);
		}
		return openable;
	}

	#open(ref: string, preferThread: boolean): void {
		if (preferThread && this.#host.canOpenThread(ref)) {
			this.#host.openThread(ref);
			return;
		}
		if (this.#canFocus(ref)) {
			this.#host.focusAgent(ref);
			return;
		}
		if (this.#host.canOpenThread(ref)) this.#host.openThread(ref);
	}

	#canFocus(ref: string): boolean {
		return this.#itemsByRef.get(ref)?.openable === true || this.#doneById.get(ref)?.openable === true;
	}

	#job(ref: string): AsyncJob | undefined {
		return ref ? this.#host.input().jobs.find(job => job.id === ref && job.agentId === undefined) : undefined;
	}

	#indexItems(items: readonly TrayItem[]): void {
		this.#itemsByRef.clear();
		this.#doneById.clear();
		for (const item of items) {
			if (item.item === "done") {
				for (const entry of item.entries) this.#doneById.set(entry.id, entry);
			} else {
				this.#itemsByRef.set(item.ref, item);
			}
		}
	}
}

/** Status for an agent currently in its own run or a recently settled one. */
function agentStatus(
	ref: AgentRecordLike,
	session: ObservableSession | undefined,
	reviving: boolean,
): TspTrayStatus | undefined {
	if (session?.status === "active") return session.progress?.status === "pending" ? "queued" : "running";
	if (session?.status === "completed") return "done";
	if (session?.status === "failed") return "failed";
	if (session?.status === "aborted" || ref.status === "aborted") return "stopped";
	if (ref.status === "running" && !reviving) return "running";
	if (ref.status === "parked" || ref.status === "idle") return "done";
	return undefined;
}

function agentItem(
	ref: AgentRecordLike,
	session: ObservableSession | undefined,
	status: TspTrayStatus,
	openable: boolean,
): TrayAgentItem {
	const progress = session?.progress;
	const call = progress?.currentTool
		? { tool: progress.currentTool, text: progress.currentToolIntent ?? progress.currentToolArgs ?? "" }
		: progress?.streaming?.kind === "call"
			? { tool: progress.streaming.tool, text: progress.streaming.intent ?? progress.streaming.args ?? "" }
			: undefined;
	const last = progress?.recentTools[0];
	const doing =
		call ??
		(last
			? { tool: last.tool, text: last.intent ?? last.args ?? "" }
			: { tool: "", text: progress?.stage ?? session?.description ?? "" });
	return {
		item: "agent",
		ref: ref.id,
		status,
		openable,
		tool: doing.tool,
		text: cleanLine(doing.text),
		added: 0,
		removed: 0,
		callFailed: false,
	};
}

function jobStatus(job: AsyncJob): TspTrayStatus {
	switch (job.status) {
		case "running":
			return job.queued ? "queued" : "running";
		case "completed":
			return "done";
		case "failed":
			return "failed";
		default:
			return "stopped";
	}
}

function sameItems(a: readonly TrayItem[], b: readonly TrayItem[]): boolean {
	return (
		a.length === b.length &&
		a.every((item, index) => {
			const next = b[index];
			if (!next || item.item !== next.item || item.ref !== next.ref) return false;
			if (item.item === "done" && next.item === "done") {
				return (
					item.entries.length === next.entries.length &&
					item.entries.every(
						(entry, i) =>
							entry.id === next.entries[i]?.id &&
							entry.status === next.entries[i]?.status &&
							entry.openable === next.entries[i]?.openable,
					)
				);
			}
			return (
				item.item !== "done" &&
				next.item !== "done" &&
				item.status === next.status &&
				item.openable === next.openable &&
				item.tool === next.tool &&
				item.text === next.text &&
				item.added === next.added &&
				item.removed === next.removed &&
				item.callFailed === next.callFailed
			);
		})
	);
}

function sameJobs(a: readonly TrayJob[], b: readonly TrayJob[]): boolean {
	return (
		a.length === b.length && a.every((job, index) => job.ref === b[index]?.ref && job.status === b[index]?.status)
	);
}

function cleanLine(value: string): string {
	const clean = sanitizeText(value).replace(/\s+/g, " ").trim();
	return clean.length > 180 ? `${clean.slice(0, 177)}…` : clean;
}

/** Agent task and recent calls, for the ANSI transcript's unfolded thread. */
export function trayAgentDetail(session: ObservableSession | undefined, now: number): TrayAgentDetail {
	const progress = session?.progress;
	const task = cleanLine(
		session?.description ?? progress?.description ?? progress?.assignment ?? progress?.task ?? "",
	);
	if (!progress) return { task, tail: [] };
	const active = session?.status === "active";
	const current = active ? progress.currentTool : undefined;
	const writing = active && !current && progress.streaming?.kind === "call" ? progress.streaming : undefined;
	const past = progress.recentTools.slice(0, current || writing ? TRAY_TAIL_LIMIT - 1 : TRAY_TAIL_LIMIT).reverse();
	const tail: TrayEvent[] = past.map(call => ({
		tool: call.tool,
		text: cleanLine(call.intent ?? call.args ?? ""),
		state: call.isError ? "err" : "ok",
		age: undefined,
	}));
	if (current) {
		const age = progress.currentToolStartMs === undefined ? 0 : now - progress.currentToolStartMs;
		tail.push({
			tool: current,
			text: cleanLine(progress.currentToolIntent ?? progress.currentToolArgs ?? ""),
			state: "run",
			age: age > TRAY_CALL_ELAPSED_MIN_MS ? age : undefined,
		});
	}
	if (writing) {
		tail.push({
			tool: writing.tool,
			text: cleanLine(writing.intent ?? writing.args ?? ""),
			state: "run",
			age: undefined,
		});
	}
	return { task, tail };
}
