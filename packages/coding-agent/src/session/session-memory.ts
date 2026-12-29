/** Session memory backend lifecycle. */

import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { resolveMemoryBackend } from "../memory-backend/resolve";
import type { MemoryBackend, MemoryBackendStartOptions } from "../memory-backend/types";

import { cfgMemoryBackend } from "../memory-backend/settings";

/** Capabilities borrowed from the owning AgentSession. */
export interface SessionMemoryHost {
	settings: Settings;
	modelRegistry: ModelRegistry;
	isDisposed(): boolean;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
	memoryBackendSession(): MemoryBackendStartOptions["session"];
	proposeHeadRefresh(): Promise<void>;
	replaceMemoryTools(tools: AgentTool[]): Promise<void>;
}

/** Owns memory backend transitions and transcript-scoped memory state. */
export class SessionMemory {
	readonly #host: SessionMemoryHost;
	readonly #memoryAgentDir: string | undefined;
	readonly #memoryTaskDepth: number;
	readonly #createMemoryTools: (() => Promise<AgentTool[]>) | undefined;
	#activeBackend: MemoryBackend | undefined;
	#memoryBackendTransition: Promise<void> = Promise.resolve();
	/** Apply waiting behind the current transition; later requests join it. */
	#queuedApply: Promise<void> | undefined;
	/** Session resume temporarily defers backend starts until the switch commits. */
	#transitionSuspensions = 0;
	#deferredApply = false;
	#observedBackend: string | undefined;
	/** Dispatched setting changes still running. */
	readonly #settingsChanges = new Set<Promise<void>>();

