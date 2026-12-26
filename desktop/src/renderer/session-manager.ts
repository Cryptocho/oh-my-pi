import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import type { DesktopBridge, ProjectRef } from "../bridge";
import { LocalRpcSession } from "./local-session";
import type { RemoteDataAdapter } from "./remote/adapter";
import type {
	RemoteSessionTuple,
	SessionConnection,
	SessionDescriptor,
	SessionId,
	TranscriptStore,
} from "./session";

interface RecentLocalSession {
	projectId: string;
	sessionId: string;
	title: string;
}

const RECENT_SESSIONS_KEY = "omp.desktop.recent-sessions.v1";
const MAX_RECENT_SESSIONS = 24;

function localTupleKey(projectId: string, sessionId: string): string {
	return JSON.stringify([projectId, sessionId]);
}

function remoteTupleKey(tuple: RemoteSessionTuple): string {
	return JSON.stringify([tuple.computerId, tuple.instanceId, tuple.sessionId]);
}

function descriptorTupleKey(descriptor: SessionDescriptor): string | undefined {
	if (descriptor.kind === "local" && descriptor.projectId) {
		return localTupleKey(descriptor.projectId, descriptor.sessionId);
	}
	if (descriptor.kind === "remote" && descriptor.computerId && descriptor.instanceId) {
		return remoteTupleKey({
			computerId: descriptor.computerId,
			instanceId: descriptor.instanceId,
			sessionId: descriptor.sessionId,
		});
	}
	return undefined;
}

export class RendererSessionManager {
	#connections = new Map<SessionId, SessionConnection>();
	#connectionUnsubscribers = new Map<SessionId, () => void>();
	#listeners = new Set<() => void>();
	#opening = new Map<string, Promise<SessionConnection>>();
	#recent: RecentLocalSession[];
	#listSnapshot: readonly SessionDescriptor[] = [];
	#recentSnapshot: readonly SessionDescriptor[] = [];
	#activeId: SessionId | null = null;

	constructor(
		readonly bridge: DesktopBridge,
		readonly transcript: TranscriptStore,
		readonly storage: Storage | null = window.localStorage,
	) {
		this.#recent = this.#readRecent();
		this.#refreshSnapshots();
	}

	list(): readonly SessionDescriptor[] {
		return this.#listSnapshot;
	}

	recent(): readonly SessionDescriptor[] {
		return this.#recentSnapshot;
	}

	get(id: SessionId): SessionConnection | undefined {
		return this.#connections.get(id);
	}

	activeId(): SessionId | null {
		return this.#activeId;
	}

