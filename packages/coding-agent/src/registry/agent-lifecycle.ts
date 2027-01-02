/**
 * AgentLifecycleManager - Owns the idle → parked → revived lifecycle of
 * adopted subagents.
 *
 * The task executor hands a finished agent over via {@link AgentLifecycleManager.adopt};
 * from then on the manager arms a TTL timer whenever the agent goes `idle`,
 * parks it on expiry only when it has a usable reviver and no retained eval
 * state, pending work, or focus pin (disposes the live session, keeps the AgentRef +
 * sessionFile), and revives it on demand through
 * {@link AgentLifecycleManager.ensureLive}. Only this manager flips
 * `parked` ↔ `idle`. A killed (`aborted`) agent is revived the same way: its
 * transcript is still on disk, so ensureLive reopens it as a fresh `parked`
 * generation and cold-revives it.
 *
 * Park/dispose is gated against concurrent ensureLive/peer sends:
 * - A disposing session is never handed out.
 * - ensureLive during an in-flight park either cancels the park (session still
 *   live) or waits for detach+park and then revives, unless a release intervenes.
 * - Concurrent ensureLive/park operations coalesce per id.
 *
 * Every adoption, park, and revival is bound to the exact {@link AgentRef} it
 * started from, so stale async work (a late finalizer, a cancelled initializer,
 * a superseded revive) can never clobber a newer same-id ref.
 */

import * as fs from "node:fs/promises";
import { isEnoent, logger, postmortem, untilAborted } from "@oh-my-pi/pi-utils";
import { subscribeEvalState } from "../eval/state";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { AgentSessionDisposeOptions } from "../session/agent-session-types";
import { sessionUsageTokens } from "../session/session-spend";
import { trackLateCleanup } from "../utils/late-cleanup";
import {
	type AgentRef,
	type AgentRefExpectation,
	AgentRegistry,
	type AgentRegistryApi,
	agentTranscriptStorage,
	MAIN_AGENT_ID,
	type RegistryEvent,
} from "./agent-registry";
import { getAgentTombstonePath } from "./agent-tombstone";

/** `wait` aborts at the lifecycle's teardown deadline: a revive still running then stops holding a subagent worker. */
export type AgentReviver = (expected: AgentRef, wait?: AbortSignal) => Promise<AgentSessionHandle>;

const AGENT_RELEASE_GRACE_MS = 5000;