	constructor(
		host: SessionMemoryHost,
		options: {
			/** Session-start memory policy; false disables live backend changes. */
			memoryEnabled?: boolean;
			memoryAgentDir?: string;
			memoryTaskDepth?: number;
			createMemoryTools?: () => Promise<AgentTool[]>;
		},
	) {
		this.#host = host;
		this.#memoryAgentDir = options.memoryAgentDir;
		this.#memoryTaskDepth = options.memoryTaskDepth ?? 0;
		this.#createMemoryTools = options.createMemoryTools;
		if (options.memoryEnabled !== false && this.#memoryAgentDir && this.#memoryTaskDepth === 0) {
			this.#observedBackend = cfgMemoryBackend.get(host.settings);
			cfgMemoryBackend.listen(host, () => this.#observeSettings());
		}
	}

	/**
	 * Dispatches memory-setting edits not handled yet. The settings listener and
	 * {@link settle} both land here, so an edit starts exactly once, whichever
	 * observes it first.
	 */
	#observeSettings(): void {
		if (this.#host.isDisposed()) return;
		const next = cfgMemoryBackend.get(this.#host.settings);
		if (this.#observedBackend === next) return;
		this.#observedBackend = next;
		const handling = this.#applySettingsChange();
		this.#settingsChanges.add(handling);
		void handling.then(() => this.#settingsChanges.delete(handling));
	}

	/**
	 * Resolves once the runtime reflects every memory-setting edit made so far:
	 * starts edits the listener has not delivered yet, then waits out backend
	 * transitions until no new work arrives. Failed edits are
	 * reported by their handler; callers inspect the settled runtime themselves.
	 */
	async settle(): Promise<void> {
		let drained: Promise<void> | undefined;
		for (;;) {
			this.#observeSettings();
			const transition = this.#memoryBackendTransition;
			if (transition === drained && this.#settingsChanges.size === 0) return;
			drained = transition;
			await Promise.all([transition, ...this.#settingsChanges]);
		}
	}

	/**
	 * A live backend switch re-applies the active backend, its tools, and prompt.
	 */
	async #applySettingsChange(): Promise<void> {
		try {
			await this.applyMemoryBackend();
		} catch (error) {
			logger.warn("Memory lifecycle: applying setting change failed", { error: String(error) });
			this.#host.emitNotice("error", `Failed to apply memory settings: ${String(error)}`, "Memory");
		}
	}

	/** Current serialized backend transition, used by prompt and disposal drains. */
	get transition(): Promise<void> {
		return this.#memoryBackendTransition;
	}

	/**
	 * Defer backend applies while a session switch is provisional. The returned
	 * release reports whether an apply was requested and is safe to call once.
	 */
	suspendTransitions(): () => boolean {
		this.#transitionSuspensions++;
		let released = false;
		return () => {
			if (released) return false;
			released = true;
			this.#transitionSuspensions--;
			if (this.#transitionSuspensions > 0) return false;
			const apply = this.#deferredApply;
			this.#deferredApply = false;
			return apply;
		};
	}

	/**
	 * Apply the selected memory backend to runtime state, tools, and prompt.
	 * Concurrent settings changes run in order and settle before the next turn;
	 * requests arriving while an apply is still queued join it.
	 */
	async applyMemoryBackend(): Promise<void> {
		if (this.#host.isDisposed()) return;
		if (this.#transitionSuspensions > 0) {
			this.#deferredApply = true;
			return;
		}
		const queued = this.#queuedApply;
		if (queued) {
			return queued;
		}
		const request = this.#enqueueTransition(async () => {
			if (this.#queuedApply === request) this.#queuedApply = undefined;
			await this.#applyMemoryBackend();
		});
		this.#queuedApply = request;
		await request;
	}

	/**
	 * Runs the session's initial backend start as a transition, so prompts and
	 * disposal wait for the state it installs instead of racing it.
	 */
	start(work: () => Promise<MemoryBackend>): Promise<void> {
		return this.#enqueueTransition(async () => {
			this.#activeBackend = await work();
		});
	}

	/** Stop the active backend after earlier transitions have settled. */
	stop(): Promise<void> {
		return this.#enqueueTransition(async () => {
			await this.#stopActiveBackend();
		});
	}

	/** Runs `work` after every earlier transition; its failure does not block later ones. */
	#enqueueTransition<T>(work: () => Promise<T>): Promise<T> {
		const transition = this.#memoryBackendTransition.then(work);
		this.#memoryBackendTransition = transition.then(
			() => undefined,
			() => undefined,
		);
		return transition;
	}

	async #applyMemoryBackend(): Promise<void> {
		if (this.#host.isDisposed()) return;
		try {
			await this.#stopActiveBackend();
			if (this.#memoryAgentDir && !this.#host.isDisposed()) {
				const backend = await resolveMemoryBackend(this.#host.settings);
				this.#activeBackend = backend;
				await backend.start({
					session: this.#host.memoryBackendSession(),
					settings: this.#host.settings,
					modelRegistry: this.#host.modelRegistry,
					agentDir: this.#memoryAgentDir,
					taskDepth: this.#memoryTaskDepth,
				});
			}
			if (this.#host.isDisposed()) return;
			await this.#refreshMemoryTools();
			if (this.#host.isDisposed()) return;
			await this.#host.proposeHeadRefresh();
		} catch (error) {
			await this.#stopActiveBackend();
			if (!this.#host.isDisposed()) {
				await this.#replaceMemoryTools([]).catch(refreshError => {
					logger.warn("Failed to remove memory tools after backend apply error", {
						error: String(refreshError),
					});
				});
			}
			throw error;
		}
	}

	async #stopActiveBackend(): Promise<void> {
		const backend = this.#activeBackend;
		this.#activeBackend = undefined;
		if (!backend?.stop) return;
		try {
			await backend.stop(this.#host.memoryBackendSession());
		} catch (error) {
			logger.warn("Memory lifecycle: backend stop failed", { backend: backend.id, error: String(error) });
		}
	}

	async #refreshMemoryTools(): Promise<void> {
		const tools = (await this.#createMemoryTools?.()) ?? [];
		await this.#replaceMemoryTools(tools);
	}

	#replaceMemoryTools(tools: AgentTool[]): Promise<void> {
		return this.#host.replaceMemoryTools(tools);
	}
}
