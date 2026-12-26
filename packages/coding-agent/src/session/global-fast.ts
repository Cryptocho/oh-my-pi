import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveUsedFraction, type UsageReport } from "@oh-my-pi/pi-ai";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { codexWeeklyChatWindow, soonestAvailableCodexCredit } from "./codex-auto-reset";
import { writeFileAtomically } from "../utils/atomic-file";

const STATE_FILE = "global-fast.json";
const STATE_POLL_MS = 1_000;
const MAX_USAGE_AGE_MS = 6 * 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const USAGE_THRESHOLD_EPSILON = 1e-9;

export type GlobalFastSource = "manual" | "automatic";

export interface GlobalFastModeState {
	enabled: boolean;
	revision: number;
	source: GlobalFastSource;
}

interface PersistedGlobalFastState extends GlobalFastModeState {
	autoEnabled: boolean | null;
	usageFetchedAt: number | null;
	updatedAt: number;
}

const EMPTY_STATE: PersistedGlobalFastState = {
	enabled: false,
	revision: 0,
	source: "automatic",
	autoEnabled: null,
	usageFetchedAt: null,
	updatedAt: 0,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseState(value: unknown): PersistedGlobalFastState | undefined {
	if (
		!isRecord(value) ||
		typeof value.enabled !== "boolean" ||
		typeof value.revision !== "number" ||
		!Number.isSafeInteger(value.revision) ||
		value.revision < 0 ||
		(value.source !== "manual" && value.source !== "automatic") ||
		(value.autoEnabled !== null && typeof value.autoEnabled !== "boolean") ||
		(value.usageFetchedAt !== null &&
			(typeof value.usageFetchedAt !== "number" || !Number.isFinite(value.usageFetchedAt))) ||
		typeof value.updatedAt !== "number" ||
		!Number.isFinite(value.updatedAt)
	) {
		return undefined;
	}
	return {
		enabled: value.enabled,
		revision: value.revision,
		source: value.source,
		autoEnabled: value.autoEnabled,
		usageFetchedAt: value.usageFetchedAt,
		updatedAt: value.updatedAt,
	};
}

/**
 * The earlier of weekly rollover and the soonest redeemable saved-reset expiry
 * is the decision horizon: 60% left inside 72h, 40% inside 48h, and 20% inside
 * 24h buys priority. Undefined means no current Codex weekly snapshot exists;
 * stale snapshots fail closed.
 */
export function evaluateCodexFastPolicy(
	reports: readonly UsageReport[] | null,
	nowMs = Date.now(),
): boolean | undefined {
	const latest = reports
		?.filter(
			report =>
				report.provider === "openai-codex" &&
				Number.isFinite(report.fetchedAt) &&
				codexWeeklyChatWindow(report) !== undefined,
		)
		.sort((left, right) => right.fetchedAt - left.fetchedAt)[0];
	if (!latest) return undefined;
	if (!Number.isFinite(latest.fetchedAt) || latest.fetchedAt > nowMs + 60_000) return undefined;
	if (nowMs - latest.fetchedAt > MAX_USAGE_AGE_MS) return false;

	const weekly = codexWeeklyChatWindow(latest);
	const usedFraction = weekly ? resolveUsedFraction(weekly.limit) : undefined;
	if (usedFraction === undefined || !Number.isFinite(usedFraction)) return false;
	const remainingFraction = 1 - usedFraction;
	const deadlines = [
		weekly?.resetsAt !== undefined && weekly.resetsAt > nowMs && Number.isFinite(weekly.resetsAt)
			? weekly.resetsAt
			: undefined,
		soonestAvailableCodexCredit(latest.resetCredits?.credits, nowMs)?.expiresAtMs,
	].filter((deadline): deadline is number => deadline !== undefined);
	if (deadlines.length === 0) return false;

	const hoursToReset = (Math.min(...deadlines) - nowMs) / 3_600_000;
	if (hoursToReset <= 24) return remainingFraction + USAGE_THRESHOLD_EPSILON >= 0.2;
	if (hoursToReset <= 48) return remainingFraction + USAGE_THRESHOLD_EPSILON >= 0.4;
	if (hoursToReset <= 72) return remainingFraction + USAGE_THRESHOLD_EPSILON >= 0.6;
	return false;
}

export class GlobalFastCoordinator {
	readonly #agentDir: string;
	readonly #statePath: string;
	#state: PersistedGlobalFastState = { ...EMPTY_STATE };
	#ready: Promise<void> | undefined;
	#listeners = new Set<(state: GlobalFastModeState) => void>();
	#usageRefreshers = new Map<symbol, () => Promise<UsageReport[] | null>>();
	#lastReports: UsageReport[] | null = null;
	#usageRefreshInFlight: Promise<void> | undefined;
	#initialUsageRefreshStarted = false;
	#pollTimer: NodeJS.Timeout | undefined;
	#staleTimer: NodeJS.Timeout | undefined;

	constructor(agentDir: string) {
		this.#agentDir = agentDir;
		this.#statePath = path.join(agentDir, STATE_FILE);
	}

	get snapshot(): GlobalFastModeState {
		return { enabled: this.#state.enabled, revision: this.#state.revision, source: this.#state.source };
	}

	get automaticDecisionKnown(): boolean {
		return this.#state.autoEnabled !== null;
	}

	async initialize(): Promise<void> {
		this.#ready ??= this.#readDisk().then(state => {
			this.#accept(state);
		});
		await this.#ready;
	}

	subscribe(
		listener: (state: GlobalFastModeState) => void,
		refreshUsage?: () => Promise<UsageReport[] | null>,
	): () => void {
		const token = Symbol("global-fast-listener");
		this.#listeners.add(listener);
		if (refreshUsage) this.#usageRefreshers.set(token, refreshUsage);
		this.#start();
		void this.initialize().then(() => this.#notify(listener, this.snapshot));
		return () => {
			this.#listeners.delete(listener);
			this.#usageRefreshers.delete(token);
			if (this.#usageRefreshers.size === 0) this.#initialUsageRefreshStarted = false;
			if (this.#listeners.size === 0) this.#stop();
		};
	}

	async refreshFromDisk(): Promise<GlobalFastModeState> {
		await this.initialize();
		this.#accept(await this.#readDisk());
		if (
			this.#state.autoEnabled === true &&
			this.#state.usageFetchedAt !== null &&
			Date.now() - this.#state.usageFetchedAt > MAX_USAGE_AGE_MS
		) {
			await this.#evaluate(undefined, Date.now());
		}
		return this.snapshot;
	}

	async setGlobalFastMode(enabled: boolean): Promise<GlobalFastModeState> {
		await this.initialize();
		const state = await this.#writeLocked(current => ({
			...current,
			enabled,
			revision: current.revision + 1,
			source: "manual",
			updatedAt: Date.now(),
		}));
		this.#accept(state);
		return this.snapshot;
	}

	async toggleGlobalFastMode(): Promise<GlobalFastModeState> {
		await this.initialize();
		const state = await this.#writeLocked(current => ({
			...current,
			enabled: !current.enabled,
			revision: current.revision + 1,
			source: "manual",
			updatedAt: Date.now(),
		}));
		this.#accept(state);
		return this.snapshot;
	}

	observeUsageReports(reports: UsageReport[] | null, nowMs = Date.now()): Promise<void> {
		this.#lastReports = reports;
		return this.#evaluate(reports, nowMs).catch(error => {
			logger.debug("Global Fast policy evaluation failed", { error: String(error) });
		});
	}

	#start(): void {
		if (!this.#pollTimer) {
			this.#pollTimer = setInterval(() => {
				void this.refreshFromDisk().catch(error => {
					logger.debug("Global Fast state poll failed", { error: String(error) });
				});
			}, STATE_POLL_MS);
			this.#pollTimer.unref();
		}
		this.#scheduleStaleEvaluation();
		if (this.#usageRefreshers.size > 0 && !this.#initialUsageRefreshStarted) {
			this.#initialUsageRefreshStarted = true;
			void this.#refreshUsage().catch(error => {
				logger.debug("Global Fast usage refresh failed", { error: String(error) });
			});
		}
	}

	#stop(): void {
		if (this.#pollTimer) clearInterval(this.#pollTimer);
		if (this.#staleTimer) clearTimeout(this.#staleTimer);
		this.#pollTimer = undefined;
		this.#staleTimer = undefined;
		this.#initialUsageRefreshStarted = false;
	}

	async #refreshUsage(): Promise<void> {
		if (this.#usageRefreshInFlight || this.#usageRefreshers.size === 0) return;
		const refresh = this.#usageRefreshers.values().next().value;
		if (!refresh) return;
		const pending = (async () => {
			try {
				const reports = await refresh();
				this.#lastReports = reports;
				await this.#evaluate(reports, Date.now());
			} catch (error) {
				logger.debug("Global Fast usage refresh failed", { error: String(error) });
				await this.#evaluate(undefined, Date.now());
			}
		})();
		this.#usageRefreshInFlight = pending;
		try {
			await pending;
		} finally {
			if (this.#usageRefreshInFlight === pending) this.#usageRefreshInFlight = undefined;
		}
	}

	async #evaluate(reports: readonly UsageReport[] | null | undefined, nowMs: number): Promise<void> {
		let enabled = reports === undefined ? undefined : evaluateCodexFastPolicy(reports, nowMs);
		let fetchedAt: number | undefined;
		if (enabled !== undefined) {
			fetchedAt = reports
				?.filter(
					report =>
						report.provider === "openai-codex" &&
						Number.isFinite(report.fetchedAt) &&
						codexWeeklyChatWindow(report) !== undefined,
				)
				.reduce((latest, report) => Math.max(latest, report.fetchedAt), 0);
		} else if (
			this.#state.autoEnabled === true &&
			this.#state.usageFetchedAt !== null &&
			nowMs - this.#state.usageFetchedAt > MAX_USAGE_AGE_MS
		) {
			enabled = false;
			fetchedAt = this.#state.usageFetchedAt;
		}
		if (enabled === undefined || fetchedAt === undefined) return;
		const decision = enabled;
		const reportFetchedAt = fetchedAt;

		const state = await this.#writeLocked(current => {
			if (current.usageFetchedAt !== null && reportFetchedAt < current.usageFetchedAt) return current;
			const changed = current.autoEnabled !== decision;
			const refreshed = reportFetchedAt > (current.usageFetchedAt ?? Number.NEGATIVE_INFINITY);
			if (!changed && !refreshed) return current;
			return {
				...current,
				...(changed
					? {
							enabled: decision,
							revision: current.revision + 1,
							source: "automatic" as const,
							updatedAt: nowMs,
						}
					: {}),
				autoEnabled: decision,
				usageFetchedAt: reportFetchedAt,
				...(!changed ? { updatedAt: nowMs } : {}),
			};
		});
		this.#accept(state);
	}

	async #writeLocked(
		transform: (current: PersistedGlobalFastState) => PersistedGlobalFastState,
	): Promise<PersistedGlobalFastState> {
		await fs.mkdir(this.#agentDir, { recursive: true });
		return withFileLock(this.#statePath, async () => {
			const current = await this.#readDisk();
			const next = transform(current);
			if (next !== current) await writeFileAtomically(this.#statePath, `${JSON.stringify(next)}\n`);
			return next;
		});
	}

	async #readDisk(): Promise<PersistedGlobalFastState> {
		try {
			const parsed = parseState(await Bun.file(this.#statePath).json());
			if (parsed) return parsed;
			logger.warn("Ignoring invalid global Fast state", { path: this.#statePath });
		} catch (error) {
			if (!isEnoent(error))
				logger.warn("Could not read global Fast state", { path: this.#statePath, error: String(error) });
		}
		return { ...EMPTY_STATE };
	}

	#accept(state: PersistedGlobalFastState): void {
		if (
			state.revision < this.#state.revision ||
			(state.revision === this.#state.revision && state.updatedAt <= this.#state.updatedAt)
		) {
			return;
		}
		const revisionChanged = state.revision !== this.#state.revision;
		this.#state = state;
		this.#scheduleStaleEvaluation();
		if (revisionChanged) {
			for (const listener of this.#listeners) this.#notify(listener, this.snapshot);
		}
	}

	#scheduleStaleEvaluation(): void {
		if (this.#staleTimer) clearTimeout(this.#staleTimer);
		this.#staleTimer = undefined;
		if (this.#listeners.size === 0 || this.#state.autoEnabled !== true || this.#state.usageFetchedAt === null) {
			return;
		}
		const delay = Math.min(
			MAX_TIMEOUT_MS,
			Math.max(0, this.#state.usageFetchedAt + MAX_USAGE_AGE_MS - Date.now() + 1),
		);
		this.#staleTimer = setTimeout(() => {
			this.#staleTimer = undefined;
			void this.#evaluate(this.#lastReports, Date.now())
				.catch(error => {
					logger.debug("Global Fast stale policy evaluation failed", { error: String(error) });
				})
				.finally(() => {
					if (this.#state.autoEnabled === true) this.#scheduleStaleEvaluation();
				});
		}, delay);
		this.#staleTimer.unref();
	}

	#notify(listener: (state: GlobalFastModeState) => void, state: GlobalFastModeState): void {
		try {
			listener(state);
		} catch (error) {
			logger.warn("Global Fast listener failed", { error: String(error) });
		}
	}
}

const coordinators = new Map<string, GlobalFastCoordinator>();

export function getGlobalFastCoordinator(agentDir: string): GlobalFastCoordinator {
	const normalized = path.resolve(agentDir);
	let coordinator = coordinators.get(normalized);
	if (!coordinator) {
		coordinator = new GlobalFastCoordinator(normalized);
		coordinators.set(normalized, coordinator);
	}
	return coordinator;
}
