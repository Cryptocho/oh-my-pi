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
const ARCHIVED_SESSIONS_KEY = "omp.desktop.archived-sessions.v1";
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
	#archived: RecentLocalSession[];
	#listSnapshot: readonly SessionDescriptor[] = [];
	#recentSnapshot: readonly SessionDescriptor[] = [];
	#archivedSnapshot: readonly SessionDescriptor[] = [];
	#activeId: SessionId | null = null;

	constructor(
		readonly bridge: DesktopBridge,
		readonly transcript: TranscriptStore,
		readonly storage: Storage | null = window.localStorage,
	) {
		this.#archived = this.#readStored(ARCHIVED_SESSIONS_KEY);
		const archivedKeys = new Set(this.#archived.map(item => localTupleKey(item.projectId, item.sessionId)));
		this.#recent = this.#readStored(RECENT_SESSIONS_KEY).filter(
			item => !archivedKeys.has(localTupleKey(item.projectId, item.sessionId)),
		);
		this.#refreshSnapshots();
	}

	list(): readonly SessionDescriptor[] {
		return this.#listSnapshot;
	}

	recent(): readonly SessionDescriptor[] {
		return this.#recentSnapshot;
	}

	archived(): readonly SessionDescriptor[] {
		return this.#archivedSnapshot;
	}

	archive(descriptor: SessionDescriptor): boolean {
		const item = this.#recent.find(
			recent =>
				descriptor.kind === "local" &&
				recent.projectId === descriptor.projectId &&
				recent.sessionId === descriptor.sessionId,
		);
		if (!item || this.#isLive(item)) return false;
		const key = localTupleKey(item.projectId, item.sessionId);
		if (this.#archived.some(entry => localTupleKey(entry.projectId, entry.sessionId) === key)) return false;
		const archived = [item, ...this.#archived];
		if (!this.#writeStored(ARCHIVED_SESSIONS_KEY, archived)) return false;
		this.#archived = archived;
		this.#recent = this.#recent.filter(entry => localTupleKey(entry.projectId, entry.sessionId) !== key);
		this.#writeStored(RECENT_SESSIONS_KEY, this.#recent);
		this.#refreshSnapshots();
		this.#notify();
		return true;
	}

	restore(descriptor: SessionDescriptor): boolean {
		const item = this.#archived.find(
			archived =>
				descriptor.kind === "local" &&
				archived.projectId === descriptor.projectId &&
				archived.sessionId === descriptor.sessionId,
		);
		if (!item || this.#isLive(item)) return false;
		const key = localTupleKey(item.projectId, item.sessionId);
		const nextRecent = [item, ...this.#recent.filter(entry => localTupleKey(entry.projectId, entry.sessionId) !== key)];
		const nextArchived = this.#archived.filter(entry => localTupleKey(entry.projectId, entry.sessionId) !== key);
		if (!this.#writeStored(RECENT_SESSIONS_KEY, nextRecent)) return false;
		if (!this.#writeStored(ARCHIVED_SESSIONS_KEY, nextArchived)) return false;
		this.#recent = nextRecent;
		this.#archived = nextArchived;
		this.#refreshSnapshots();
		this.#notify();
		return true;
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

	register(connection: SessionConnection, requestedSessionId?: string): () => void {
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
		let lastLocalMarker: string | undefined;
		this.#connections.set(id, connection);
		this.#connectionUnsubscribers.set(
			id,
			connection.subscribe(event => {
				if (event.type === "snapshot") {
					if (connection.descriptor.kind === "local") {
						const marker = JSON.stringify([
							connection.descriptor.projectId,
							connection.descriptor.sessionId,
							connection.descriptor.title,
						]);
						if (lastLocalMarker !== marker) {
							lastLocalMarker = marker;
							this.#rememberLocal(connection.descriptor, requestedSessionId);
							this.#refreshSnapshots();
						}
					} else this.#refreshSnapshots();
				} else if (event.type === "connection") this.#refreshSnapshots();
				else return;
				this.#notify();
			}),
		);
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
		if (!project) throw new Error("项目目录已不可用，请重新打开该项目目录。");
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
		this.register(connection, options.sessionId);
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

	#rememberLocal(descriptor: SessionDescriptor, requestedSessionId?: string): void {
		if (descriptor.kind !== "local" || !descriptor.projectId || !descriptor.sessionId) return;
		const next: RecentLocalSession = {
			projectId: descriptor.projectId,
			sessionId: descriptor.sessionId,
			title: descriptor.title,
		};
		const canonicalKey = localTupleKey(next.projectId, next.sessionId);
		const requestedKey =
			requestedSessionId && requestedSessionId !== descriptor.sessionId
				? localTupleKey(next.projectId, requestedSessionId)
				: undefined;
		const requestedIndex = requestedKey
			? this.#recent.findIndex(item => localTupleKey(item.projectId, item.sessionId) === requestedKey)
			: -1;
		const canonicalIndex = this.#recent.findIndex(item => localTupleKey(item.projectId, item.sessionId) === canonicalKey);
		if (requestedIndex >= 0 || canonicalIndex !== 0 || this.#recent[0]?.title !== next.title) {
			this.#recent = [
				next,
				...this.#recent.filter(
					(item, index) =>
						index !== requestedIndex && localTupleKey(item.projectId, item.sessionId) !== canonicalKey,
				),
			].slice(0, MAX_RECENT_SESSIONS);
			this.#writeStored(RECENT_SESSIONS_KEY, this.#recent);
		}
	}

	#readStored(key: string): RecentLocalSession[] {
		if (!this.storage) return [];
		try {
			const raw: unknown = JSON.parse(this.storage.getItem(key) ?? "[]");
			if (!Array.isArray(raw)) return [];
			const result: RecentLocalSession[] = [];
			const seen = new Set<string>();
			for (const entry of raw) {
				if (
					!isRecord(entry) ||
					typeof entry.projectId !== "string" ||
					!entry.projectId ||
					typeof entry.sessionId !== "string" ||
					!entry.sessionId ||
					typeof entry.title !== "string"
				)
					continue;
				const key = localTupleKey(entry.projectId, entry.sessionId);
				if (seen.has(key)) continue;
				seen.add(key);
				result.push({ projectId: entry.projectId, sessionId: entry.sessionId, title: entry.title });
			}
			return result;
		} catch {
			return [];
		}
	}

	#writeStored(key: string, entries: RecentLocalSession[]): boolean {
		try {
			this.storage?.setItem(key, JSON.stringify(entries));
			return true;
		} catch {
			return false;
		}
	}

	#refreshSnapshots(): void {
		this.#listSnapshot = [...this.#connections.values()].map(connection => connection.descriptor);
		this.#recentSnapshot = this.#recent
			.filter(item => !this.#isArchived(item) && !this.#isLive(item))
			.map(item => this.#asDescriptor(item));
		this.#archivedSnapshot = this.#archived.filter(item => !this.#isLive(item)).map(item => this.#asDescriptor(item));
	}

	#asDescriptor(item: RecentLocalSession): SessionDescriptor {
		return {
			id: `local:${item.projectId}:${item.sessionId}`,
			kind: "local",
			title: item.title,
			sessionId: item.sessionId,
			projectId: item.projectId,
			connected: false,
		};
	}

	#isArchived(item: RecentLocalSession): boolean {
		const key = localTupleKey(item.projectId, item.sessionId);
		return this.#archived.some(entry => localTupleKey(entry.projectId, entry.sessionId) === key);
	}

	#isLive(item: RecentLocalSession): boolean {
		const key = localTupleKey(item.projectId, item.sessionId);
		return [...this.#connections.values()].some(connection => descriptorTupleKey(connection.descriptor) === key);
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
