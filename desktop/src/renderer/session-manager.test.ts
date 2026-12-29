import { describe, expect, it } from "bun:test";
import type { DesktopBridge } from "../bridge";
import { RendererSessionManager } from "./session-manager";
import type {
	SessionConnection,
	SessionDescriptor,
	SessionEvent,
	SessionSnapshot,
	TranscriptMessage,
	TranscriptStore,
} from "./session";
import { TranscriptStore as SharedTranscriptStore } from "./session";

const RECENT_KEY = "omp.desktop.recent-sessions.v1";
const ARCHIVED_KEY = "omp.desktop.archived-sessions.v1";

class MemoryStorage implements Storage {
	#values = new Map<string, string>();

	get length() {
		return this.#values.size;
	}

	clear() {
		this.#values.clear();
	}

	getItem(key: string) {
		return this.#values.get(key) ?? null;
	}

	key(index: number) {
		return [...this.#values.keys()][index] ?? null;
	}

	removeItem(key: string) {
		this.#values.delete(key);
	}

	setItem(key: string, value: string) {
		this.#values.set(key, String(value));
	}
}

function manager(storage: Storage, transcript = new SharedTranscriptStore()) {
	return new RendererSessionManager(
		{ projects: { list: async () => [] } } as unknown as DesktopBridge,
		transcript,
		storage,
	);
}

function descriptor(projectId: string, sessionId: string, title = "同名会话"): SessionDescriptor {
	return {
		id: `stable-ui-id:${projectId}:${sessionId}`,
		kind: "local",
		title,
		sessionId,
		projectId,
		connected: false,
	};
}

function connection(transcript: TranscriptStore, item: SessionDescriptor) {
	const listeners = new Set<(event: SessionEvent) => void>();
	const value: SessionConnection = {
		descriptor: item,
		commands: {} as SessionConnection["commands"],
		transcript,
		getSnapshot: () => null,
		loadInitial: async () => {
			throw new Error("not used by this test");
		},
		subscribe: listener => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		close: async () => undefined,
	};
	return {
		value,
		emit(event: SessionEvent) {
			for (const listener of listeners) listener(event);
		},
	};
}

describe("RendererSessionManager local history", () => {
	it("removes older blocks without moving the visible transcript window", async () => {
		const transcript = new SharedTranscriptStore();
		const entries: TranscriptMessage[] = Array.from({ length: 250 }, (_, index): TranscriptMessage => {
			const id = "message-" + index;
			return { id, source: "remote", message: { blockId: id, kind: "user" as const, text: id }, status: "history" };
		});
		transcript.replace("remote-session", entries);
		await transcript.loadOlder("remote-session");
		const visibleBefore = transcript.getMessageIds("remote-session");
		transcript.remove("remote-session", ["message-0"]);
		expect(transcript.getMessageIds("remote-session")).toEqual(visibleBefore);
		expect(transcript.getMessage("remote-session", "message-0")).toBeUndefined();
	});

	it("clears the older-history flag when local rows shrink to the visible window", async () => {
		const transcript = new SharedTranscriptStore();
		const entries: TranscriptMessage[] = Array.from({ length: 101 }, (_, index): TranscriptMessage => {
			const id = "message-" + index;
			return { id, source: "remote", message: { blockId: id, kind: "user" as const, text: id }, status: "history" };
		});
		transcript.replace("remote-session", entries);
		expect(transcript.hasOlder("remote-session")).toBe(true);
		let notifications = 0;
		transcript.subscribeMessageIds("remote-session", () => notifications++);
		transcript.remove("remote-session", ["message-0"]);
		expect(transcript.getMessageIds("remote-session")).toHaveLength(100);
		expect(transcript.hasOlder("remote-session")).toBe(false);
		expect(notifications).toBe(1);
		await expect(transcript.loadOlder("remote-session")).resolves.toBe(false);
	});

	it("keeps v1 recent records visible, archives by project and session, and restores across restarts", () => {
		const storage = new MemoryStorage();
		storage.setItem(
			RECENT_KEY,
			JSON.stringify([
				{ projectId: "project-a", sessionId: "session-a", title: "同名会话" },
				{ projectId: "project-a", sessionId: "session-b", title: "同名会话" },
				{ projectId: "project-b", sessionId: "session-a", title: "同名会话" },
			]),
		);
		const first = manager(storage);
		const target = first.recent().find(item => item.projectId === "project-a" && item.sessionId === "session-a");
		if (!target) throw new Error("v1 recent record was not loaded");

		expect(first.archive(target)).toBe(true);
		expect(first.recent().map(item => [item.projectId, item.sessionId])).toEqual([
			["project-a", "session-b"],
			["project-b", "session-a"],
		]);
		expect(first.archived().map(item => [item.projectId, item.sessionId])).toEqual([["project-a", "session-a"]]);

		const restarted = manager(storage);
		expect(restarted.recent().map(item => [item.projectId, item.sessionId])).toEqual([
			["project-a", "session-b"],
			["project-b", "session-a"],
		]);
		const archived = restarted.archived()[0];
		if (!archived) throw new Error("archived record did not survive restart");
		expect(restarted.restore(archived)).toBe(true);
		expect(
			manager(storage)
				.recent()
				.map(item => [item.projectId, item.sessionId]),
		).toEqual([
			["project-a", "session-a"],
			["project-a", "session-b"],
			["project-b", "session-a"],
		]);
		expect(manager(storage).archived()).toEqual([]);
		expect(storage.getItem(ARCHIVED_KEY)).not.toBeNull();
	});

	it("does not show or archive a stored record while its canonical RPC session is live, and keeps the UI id stable", async () => {
		const storage = new MemoryStorage();
		storage.setItem(RECENT_KEY, JSON.stringify([{ projectId: "project-a", sessionId: "rpc-id", title: "同名会话" }]));
		const sharedTranscript = new SharedTranscriptStore();
		const sessions = manager(storage, sharedTranscript);
		const live = connection(sharedTranscript, {
			...descriptor("project-a", "rpc-id"),
			id: "stable-ui-connection-id",
			connected: true,
		});
		sessions.register(live.value);

		expect(sessions.list()[0]?.id).toBe("stable-ui-connection-id");
		expect(sessions.recent()).toEqual([]);
		expect(sessions.archive(descriptor("project-a", "rpc-id"))).toBe(false);
		expect(sessions.archived()).toEqual([]);

		await sessions.close("stable-ui-connection-id");
		expect(sessions.recent().map(item => item.sessionId)).toEqual(["rpc-id"]);
	});

	it("does not persist pending empty or generated ids before the first snapshot", async () => {
		const storage = new MemoryStorage();
		const sharedTranscript = new SharedTranscriptStore();
		const sessions = manager(storage, sharedTranscript);
		const pending = connection(sharedTranscript, descriptor("project-a", "transient-random-id"));
		sessions.register(pending.value);
		expect(sessions.recent()).toEqual([]);
		expect(storage.getItem(RECENT_KEY)).toBeNull();

		pending.emit({ type: "snapshot", snapshot: {} as SessionSnapshot });
		expect(sessions.recent()).toEqual([]);
		expect(JSON.parse(storage.getItem(RECENT_KEY) ?? "[]")).toEqual([
			{ projectId: "project-a", sessionId: "transient-random-id", title: "同名会话" },
		]);
		await sessions.close(pending.value.descriptor.id);
		expect(sessions.recent().map(item => item.sessionId)).toEqual(["transient-random-id"]);

		const emptyStorage = new MemoryStorage();
		const emptyTranscript = new SharedTranscriptStore();
		const emptySessions = manager(emptyStorage, emptyTranscript);
		const empty = connection(emptyTranscript, descriptor("project-a", ""));
		emptySessions.register(empty.value);
		expect(emptySessions.recent()).toEqual([]);
		expect(emptyStorage.getItem(RECENT_KEY)).toBeNull();
	});

	it("replaces a requested legacy row with the canonical RPC id instead of leaving a duplicate", async () => {
		const storage = new MemoryStorage();
		storage.setItem(
			RECENT_KEY,
			JSON.stringify([{ projectId: "project-a", sessionId: "legacy-id", title: "旧名称" }]),
		);
		const sharedTranscript = new SharedTranscriptStore();
		const sessions = manager(storage, sharedTranscript);
		const live = connection(sharedTranscript, descriptor("project-a", "legacy-id", "当前会话"));
		sessions.register(live.value, "legacy-id");

		live.value.descriptor.sessionId = "canonical-id";
		live.emit({ type: "snapshot", snapshot: {} as SessionSnapshot });
		expect(sessions.recent()).toEqual([]);
		expect(JSON.parse(storage.getItem(RECENT_KEY) ?? "[]")).toEqual([
			{ projectId: "project-a", sessionId: "canonical-id", title: "当前会话" },
		]);

		await sessions.close(live.value.descriptor.id);
		expect(sessions.recent().map(item => item.sessionId)).toEqual(["canonical-id"]);
	});
});