	async select(id: SessionId | null): Promise<void> {
		if (id !== null && !this.#connections.has(id)) return;
		if (this.#activeId === id) return;
		if (id === null) {
			this.#setActive(null);
			return;
		}
		const connection = this.#connections.get(id);
		if (!connection) return;
		if (connection.descriptor.kind === "remote") {
			this.#setActive(null);
			await connection.loadInitial();
		}
		this.#setActive(id);
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	register(connection: SessionConnection): () => void {
		if (connection.transcript !== this.transcript) {
			void connection.close();
			throw new Error("Session connection must use the renderer's shared TranscriptStore");
		}
		const existing = this.#connections.get(connection.descriptor.id);
		if (existing && existing !== connection) {
			void connection.close();
			void this.select(existing.descriptor.id).catch(() => undefined);
			return () => undefined;
		}
		if (existing) return () => this.close(existing.descriptor.id);

		const id = connection.descriptor.id;
		this.#connections.set(id, connection);
		this.#connectionUnsubscribers.set(
			id,
			connection.subscribe(event => {
				if (event.type !== "snapshot" && event.type !== "connection") return;
				if (event.type === "snapshot" && connection.descriptor.kind === "local")
					this.#rememberLocal(connection.descriptor);
				this.#refreshSnapshots();
				this.#notify();
			}),
		);
		if (connection.descriptor.kind === "local") this.#rememberLocal(connection.descriptor);
		this.#refreshSnapshots();
		this.#notify();
		return () => {
			void this.close(id);
		};
	}

	async openLocal(project: ProjectRef, options: { sessionId?: string; provider?: string; modelId?: string } = {}): Promise<SessionConnection> {
		const resolvedOptions = { ...options, sessionId: options.sessionId ?? crypto.randomUUID() };
		const tupleKey = localTupleKey(project.id, resolvedOptions.sessionId);
		const existing = [...this.#connections.values()].find(
			connection => descriptorTupleKey(connection.descriptor) === tupleKey,
		);
		if (existing) {
			await this.select(existing.descriptor.id);
			return existing;
		}
		const pending = this.#opening.get(tupleKey);
		if (pending) {
			const connection = await pending;
			await this.select(connection.descriptor.id);
			return connection;
		}

		const opening = this.#openLocal(project, resolvedOptions);
		this.#opening.set(tupleKey, opening);
		void opening.then(
			() => this.#clearOpening(tupleKey, opening),
			() => this.#clearOpening(tupleKey, opening),
		);
		return opening;
	}

	async openRecent(descriptor: SessionDescriptor): Promise<SessionConnection> {
		if (descriptor.kind !== "local" || !descriptor.sessionId) throw new Error("Recent item is not a local session");
		const projectId = descriptor.project?.id ?? descriptor.projectId;
		if (!projectId) throw new Error("Recent session has no project identifier");
		const projects = await this.bridge.projects.list();
		const project = projects.find(candidate => candidate.id === projectId);
		if (!project) throw new Error("Project access is no longer available; open the project directory again");
		return this.openLocal(project, { sessionId: descriptor.sessionId });
	}

	async openRemote(tuple: RemoteSessionTuple, adapter: RemoteDataAdapter): Promise<SessionConnection> {
		const key = remoteTupleKey(tuple);
		const existing = [...this.#connections.values()].find(
			connection => connection.descriptor.kind === "remote" && descriptorTupleKey(connection.descriptor) === key,
		);
		if (existing) {
			await existing.loadInitial();
			this.#setActive(existing.descriptor.id);
			return existing;
		}
		const pending = this.#opening.get(key);
		if (pending) {
			return pending;
		}
		const opening = this.#openRemote(tuple, adapter);
		this.#opening.set(key, opening);
		try {
			return await opening;
		} finally {
			if (this.#opening.get(key) === opening) this.#opening.delete(key);
		}
	}

	async close(id: SessionId): Promise<void> {
		const connection = this.#connections.get(id);
		if (!connection) return;
		this.#connections.delete(id);
		this.#connectionUnsubscribers.get(id)?.();
		this.#connectionUnsubscribers.delete(id);
		this.transcript.clear(id);
		if (this.#activeId === id) this.#setActive(null);
		this.#refreshSnapshots();
		this.#notify();
		await connection.close();
	}

	async #openLocal(
		project: ProjectRef,
		options: { sessionId?: string; provider?: string; modelId?: string },
	): Promise<SessionConnection> {
		const connection = new LocalRpcSession(this.bridge, project, options, this.transcript);
		this.register(connection);
		this.#setActive(connection.descriptor.id);
		return connection;
	}

	async #openRemote(tuple: RemoteSessionTuple, adapter: RemoteDataAdapter): Promise<SessionConnection> {
		const key = remoteTupleKey(tuple);
		const connection = await adapter.openSession(tuple, this.transcript);
		try {
			await connection.loadInitial();
			const active = [...this.#connections.values()].find(
				candidate => candidate.descriptor.kind === "remote" && descriptorTupleKey(candidate.descriptor) === key,
			);
			if (active) {
				await connection.close();
				this.#setActive(active.descriptor.id);
				return active;
			}
			this.register(connection);
			this.#setActive(connection.descriptor.id);
			return connection;
		} catch (error) {
			await connection.close();
			throw error;
		}
	}

	#rememberLocal(descriptor: SessionDescriptor): void {
		if (descriptor.kind !== "local" || !descriptor.projectId || !descriptor.sessionId) return;
		const next: RecentLocalSession = {
			projectId: descriptor.projectId,
			sessionId: descriptor.sessionId,
			title: descriptor.title,
		};
		this.#recent = [
			next,
			...this.#recent.filter(item => localTupleKey(item.projectId, item.sessionId) !== localTupleKey(next.projectId, next.sessionId)),
		].slice(0, MAX_RECENT_SESSIONS);
		this.#persistRecent();
		this.#refreshSnapshots();
	}

	#readRecent(): RecentLocalSession[] {
		if (!this.storage) return [];
		try {
			const raw: unknown = JSON.parse(this.storage.getItem(RECENT_SESSIONS_KEY) ?? "[]");
			if (!Array.isArray(raw)) return [];
			const result: RecentLocalSession[] = [];
			for (const entry of raw) {
				if (
					!isRecord(entry) ||
					typeof entry.projectId !== "string" ||
					typeof entry.sessionId !== "string" ||
					typeof entry.title !== "string"
				)
					continue;
				result.push({ projectId: entry.projectId, sessionId: entry.sessionId, title: entry.title });
				if (result.length === MAX_RECENT_SESSIONS) break;
			}
			return result;
		} catch {
			return [];
		}
	}

	#persistRecent(): void {
		try {
			this.storage?.setItem(RECENT_SESSIONS_KEY, JSON.stringify(this.#recent));
		} catch {
			// The live session still works when local storage is unavailable or full.
		}
	}

	#refreshSnapshots(): void {
		this.#listSnapshot = [...this.#connections.values()].map(connection => connection.descriptor);
		this.#recentSnapshot = this.#recent
			.filter(item => ![...this.#connections.values()].some(connection =>
				descriptorTupleKey(connection.descriptor) === localTupleKey(item.projectId, item.sessionId),
			))
			.map(item => ({
				id: `local:${item.projectId}:${item.sessionId}`,
				kind: "local" as const,
				title: item.title,
				sessionId: item.sessionId,
				projectId: item.projectId,
				connected: false,
			}));
	}

	#notify(): void {
		for (const listener of this.#listeners) listener();
	}

	#clearOpening(key: string, opening: Promise<SessionConnection>): void {
		if (this.#opening.get(key) === opening) this.#opening.delete(key);
	}

	#setActive(id: SessionId | null): void {
		if (this.#activeId === id) return;
		this.#activeId = id;
		this.#notify();
	}
}