async function persistAgentTombstone(ref: AgentRef, sessionFile: string): Promise<void> {
	const marker = getAgentTombstonePath(sessionFile);
	const storage = agentTranscriptStorage(ref);
	if (storage) {
		await storage.writeTextAtomic(marker, "");
		return;
	}
	try {
		await fs.writeFile(marker, "", { encoding: "utf8", flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

/** Drop the kill marker of a reopened agent so later persisted scans list it as parked, not killed. */
async function removeAgentTombstone(ref: AgentRef, sessionFile: string): Promise<void> {
	const marker = getAgentTombstonePath(sessionFile);
	const storage = agentTranscriptStorage(ref);
	try {
		if (storage) await storage.unlink(marker);
		else await fs.rm(marker, { force: true });
	} catch (error) {
		if (isEnoent(error)) return;
		logger.warn("AgentLifecycleManager: failed to remove kill tombstone of reopened agent", {
			id: ref.id,
			error: String(error),
		});
	}
}

/**
 * Builds a reviver for a `parked` ref restored from disk (Agent Hub scan,
 * resumed process) that carries a sessionFile but no in-memory
 * adoption. Returns undefined when the ref cannot be rebuilt right now (no
 * persisted session contract, or its workspace is gone), or a
 * {@link PersistedReviveRefusal} when it can never be revived by design (e.g. an
 * isolated run); the manager remembers that refusal and serves later wakes
 * from it without re-running the factory. Injected from the top-level session
 * so this manager stays free of sdk/SessionManager imports.
 */
export type PersistedSubagentReviverFactory = (
	ref: AgentRef,
) => Promise<AgentReviver | PersistedReviveRefusal | undefined>;

/** Permanent, by-design refusal to revive a persisted subagent; `reason` completes "cannot be resumed: …". */
export interface PersistedReviveRefusal {
	readonly refused: string;
}

export interface AdoptOptions {
	/** TTL before a recoverable idle agent is parked. <= 0 disables TTL parking (the idle-agent cap still applies). */
	idleTtlMs: number;
	/**
	 * Process-wide cap on recoverable adopted agents kept idle with a live session; when
	 * exceeded, the longest-idle unpinned ones are parked at once regardless of TTL.
	 * The latest adoption that supplies it sets the cap; <= 0 disables it.
	 */
	maxIdleAgents?: number;
	/** Recreates a live AgentSession from the ref's sessionFile after parking. */
	revive?: AgentReviver;
	/**
	 * Releases resources that must survive parking but end with the agent lifecycle. `wait`
	 * aborts when the lifecycle stops waiting for it (its teardown deadline); the release goes on.
	 */
	onRelease?: (wait?: AbortSignal) => Promise<void>;
	/**
	 * Called once when this adoption stops holding `revive` — released, replaced by
	 * a re-adopt, removed from the registry, or its reviver forgotten — so whoever
	 * tracks the reviver can let go of it.
	 */
	onReviverDropped?: () => void;
}

interface AdoptedAgent {
	ref: AgentRef;
	idleTtlMs: number;
	/** Idle-clock tick of the agent's latest transition to idle; lower = idle longer. */
	idleSince: number;
	revive?: AgentReviver;
	onRelease?: (wait?: AbortSignal) => Promise<void>;
	onReviverDropped?: () => void;
	evalUnsubscribe?: () => void;
	timer?: NodeJS.Timeout;
}

/** Fire (at most once) the adoption's reviver-dropped hook. */
function dropReviver(adopted: AdoptedAgent | undefined): void {
	const hook = adopted?.onReviverDropped;
	if (!adopted || !hook) return;
	adopted.onReviverDropped = undefined;
	try {
		hook();
	} catch (error) {
		logger.warn("AgentLifecycleManager: onReviverDropped hook failed", { error: String(error) });
	}
}

interface ParkInFlight {
	/** The exact ref this park was started for. */
	ref: AgentRef;
	/** Resolves when the park attempt finishes (success, cancel, or dispose error). */
	promise: Promise<void>;
	/** Cancel before the session is detached. Returns true if cancel took effect. */
	cancel: () => boolean;
	/** True once cancel() succeeded (ensureLive kept the live session). */
	cancelled: boolean;
	/** True once the live session has been detached and status is parked. */
	detached: boolean;
}

interface RevivingAgent {
	ref: AgentRef;
	promise: Promise<AgentSessionHandle>;
}

interface ReopeningAgent {
	/** The killed ref being reopened. */
	ref: AgentRef;
	/** Resolves to the fresh `parked` generation. */
	promise: Promise<AgentRef>;
}

/** In-flight releases of one ref, split so ensureLive can tell a kill (retryable) from a removal. */
interface ReleaseFence {
	kills: number;
	removals: number;
}

/** How {@link AgentLifecycleApi.release} ends an agent. */
export interface AgentReleaseOptions {
	/** Explicit kill: keep a terminal `aborted` row and persist the kill marker. */
	tombstone?: boolean;
	/** Forwarded to the live session's dispose (e.g. the reason its `session_exit` record carries). */
	dispose?: AgentSessionDisposeOptions;
}

/** Public surface of the process-global agent lifecycle, implemented locally on main and by a proxy in workers. */
export interface AgentLifecycleApi {
	/** Install the factory used to cold-revive `parked` refs restored from disk. */
	setPersistedSubagentReviverFactory(factory: PersistedSubagentReviverFactory, idleTtlMs: () => number): void;
	/** Take ownership of a finished subagent and arm its idle TTL. */
	adopt(id: string, opts: AdoptOptions, expected?: AgentRefExpectation): void;
	/** Temporarily protect an agent from automatic idle parking; explicit park/kill still works. */
	pin(id: string): () => void;
	/** True if the id is adopted (and still bound to `expected` when given). */
	has(id: string, expected?: AgentRefExpectation): boolean;
	/** Reclaim a provably-dead parked corpse so a fresh spawn can reuse its id. */
	reclaimDeadCorpse(id: string, expected: AgentRef): Promise<boolean>;
	/** True when this lifecycle owns `registry` (identity comparison). */
	manages(registry: AgentRegistryApi): boolean;
	/** True while a park is disposing this agent's session. */
	isParking(id: string, expected?: AgentRefExpectation): boolean;
	/** Dispose the live session of an adopted agent and mark it `parked`. */
	park(id: string): Promise<void>;
	/** Return the live session, reviving it if parked or killed. */
	ensureLive(id: string): Promise<AgentSessionHandle>;
	/** Dispose if live and drop timers; `tombstone` keeps a terminal `aborted` row. */
	release(id: string, expected?: AgentRefExpectation, options?: AgentReleaseOptions): Promise<boolean>;
	/** End the spawn tree of a helper session that ends before its host, including agents adopted later. */
	releaseOwned(ownerKey: string): Promise<void>;
	/** Tear down every adopted agent. */
	dispose(deadlineAt?: number): Promise<void>;
}

export class AgentLifecycleManager implements AgentLifecycleApi {
	static #global: AgentLifecycleManager | undefined;
	/** Lifecycle installed by a worker bootstrap; takes precedence over the local manager. */
	static #installed: AgentLifecycleApi | undefined;

	/** The installed lifecycle; lazily a local manager bound to {@link AgentRegistry.global}. */
	static global(): AgentLifecycleApi {
		if (AgentLifecycleManager.#installed) return AgentLifecycleManager.#installed;
		const current = AgentLifecycleManager.#global;
		if (current) {
			// The manager captures its registry at construction and subscribes to
			// it for the manager's lifetime. A test that swaps the global registry
			// (`AgentRegistry.resetGlobalForTests`) without also resetting this
			// manager would strand it on the dead instance: terminal transitions
			// (`release`) would mutate the old registry while consumers subscribe
			// to the new one, so `status_changed` never reaches them (issue #11432).
			// Rebind by retiring the stale manager and reconstructing against the
			// current global registry. In production the registry is never reset, so
			// this always short-circuits and the singleton is stable.
			if (current.#registry === AgentRegistry.global()) return current;
			current.#retire();
		}
		AgentLifecycleManager.#global = new AgentLifecycleManager();
		return AgentLifecycleManager.#global;
	}

	/** Install the process-global lifecycle. Worker bootstrap only. */
	static installGlobal(api: AgentLifecycleApi): void {
		AgentLifecycleManager.#installed = api;
	}

	/** Reset the global manager. Test-only. */
	static resetGlobalForTests(): void {
		const current = AgentLifecycleManager.#global;
		if (current) current.#retire();
		AgentLifecycleManager.#global = undefined;
		AgentLifecycleManager.#installed = undefined;
	}

	/** Detach from the registry and cancel every pending timer/park/revival. */
	#retire(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		for (const adopted of this.#adopted.values()) {
			clearTimeout(adopted.timer);
		}
		this.#adopted.clear();
		this.#revivals.clear();
		this.#reopens.clear();
		this.#parks.clear();
		this.#persistedReviverFactory = undefined;
	}

	readonly #registry: AgentRegistryApi;
	readonly #adopted = new Map<string, AdoptedAgent>();
	/**
	 * In-flight park attempts, each bound to the ref it started from. A park is
	 * cancelable until the live session is detached; after detach, ensureLive
	 * waits for the park and revives.
	 */
	readonly #parks = new Map<string, ParkInFlight>();
	/** In-flight revives, bound to the parked ref that initiated them, so concurrent {@link ensureLive} calls coalesce. */
	readonly #revivals = new Map<string, RevivingAgent>();
	/** In-flight reopens of killed refs, bound to the killed ref, so concurrent {@link ensureLive} calls coalesce. */
	readonly #reopens = new Map<string, ReopeningAgent>();
	/** Owners ended by releaseOwned: agents finishing later are released instead of kept. */
	readonly #endedOwners = new Set<string>();
	/** Releases can overlap; keep the exact ref fenced until the last one finishes. */
	readonly #releasing = new WeakMap<AgentRef, ReleaseFence>();
	#unsubscribe: (() => void) | undefined;
	#persistedReviverFactory: PersistedSubagentReviverFactory | undefined;
	/** Refs the persisted factory permanently refused; later wakes fail fast with the recorded reason. */
	#refusedRevivals = new WeakMap<AgentRef, string>();
	/** Resolves the TTL applied when a cold-revived ref is adopted on demand (read per revive). */
	#persistedReviveTtlMs: () => number = () => 0;
	/** Set once {@link dispose} runs; blocks late revivals from adopting into a torn-down manager. */
	#disposed = false;
	/**
	 * Aborts at {@link dispose}'s deadline. Every dispose, revive and `onRelease` this manager awaits
	 * gets it, started before teardown or during it: a call still running then may never answer, and
	 * must stop holding a subagent worker (and the process) alive.
	 */
	readonly #teardown = new AbortController();
	/** Latest deadline a {@link dispose} call asked for; {@link #teardown} aborts when it is reached. */
	#teardownAt = 0;
	/** Cap on idle adopted agents holding a live session (see {@link AdoptOptions.maxIdleAgents}); <= 0 disables. */
	#maxIdleAgents = 0;
	/** Focus and other short-lived views that must not be detached by automatic parking. */
	readonly #pins = new Map<AgentRef, number>();
	/** Monotonic tick stamped on each idle transition, ordering agents by how long they have been idle. */
	#idleClock = 0;

	constructor(registry: AgentRegistryApi = AgentRegistry.global()) {
		this.#registry = registry;
		this.#unsubscribe = registry.onChange(event => this.#onRegistryEvent(event));
	}

	/**
	 * Install the factory used to cold-revive `parked` refs restored from disk
	 * (Agent Hub scan, resumed process) — they carry a sessionFile
	 * but no adoption. Set by the top-level session, which owns the ambient deps
	 * (auth, models, MCP, artifacts) the factory needs at revive time. `idleTtlMs`
	 * is resolved per revive so a live `task.agentIdleTtlMs` change applies.
	 */
	setPersistedSubagentReviverFactory(factory: PersistedSubagentReviverFactory, idleTtlMs: () => number): void {
		this.#persistedReviverFactory = factory;
		this.#persistedReviveTtlMs = idleTtlMs;
	}

	/**
	 * Take ownership of a finished subagent. Caller has already set registry
	 * status to "idle". Arms the TTL timer (idleTtlMs <= 0 adopts without one).
	 * When `expected` is given, the adoption is refused if the id no longer
	 * resolves to that ref (or that ref's session).
	 */
	adopt(id: string, opts: AdoptOptions, expected?: AgentRefExpectation): void {
		if (id === MAIN_AGENT_ID) {
			opts.onReviverDropped?.();
			return;
		}
		const ref = this.#registry.get(id);
		if (!ref || (expected !== undefined && ref !== expected && ref.session !== expected)) {
			logger.warn("AgentLifecycleManager.adopt: unknown or replaced agent id", { id });
			opts.onReviverDropped?.();
			return;
		}
		const existing = this.#adopted.get(id);
		clearTimeout(existing?.timer);
		existing?.evalUnsubscribe?.();
		const adopted: AdoptedAgent = {
			ref,
			idleTtlMs: opts.idleTtlMs,
			idleSince: ++this.#idleClock,
			revive: opts.revive,
			onRelease: opts.onRelease,
			onReviverDropped: opts.onReviverDropped,
		};
		adopted.evalUnsubscribe = subscribeEvalState(id, () => this.#evalStateChanged(id, adopted));
		dropReviver(existing);
		this.#adopted.set(id, adopted);
		if (this.#ownerEnded(ref)) {
			if (!this.#releasing.has(ref)) {
				void this.#releaseWithinGrace([ref]);
			} else {
				adopted.evalUnsubscribe?.();
				if (this.#adopted.get(id) === adopted) this.#adopted.delete(id);
				dropReviver(adopted);
			}
			return;
		}
		if (opts.maxIdleAgents !== undefined) this.#maxIdleAgents = opts.maxIdleAgents;
		this.#armTimer(id, adopted);
		this.#enforceIdleCap();
	}

	/**
	 * Keep an agent's live session attached while a user is focused on it.
	 * Explicit park/release still ends it; releasing the final pin resumes its
	 * idle timer and immediately re-applies the live idle-agent cap.
	 */
	pin(id: string): () => void {
		const ref = this.#registry.get(id);
		if (!ref || id === MAIN_AGENT_ID) return () => {};
		this.#pins.set(ref, (this.#pins.get(ref) ?? 0) + 1);
		const adopted = this.#adopted.get(id);
		if (adopted?.ref === ref) {
			clearTimeout(adopted.timer);
			adopted.timer = undefined;
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const count = this.#pins.get(ref);
			if (count === undefined) return;
			if (count <= 1) this.#pins.delete(ref);
			else this.#pins.set(ref, count - 1);
			const current = this.#adopted.get(id);
			if (current?.ref === ref && ref.status === "idle") this.#armTimer(id, current);
			this.#enforceIdleCap();
		};
	}

	/** Re-evaluate a worker-homed agent after its mirror reports an eval-state transition. */
	sessionEvalStateChanged(id: string, instanceKey: string): void {
		const adopted = this.#adopted.get(id);
		if (!adopted || adopted.ref.session?.instanceKey !== instanceKey) return;
		this.#evalStateChanged(id, adopted);
	}

	#evalStateChanged(id: string, adopted: AdoptedAgent): void {
		if (!this.#isCurrentIdle(id, adopted)) return;
		this.#armTimer(id, adopted);
		this.#enforceIdleCap();
	}

	/**
	 * Drop `revive` from the adoption of `id` — a warm reviver whose host thread
	 * died with the agent's session. The adoption itself stays, so its
	 * `onRelease` (e.g. a retained isolation workspace) still runs at final
	 * release, and the next {@link ensureLive} cold-revives through the persisted
	 * reviver factory. Main-thread bridging only. Returns true when dropped.
	 */
	forgetReviver(id: string, revive: AgentReviver): boolean {
		const adopted = this.#adopted.get(id);
		if (adopted?.revive !== revive) return false;
		clearTimeout(adopted.timer);
		adopted.timer = undefined;
		adopted.revive = undefined;
		dropReviver(adopted);
		return true;
	}

	/** True if the id is adopted (parked or live) — and, when `expected` is given, still bound to that ref. */
	has(id: string, expected?: AgentRefExpectation): boolean {
		const adopted = this.#adopted.get(id);
		return Boolean(
			adopted && (expected === undefined || adopted.ref === expected || adopted.ref.session === expected),
		);
	}

	/**
	 * Reclaim a provably-dead parked corpse so a fresh spawn can reuse its id.
	 * Refuses live, adopted, in-flight, or cold-revivable refs. For a parked ref
	 * restored from disk, the persisted factory is consulted before removal
	 * because cold revivers are created lazily by {@link ensureLive}.
	 *
	 * Only refs in the registry this manager owns are touched; the transcript
	 * stays readable at `history://<id>`. Returns true when the corpse was
	 * unregistered.
	 */
	async reclaimDeadCorpse(id: string, expected: AgentRef): Promise<boolean> {
		const ref = this.#registry.get(id);
		if (ref !== expected || ref.status !== "parked" || ref.session) return false;
		if (this.#adopted.has(id) || this.#parks.has(id) || this.#revivals.has(id)) return false;

		const persistedFactory = ref.sessionFile ? this.#persistedReviverFactory : undefined;
		if (persistedFactory && !this.#refusedRevivals.has(ref)) {
			try {
				if (typeof (await persistedFactory(ref)) === "function") return false;
			} catch (error) {
				logger.warn("AgentLifecycleManager.reclaimDeadCorpse: persisted reviver probe failed", {
					id,
					error: error instanceof Error ? error.message : String(error),
				});
				return false;
			}
			// The factory awaited I/O; another lifecycle operation may now own or
			// have replaced this ref. Revalidate every reclaim invariant.
			if (this.#registry.get(id) !== ref || ref.status !== "parked" || ref.session) return false;
			if (this.#adopted.has(id) || this.#parks.has(id) || this.#revivals.has(id)) return false;
		}
		return this.#registry.unregister(id, ref);
	}

	/**
	 * True when this manager owns `registry` — i.e. its adopt/park/revive state
	 * describes that registry's refs. Lets a caller holding a specific registry
	 * (e.g. a custom-registry {@link IrcBus} that fell back to the global
	 * manager) skip lifecycle gating that would consult unrelated park state.
	 */
	manages(registry: AgentRegistryApi): boolean {
		return this.#registry === registry;
	}

	/**
	 * True while {@link park} is disposing this agent's session (lets dispose
	 * hooks distinguish park from teardown). False once the park is cancelled
	 * by ensureLive or after detach+dispose completes. When `expected` is
	 * given, only a park bound to that ref (or its session) counts.
	 */
	isParking(id: string, expected?: AgentRefExpectation): boolean {
		const park = this.#parks.get(id);
		return Boolean(
			park && !park.cancelled && (expected === undefined || park.ref === expected || park.ref.session === expected),
		);
	}

	/**
	 * Dispose the live session, detach it from the registry, and mark the
	 * agent `parked`. No-op unless the id is adopted, idle, and can be revived
	 * without losing pending work or retained eval state. Explicit calls may
	 * park a pinned agent; automatic TTL/cap parking may not.
	 *
	 * The session is detached (and status flipped to `parked`) *before*
	 * `session.dispose()` so concurrent {@link ensureLive}/peer sends never
	 * observe or inject into a disposing session. A concurrent ensureLive that
	 * arrives before detach cancels the park and keeps the live session.
	 */
	async park(id: string): Promise<void> {
		return this.#park(id, true);
	}

	async #park(id: string, force: boolean): Promise<void> {
		const existing = this.#parks.get(id);
		if (existing) return existing.promise;

		const adopted = this.#adopted.get(id);
		if (!adopted || !this.#canPark(id, adopted, force)) return;
		const ref = adopted.ref;
		const session = ref.session;
		if (!session) return;
		const idleSince = adopted.idleSince;

		if (adopted.timer) {
			clearTimeout(adopted.timer);
			adopted.timer = undefined;
		}

		let cancelled = false;
		const park: ParkInFlight = {
			ref,
			promise: undefined as unknown as Promise<void>,
			cancel: () => {
				// Cancel only before detach — once detached the old session is already
				// leaving the registry and must finish disposing.
				if (park.detached || cancelled) return cancelled;
				cancelled = true;
				park.cancelled = true;
				return true;
			},
			cancelled: false,
			detached: false,
		};

		park.promise = (async () => {
			try {
				// Yield so a same-tick ensureLive/hub-send can cancel before we
				// commit to dispose. Deterministic with Promise microtasks; no timers.
				await Promise.resolve();
				if (cancelled) return;

				// Re-check eligibility after the cancellation window. The owner fence,
				// exact ref and wake/eval blockers are shared with cap selection.
				if (!this.#canPark(id, adopted, force) || ref.session !== session || adopted.idleSince !== idleSince) {
					if (
						ref.status === "idle" &&
						this.#registry.get(id) === ref &&
						this.#adopted.get(id) === adopted &&
						!this.#ownerEnded(ref) &&
						!this.#releasing.has(ref)
					) {
						this.#armTimer(id, adopted);
					}
					return;
				}

				// Preserve direct usage before detaching the only live source. The session
				// usage index includes off-transcript model calls; subtract completed task
				// results so child rows remain the sole owners of nested usage.
				try {
					const usage = session.sessionManager.getUsageStatistics();
					const directCost = usage.cost - usage.subagentCost;
					const directTokens = sessionUsageTokens(usage) - (usage.subagentTokens ?? 0);
					const directAiu = { nano: usage.aiuNano, unknownCalls: usage.aiuUnknownCalls };
					if (Number.isFinite(directCost) && directCost >= 0) {
						this.#registry.setHistory(
							id,
							{
								directCost,
								...(Number.isFinite(directTokens) && directTokens >= 0 ? { directTokens } : {}),
								directAiu,
							},
							ref.sessionFile ?? undefined,
						);
					}
				} catch (error) {
					logger.debug("AgentLifecycleManager.park: cost snapshot failed", { id, error: String(error) });
				}

				// Commit: detach + parked *before* dispose so callers never see a
				// dying session via ref.session / idle status.
				park.detached = true;
				this.#registry.detachSession(id, ref);
				this.#registry.setStatus(id, "parked", ref);

				try {
					await session.dispose(undefined, this.#teardown.signal);
				} catch (error) {
					logger.warn("AgentLifecycleManager.park: session dispose failed", { id, error: String(error) });
				}
			} finally {
				// Only clear if we are still the in-flight entry (a later park would
				// have replaced us only after we resolved).
				if (this.#parks.get(id) === park) this.#parks.delete(id);
			}
		})();

		this.#parks.set(id, park);
		return park.promise;
	}

	/**
	 * Return the live session, reviving from the sessionFile if parked or
	 * killed. Concurrent calls share one in-flight revive.
	 *
	 * Never returns a session that is mid-dispose: an in-flight park is either
	 * cancelled (session still live) or awaited to completion before revive.
	 *
	 * Throws a plain Error when:
	 * - the id is unknown;
	 * - the ref is being killed (retry once it has stopped) or removed;
	 * - the ref was replaced, released, or killed while its park was in flight;
	 * - the ref was replaced while its killed transcript was being reopened;
	 * - its transcript cannot be revived (no reviver, no session contract, workspace gone).
	 */
	async ensureLive(id: string): Promise<AgentSessionHandle> {
		let ref = this.#registry.get(id);
		if (!ref) {
			throw new Error(
				`Unknown agent "${id}" — it was never registered or has been released. If a transcript exists, read history://${id}.`,
			);
		}
		const fence = this.#releasing.get(ref);
		if (fence) {
			throw new Error(
				fence.removals > 0
					? `Agent "${id}" is being removed and cannot be revived. If a transcript exists, read history://${id}.`
					: `Agent "${id}" is still shutting down after its kill; retry once it has stopped.`,
			);
		}
		if (this.#ownerEnded(ref)) {
			if (!this.#releasing.has(ref)) await this.release(id, ref);
			throw new Error(`Agent "${id}" belongs to an ended session and cannot be revived.`);
		}
		const park = this.#parks.get(id);
		if (park?.ref === ref) {
			const wasKilled = ref.status === "aborted";
			// Cancel before detach; otherwise wait for disposal. Neither path may hand out
			// (or cold-revive) a newer owner of the id after the await.
			const kept = ref.session && !park.detached && park.cancel();
			await park.promise;
			// Release can be waiting on this same park, before it marks or unregisters the ref;
			// other owners (task executor) mark a turn aborted without release.
			const becameAborted = !wasKilled && ref.status === "aborted";
			if (this.#registry.get(id) !== ref || this.#releasing.has(ref) || becameAborted) {
				throw new Error(`Agent "${id}" changed while waiting for its session to park.`);
			}
			if (kept && ref.session) {
				// Park cleared the idle timer; re-arm so TTL park still works.
				const adopted = this.#adopted.get(id);
				if (adopted?.ref === ref && ref.status === "idle") this.#armTimer(id, adopted);
				return ref.session;
			}
		}

		if (ref.status === "aborted") {
			ref = await this.#reopen(id, ref);
			if (this.#registry.get(id) !== ref) throw new Error(`Agent "${id}" changed while reopening its transcript.`);
		}
		// A revive attaches its session before it finishes initializing it: join the revive rather
		// than hand out a session whose extensions have not re-registered their tools yet.
		const inflight = this.#revivals.get(id);
		if (inflight?.ref === ref) return inflight.promise;
		if (ref.session) return ref.session;
		const revival = this.#resolveAndRevive(id, ref);
		const pending: RevivingAgent = { ref, promise: revival };
		this.#revivals.set(id, pending);
		try {
			return await revival;
		} finally {
			if (this.#revivals.get(id) === pending) this.#revivals.delete(id);
		}
	}

	/**
	 * Turn a killed ref into a fresh `parked` generation on the same transcript
	 * and drop its kill marker, so the cold-revive path can rebuild it. Probes the
	 * persisted factory first: a transcript nothing can revive stays killed.
	 * Concurrent calls for the same killed ref share one reopen.
	 */
	async #reopen(id: string, killed: AgentRef): Promise<AgentRef> {
		const inflight = this.#reopens.get(id);
		if (inflight?.ref === killed) return inflight.promise;
		const pending: ReopeningAgent = { ref: killed, promise: this.#reopenKilled(id, killed) };
		this.#reopens.set(id, pending);
		try {
			return await pending.promise;
		} finally {
			if (this.#reopens.get(id) === pending) this.#reopens.delete(id);
		}
	}

	async #reopenKilled(id: string, killed: AgentRef): Promise<AgentRef> {
		const sessionFile = killed.sessionFile;
		if (!sessionFile) throw new Error(`Agent "${id}" was killed and has no transcript to resume from.`);
		const factory = this.#persistedReviverFactory;
		if (!factory) {
			throw new Error(
				`Agent "${id}" was killed and cannot be revived (no reviver registered). Read history://${id} for what it did.`,
			);
		}
		if (killed.session) {
			throw new Error(`Agent "${id}" is still shutting down after its kill; retry once it has stopped.`);
		}
		// Only decides whether the kill can be undone; the cold-revive path builds
		// its own reviver for the fresh generation.
		const refused = this.#refusedRevivals.get(killed);
		const reviver = refused === undefined ? await factory(killed) : { refused };
		if (this.#ownerEnded(killed)) {
			if (!this.#releasing.has(killed)) await this.release(id, killed);
			throw new Error(`Agent "${id}" belongs to an ended session and cannot be revived.`);
		}
		if (this.#disposed) {
			throw new Error(
				`Agent "${id}" revival aborted: its lifecycle was disposed while its transcript was being checked.`,
			);
		}
		if (!reviver) {
			throw new Error(
				`Agent "${id}" was killed and its transcript cannot be resumed (no session contract, isolated run, or its workspace is gone). Read history://${id} for what it did.`,
			);
		}
		if (typeof reviver !== "function") {
			this.#refusedRevivals.set(killed, reviver.refused);
			throw new Error(
				`Agent "${id}" was killed and cannot be resumed: ${reviver.refused}. Its transcript remains readable at history://${id}.`,
			);
		}
		const reopened = this.#registry.reopen(id, killed);
		if (!reopened) throw new Error(`Agent "${id}" changed while its transcript was being checked.`);
		await removeAgentTombstone(reopened, sessionFile);
		return reopened;
	}

	/**
	 * Resolve a reviver and bring the agent back to a live session. A ref
	 * restored from disk is `parked` with a sessionFile but no in-memory
	 * adoption; build a reviver via the injected persisted-subagent factory and
	 * adopt it so the agent rejoins the normal idle↔parked lifecycle. Throws
	 * when the agent is not revivable or no reviver can be produced.
	 */
	async #resolveAndRevive(id: string, ref: AgentRef): Promise<AgentSessionHandle> {
		let adoption = this.#adopted.get(id);
		// A reviver-less adoption of this ref (its warm reviver's thread died) keeps
		// its release hook through cold revival and restores it if that fails.
		const prior = adoption?.ref === ref ? adoption : undefined;
		let revive = prior?.revive;
		let coldAdopted = false;
		const refused = this.#refusedRevivals.get(ref);
		if (refused !== undefined && !revive && ref.status === "parked") {
			throw new Error(
				`Agent "${id}" is parked and cannot be resumed: ${refused}. Its transcript remains readable at history://${id}.`,
			);
		}
		if (!revive && ref.status === "parked" && ref.sessionFile && this.#persistedReviverFactory) {
			const built = await this.#persistedReviverFactory(ref);
			// Teardown can complete during the factory await. A late cold revive must
			// not cold-adopt (and later attach a live session + TTL) into a disposed
			// manager — reject deterministically before creating any session.
			if (this.#disposed) {
				throw new Error(
					`Agent "${id}" revival aborted: its lifecycle was disposed while its persisted session was being prepared.`,
				);
			}
			if (this.#ownerEnded(ref)) {
				if (!this.#releasing.has(ref)) await this.release(id, ref);
				throw new Error(`Agent "${id}" belongs to an ended session and cannot be revived.`);
			}
			// The id may have been reused while the factory was reading the transcript.
			// Never overwrite the replacement's adoption with the stale reviver.
			if (this.#registry.get(id) !== ref) {
				throw new Error(`Agent "${id}" changed while its persisted session was being prepared.`);
			}
			if (built !== undefined && typeof built !== "function") {
				this.#refusedRevivals.set(ref, built.refused);
				throw new Error(
					`Agent "${id}" is parked and cannot be resumed: ${built.refused}. Its transcript remains readable at history://${id}.`,
				);
			}
			revive = built;
			if (revive) {
				const revivedAdoption: AdoptedAgent = {
					ref,
					idleTtlMs: prior?.idleTtlMs ?? this.#persistedReviveTtlMs(),
					// Restamped when the revived session goes idle.
					idleSince: ++this.#idleClock,
					revive,
					onRelease: prior?.onRelease,
				};
				revivedAdoption.evalUnsubscribe = subscribeEvalState(id, () => this.#evalStateChanged(id, revivedAdoption));
				adoption = revivedAdoption;
				this.#adopted.set(id, revivedAdoption);
				coldAdopted = true;
			}
		}
		if (this.#registry.get(id) !== ref) {
			throw new Error(`Agent "${id}" changed while its persisted session was being prepared.`);
		}
		if (ref.status !== "parked" || !revive || !adoption) {
			throw new Error(
				`Agent "${id}" is ${ref.status} and cannot be revived${revive ? "" : " (no reviver registered)"}. Its transcript remains readable at history://${id}.`,
			);
		}
		try {
			return await this.#revive(id, revive, ref, adoption);
		} catch (error) {
			// A failed cold revive (stale ctx, missing cwd, bad MCP) must not leave a
			// poisoned reviver stuck in #adopted — drop it so a later ensureLive
			// rebuilds via the factory (which may have fresher context by then).
			if (coldAdopted && adoption && this.#adopted.get(id) === adoption) {
				adoption.evalUnsubscribe?.();
				if (prior) this.#adopted.set(id, prior);
				else this.#adopted.delete(id);
			}
			throw error;
		}
	}

	/**
	 * Dispose if live and drop timers. When `expected` is given, only a ref
	 * matching it is released; a stale release can never take down a newer
	 * same-id ref. Returns true when a matching ref was released.
	 *
	 * By default the ref is unregistered (teardown / one-shot removal). Pass
	 * `tombstone: true` for an explicit kill: the ref is kept registered as a
	 * terminal `aborted` row (session detached) instead of being removed, so a
	 * later persisted-subagent scan (e.g. Agent Hub reopen) skips it via its
	 * `if (!registry.get(id))` guard rather than re-adopting the surviving
	 * on-disk transcript as a fresh `parked` row. Mirrors
	 * `finalizeSubagentLifecycle`'s explicit-kill path. The kill stops the agent,
	 * it does not destroy it: {@link ensureLive} (a message, Hub revive/focus)
	 * reopens the transcript.
	 */
	async release(id: string, expected?: AgentRefExpectation, options?: AgentReleaseOptions): Promise<boolean> {
		const adopted = this.#adopted.get(id);
		const current = this.#registry.get(id);
		const currentMatches =
			current && (expected === undefined || current === expected || current.session === expected);
		const adoptedMatches =
			adopted && (expected === undefined || adopted.ref === expected || adopted.ref.session === expected);
		const ref = currentMatches ? current : adoptedMatches ? adopted.ref : undefined;
		if (!ref) return false;

		// Fence this generation before the first await: a waiter that joined the same
		// park resumes before the ref is marked aborted or unregistered.
		const kind = options?.tombstone ? "kills" : "removals";
		let fence = this.#releasing.get(ref);
		if (!fence) {
			fence = { kills: 0, removals: 0 };
			this.#releasing.set(ref, fence);
		}
		fence[kind]++;
		try {
			await this.#releaseRef(id, ref, adopted, options);
			return true;
		} finally {
			fence[kind]--;
			if (fence.kills + fence.removals === 0) this.#releasing.delete(ref);
		}
	}

	async #releaseRef(
		id: string,
		ref: AgentRef,
		adopted: AdoptedAgent | undefined,
		options: AgentReleaseOptions | undefined,
	): Promise<void> {
		this.#pins.delete(ref);
		const onRelease = adopted && adopted.ref === ref ? adopted.onRelease : undefined;
		if (adopted?.ref === ref) {
			clearTimeout(adopted.timer);
			adopted.evalUnsubscribe?.();
			this.#adopted.delete(id);
			dropReviver(adopted);
		}

		const park = this.#parks.get(id);
		if (park && park.ref === ref) {
			// Prefer cancel when the session is still live so release owns dispose.
			if (!park.detached) park.cancel();
			await park.promise;
		}

		const live = this.#registry.get(id) === ref ? ref.session : null;
		if (options?.tombstone) {
			// Apply the terminal transition before persisting or disposing. The
			// dying session's own dispose path calls unregisterUnlessParked
			// (sdk.ts), which spares a ref only when it is already `aborted` AND
			// already detached; awaiting persistAgentTombstone before this
			// transition left a window in which that unregister deleted the ref
			// (issue #10531). Persisting the sidecar afterward is safe: within the
			// process the still-registered `aborted` row already blocks re-adoption
			// via the `if (!registry.get(id))` discovery guard, and the sidecar
			// only needs to exist before a later cross-restart discovery pass —
			// release awaits the write below before returning.
			// Detach before publishing `aborted`: setStatus emits synchronously, so
			// every subscriber must observe a terminal ref with session === null.
			if (!this.#registry.detachSession(id, ref) || !this.#registry.setStatus(id, "aborted", ref)) {
				logger.warn("AgentLifecycleManager.release: terminal transition rejected", { id });
			}
		}
		try {
			if (options?.tombstone && ref.sessionFile) await persistAgentTombstone(ref, ref.sessionFile);
		} finally {
			// Detaching removes the registry's only route to the live session. Always
			// dispose the captured session, even when tombstone persistence fails.
			if (live) {
				try {
					await live.dispose(options?.dispose, this.#teardown.signal);
				} catch (error) {
					logger.warn("AgentLifecycleManager.release: session dispose failed", { id, error: String(error) });
				}
			}
			try {
				await onRelease?.(this.#teardown.signal);
			} catch (error) {
				logger.warn("AgentLifecycleManager.release: owned resource cleanup failed", {
					id,
					error: String(error),
				});
			}
		}
		if (!options?.tombstone) this.#registry.unregister(id, ref);
	}

	/** Teardown everything; disposing the global manager makes its next owner a fresh instance. */
	async dispose(deadlineAt: number = Date.now() + AGENT_RELEASE_GRACE_MS): Promise<void> {
		this.#unsubscribe?.();
		this.#disposed = true;
		this.#pins.clear();
		this.#unsubscribe = undefined;
		const refs = this.#heldRefs();
		// A turn still running (a revived or woken agent) is cut off by this
		// teardown, not stopped: its session records a process exit, so
		// `omp --restore` goes on with it.
		// Several disposes (two hosts closing at once): the holds go at the latest deadline any of
		// them asked for, when that dispose's own deadline fires. The waits below end on the same
		// signal, so the holds drop in the dispatch that ends them.
		this.#teardownAt = Math.max(this.#teardownAt, deadlineAt);
		const deadline = AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()));
		deadline.addEventListener(
			"abort",
			() => {
				if (deadlineAt === this.#teardownAt) this.#teardown.abort();
			},
			{ once: true },
		);
		await this.#releaseAll(refs, deadlineAt, deadline);
		this.#revivals.clear();
		this.#parks.clear();
		this.#persistedReviverFactory = undefined;
		if (AgentLifecycleManager.#global === this) AgentLifecycleManager.#global = undefined;
	}

	#ownerEnded(ref: AgentRef): boolean {
		return ref.ownerKey !== undefined && this.#endedOwners.has(ref.ownerKey);
	}

	async releaseOwned(ownerKey: string): Promise<void> {
		this.#endedOwners.add(ownerKey);
		const refs = new Set(this.#heldRefs().filter(ref => ref.ownerKey === ownerKey && !this.#releasing.has(ref)));
		// A parked ref can outlive its worker before its first adoption; neither it nor a killed ref may be revived.
		for (const ref of this.#registry.list()) {
			if (
				ref.ownerKey === ownerKey &&
				(ref.status === "parked" || ref.status === "aborted") &&
				!ref.session &&
				!this.#releasing.has(ref)
			) {
				refs.add(ref);
			}
		}
		if (refs.size > 0) await this.#releaseWithinGrace([...refs]);
	}

	/** The refs adopted or being parked, each once. */
	#heldRefs(): AgentRef[] {
		const refs = new Set<AgentRef>();
		for (const { ref } of this.#adopted.values()) refs.add(ref);
		for (const { ref } of this.#parks.values()) refs.add(ref);
		return [...refs];
	}

	#releaseWithinGrace(refs: readonly AgentRef[]): Promise<void> {
		return this.#releaseAll(refs, Date.now() + AGENT_RELEASE_GRACE_MS, AbortSignal.timeout(AGENT_RELEASE_GRACE_MS));
	}

	/** Releases exact refs, waiting no longer than the shared deadline. */
	async #releaseAll(refs: readonly AgentRef[], deadlineAt: number, deadline: AbortSignal): Promise<void> {
		const cutOff: AgentReleaseOptions = { dispose: { reason: postmortem.Reason.EXIT } };
		await Promise.all(
			refs.map(async ref => {
				const { id } = ref;
				const release = this.release(id, ref, ref.status === "running" ? cutOff : undefined).then(() => {});
				try {
					await untilAborted(deadline, () => release);
				} catch (error) {
					if (Date.now() >= deadlineAt) trackLateCleanup(release, { id, resource: "adopted-agent" });
					logger.warn("Agent cleanup exceeded its deadline", {
						id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}),
		);
	}

	async #revive(id: string, revive: AgentReviver, ref: AgentRef, adopted: AdoptedAgent): Promise<AgentSessionHandle> {
		const session = await revive(ref, this.#teardown.signal);
		if (this.#disposed) {
			// The owning lifecycle tore down while the reviver was in flight; dispose
			// the freshly built session instead of attaching it, and fail the waiter.
			await session.dispose(undefined, this.#teardown.signal);
			throw new Error(
				`Agent "${id}" revival aborted: its lifecycle was disposed while its persisted session was reviving.`,
			);
		}
		if (this.#ownerEnded(ref)) {
			// The helper ended while this session was reviving; do not attach it to the host lifecycle.
			await session.dispose(undefined, this.#teardown.signal);
			throw new Error(`Agent "${id}" belongs to an ended session and cannot be revived.`);
		}
		let liveRef = this.#registry.get(id);
		if (liveRef === ref && ref.status === "parked" && !ref.session) {
			// A simple reviver returned a session without claiming the parked ref;
			// attach it here while the exact ref is still revivable.
			if (!this.#registry.attachSession(id, session, ref.sessionFile, ref)) {
				await session.dispose(undefined, this.#teardown.signal);
				throw new Error(`Agent "${id}" changed before its persisted session could attach.`);
			}
			liveRef = ref;
		} else if (
			liveRef !== ref ||
			liveRef.status !== "running" ||
			liveRef.session !== session ||
			liveRef.kind !== ref.kind ||
			liveRef.parentId !== ref.parentId ||
			liveRef.sessionFile !== ref.sessionFile
		) {
			// createAgentSession may have already claimed this exact parked ref and
			// attached the returned session. Any other state — especially an
			// `aborted` tombstone set while revive() was in flight — is stale.
			await session.dispose(undefined, this.#teardown.signal);
			throw new Error(`Agent "${id}" was replaced or became terminal while its persisted session was reviving.`);
		}
		adopted.ref = liveRef;
		// Emits status_changed → "idle", which re-arms the TTL timer below.
		if (!this.#registry.setStatus(id, "idle", liveRef)) {
			await session.dispose(undefined, this.#teardown.signal);
			throw new Error(`Agent "${id}" changed before its persisted session became idle.`);
		}
		return session;
	}

	#armTimer(id: string, adopted: AdoptedAgent): void {
		if (adopted.idleTtlMs <= 0 || !adopted.revive || this.#pins.has(adopted.ref)) {
			clearTimeout(adopted.timer);
			adopted.timer = undefined;
			return;
		}
		clearTimeout(adopted.timer);
		const timer = setTimeout(() => {
			adopted.timer = undefined;
			// A session with queued turns, other pending work, or retained eval
			// state must stay live. Recheck after another idle interval.
			if (!this.#canPark(id, adopted, false)) {
				if (this.#isCurrentIdle(id, adopted)) this.#armTimer(id, adopted);
				return;
			}
			void this.#park(id, false);
		}, adopted.idleTtlMs);
		timer.unref?.();
		adopted.timer = timer;
	}

	#isCurrentIdle(id: string, adopted: AdoptedAgent): boolean {
		const ref = adopted.ref;
		return (
			!this.#disposed &&
			this.#registry.get(id) === ref &&
			this.#adopted.get(id) === adopted &&
			ref.status === "idle" &&
			!this.#ownerEnded(ref) &&
			!this.#releasing.has(ref)
		);
	}

	#canPark(id: string, adopted: AdoptedAgent, force: boolean): boolean {
		const ref = adopted.ref;
		const session = ref.session;
		return (
			adopted.revive !== undefined &&
			this.#isCurrentIdle(id, adopted) &&
			session !== null &&
			(force || !this.#pins.has(ref)) &&
			!session.ircWakesPending &&
			!session.hasPendingWake &&
			!session.hasRetainedEvalState()
		);
	}

	#onRegistryEvent(event: RegistryEvent): void {
		if (event.type === "removed") this.#pins.delete(event.ref);
		if (event.type !== "removed" && this.#ownerEnded(event.ref) && !this.#releasing.has(event.ref)) {
			// register() emits synchronously, before its caller can adopt the new ref and supply
			// onRelease. Give that synchronous handoff a chance, then recheck the exact generation.
			const ref = event.ref;
			queueMicrotask(() => {
				if (this.#registry.get(ref.id) === ref && this.#ownerEnded(ref) && !this.#releasing.has(ref)) {
					void this.#releaseWithinGrace([ref]);
				}
			});
			return;
		}
		const adopted = this.#adopted.get(event.ref.id);
		if (!adopted || adopted.ref !== event.ref) return;
		if (event.type === "removed") {
			clearTimeout(adopted.timer);
			adopted.evalUnsubscribe?.();
			this.#adopted.delete(event.ref.id);
			dropReviver(adopted);
			return;
		}
		if (event.type !== "status_changed") return;
		if (event.ref.status === "running") {
			if (adopted.timer) {
				clearTimeout(adopted.timer);
				adopted.timer = undefined;
			}
		} else if (event.ref.status === "idle") {
			adopted.idleSince = ++this.#idleClock;
			// Don't re-arm while a park is in flight — the park owns the transition.
			if (this.#parks.has(event.ref.id)) return;
			this.#armTimer(event.ref.id, adopted);
			this.#enforceIdleCap();
		}
	}

	/**
	 * Park the longest-idle recoverable agents until at most {@link #maxIdleAgents}
	 * unpinned sessions remain. Agents already parking, focused, or holding pending
	 * work or eval state neither count nor get parked.
	 */
	#enforceIdleCap(): void {
		if (this.#disposed) return;
		const cap = this.#maxIdleAgents;
		if (cap <= 0 || this.#adopted.size <= cap) return;
		const idle = this.#idleCapCandidates();
		const excess = idle.length - cap;
		for (let index = 0; index < excess; index++) void this.#park(idle[index]![0], false);
	}

	#idleCapCandidates(): Array<[id: string, adopted: AdoptedAgent]> {
		const idle: Array<[id: string, adopted: AdoptedAgent]> = [];
		for (const [id, adopted] of this.#adopted) {
			const ref = adopted.ref;
			if (!this.#canPark(id, adopted, false) || this.#refusedRevivals.has(ref) || this.#parks.has(id)) continue;
			idle.push([id, adopted]);
		}
		idle.sort((a, b) => a[1].idleSince - b[1].idleSince);
		return idle;
	}
}

/** A fresh spawn's id is held by another agent generation, so the spawn may not take it. */
export class AgentIdOwnedError extends Error {
	constructor(agentId: string) {
		super(`Agent "${agentId}" is already owned by another session generation.`);
	}
}

/** How long a launch keeps its id reserved past its end for deferred cleanup; a cleanup still running is hung. */
export const LAUNCH_CLEANUP_DEADLINE_MS = 60_000;

/**
 * Release the launch reservation `token` of `id` once `pending` (the launch's deferred cleanup) settles, or after
 * {@link LAUNCH_CLEANUP_DEADLINE_MS}, whichever is first, so a hung cleanup cannot lock the id for the process.
 * With nothing pending it releases at once.
 */
export function releaseLaunchAfter(
	registry: AgentRegistryApi,
	id: string,
	token: string,
	pending: Promise<unknown> | undefined,
): void {
	if (!pending) {
		registry.releaseLaunch(id, token);
		return;
	}
	const timer = setTimeout(() => {
		logger.warn("Released an agent id whose launch cleanup has not settled", { id });
		registry.releaseLaunch(id, token);
	}, LAUNCH_CLEANUP_DEADLINE_MS);
	timer.unref?.();
	const release = () => {
		clearTimeout(timer);
		registry.releaseLaunch(id, token);
	};
	pending.then(release, release);
}

/**
 * Whether a fresh spawn may register `id` in `registry`: no agent holds it, or the one that does is a provably-dead
 * parked corpse — no live session, no reviver — which this reclaims (#8490). Reclaiming leaves the corpse's transcript
 * readable at `history://`. The isolation runner and the task executor ask while they hold the id's launch reservation
 * ({@link AgentRegistryApi.reserveLaunch}), before the workspace and the spawn's transcript open, so no second launch
 * of the id passes in between; `createAgentSession` asks again before it writes the transcript it was handed. A
 * refused spawn changes nothing another agent owns.
 */
export async function freeAgentIdForSpawn(registry: AgentRegistryApi, id: string): Promise<boolean> {
	const current = registry.get(id);
	if (!current) return true;
	const lifecycle = AgentLifecycleManager.global();
	return lifecycle.manages(registry) && (await lifecycle.reclaimDeadCorpse(id, current));
}
