import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createMemoryRuntimeContext, resolveMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as memories from "@oh-my-pi/pi-coding-agent/memories";
import * as memoryEditor from "@oh-my-pi/pi-coding-agent/memories/editor";
import { enqueueMemoryChange } from "@oh-my-pi/pi-coding-agent/memories/queue";
import { COMPACT_MEMORY_DOCUMENT_CHARS, memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories/documents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("resolveMemoryBackend", () => {
	beforeEach(() => {
		resetSettingsForTest();
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it("resolves only the local and off backend selections", async () => {
		const local = Settings.isolated({ "memory.backend": "local" });
		const off = Settings.isolated({ "memory.backend": "off" });
		expect((await resolveMemoryBackend(local)).id).toBe("local");
		expect((await resolveMemoryBackend(off)).id).toBe("off");
	});

	it("maps the legacy memories.enabled flag to local or off", async () => {
		const enabled = Settings.isolated({ "memories.enabled": true });
		const disabled = Settings.isolated({ "memories.enabled": false });
		expect((await resolveMemoryBackend(enabled)).id).toBe("local");
		expect((await resolveMemoryBackend(disabled)).id).toBe("off");
	});

	it("exposes inactive status when no session is available", async () => {
		const memory = createMemoryRuntimeContext({ agentDir: "/tmp/agent", cwd: "/tmp/project" });

		await expect(memory.status()).resolves.toMatchObject({
			backend: "off",
			active: false,
			writable: false,
			searchable: false,
		});
	});

	it("reports local backend runtime status as writable (lessons) without structured search", async () => {
		const settings = Settings.isolated({ "memory.backend": "local" });
		const memory = createMemoryRuntimeContext({
			agentDir: "/tmp/agent",
			cwd: "/tmp/project",
			session: { settings } as never,
		});

		await expect(memory.status()).resolves.toMatchObject({
			backend: "local",
			active: true,
			writable: true,
			searchable: false,
		});
		await expect(memory.search("project preference")).resolves.toMatchObject({
			backend: "local",
			count: 0,
		});
	});

	it("captures a save's named global scope before asynchronous backend resolution", async () => {
		const settings = Settings.isolated({ "memory.backend": "local" });
		let activeMemory: string | undefined = "whale";
		const session = {
			settings,
			get promptPresetMemory() {
				return activeMemory;
			},
		};
		const save = spyOn(localBackend, "save").mockResolvedValue({
			backend: "local",
			stored: 0,
			queued: true,
		});
		try {
			const memory = createMemoryRuntimeContext({
				agentDir: "/tmp/agent",
				cwd: "/tmp/project",
				session: session as never,
			});
			const pending = memory.save({ content: "preserve its scope", scope: "global" });
			activeMemory = "review";
			await pending;

			expect(save).toHaveBeenCalledWith(expect.objectContaining({ promptPresetMemory: "whale" }), {
				content: "preserve its scope",
				scope: "global",
			});
		} finally {
			save.mockRestore();
		}
	});

	it("starts a scope-bound queue on each preset switch and stops every runner on disposal", () => {
		let memoryName: string | undefined = "whale";
		let listener: ((event: AgentSessionEvent) => void) | undefined;
		const started: Array<string | undefined> = [];
		const stopped: Array<string | undefined> = [];
		const session = {
			get promptPresetMemory() {
				return memoryName;
			},
			isDisposed: false,
			sessionId: "memory-scope-test",
			sessionManager: { getCwd: () => "/tmp/project" },
			subscribe: (next: (event: AgentSessionEvent) => void) => {
				listener = next;
				return () => {
					listener = undefined;
				};
			},
		} as unknown as AgentSession;
		const start = spyOn(memories, "startMemoryStartupTask").mockImplementation(options => {
			started.push(options.memoryName);
			return () => {
				stopped.push(options.memoryName);
			};
		});
		try {
			localBackend.start({
				session,
				settings: Settings.isolated({ "memory.backend": "local" }),
				modelRegistry: {} as never,
				agentDir: "/tmp/agent",
				taskDepth: 0,
			});
			memoryName = "review";
			listener?.({ type: "prompt_preset_changed", preset: "review" });
			expect(started).toEqual(["whale", "review"]);

			localBackend.stop?.(session);
			expect(stopped).toEqual(["whale", "review"]);
		} finally {
			localBackend.stop?.(session);
			start.mockRestore();
		}
	});

	it("starts a cold subagent runner for its named global queue without processing project memory", async () => {
		const temp = TempDir.createSync("cold-subagent-memory-queue-");
		const agentDir = temp.join("agent");
		const cwd = temp.join("project");
		const registry = AgentRegistry.global();
		const parentId = "cold-memory-parent-test";
		const childId = "cold-memory-child-test";
		const whalePath = memoryDocumentPath(agentDir, cwd, "global", "whale");
		const editedChanges: string[][] = [];
		const parent = { promptPresetMemory: undefined } as AgentSessionHandle;
		const session = {
			promptPresetMemory: "whale",
			isDisposed: false,
			sessionId: childId,
			getAgentId: () => childId,
			sessionManager: { getCwd: () => cwd },
			subscribe: () => () => {},
		} as unknown as AgentSession;
		registry.register({
			id: parentId,
			displayName: "Default parent",
			kind: "main",
			session: parent,
			sessionFile: null,
		});
		registry.register({
			id: childId,
			displayName: "Cold whale child",
			kind: "sub",
			parentId,
			session,
			sessionFile: null,
		});
		const createEditor = spyOn(memoryEditor, "createMemoryEditor").mockReturnValue(
			async (_scope, _current, changes, _signal, memoryName) => {
				editedChanges.push(changes.map(change => change.memory));
				return `${memoryName ?? "default"}:${changes.map(change => change.memory).join(",")}`;
			},
		);
		try {
			await Bun.write(whalePath, "x".repeat(COMPACT_MEMORY_DOCUMENT_CHARS + 1));
			localBackend.start({
				session,
				settings: Settings.isolated({ "memory.backend": "local" }),
				modelRegistry: {} as never,
				agentDir,
				taskDepth: 1,
			});
			enqueueMemoryChange(agentDir, cwd, "global", { memory: "cold child lesson" }, "whale");
			enqueueMemoryChange(agentDir, cwd, "project", { memory: "project lesson" });

			const deadline = Date.now() + 3_000;
			while ((await Bun.file(whalePath).text()) !== "whale:cold child lesson" && Date.now() < deadline) {
				await Bun.sleep(10);
			}
			expect(await Bun.file(whalePath).text()).toBe("whale:cold child lesson");
			expect(editedChanges).toEqual([["cold child lesson"]]);
			expect(await Bun.file(memoryDocumentPath(agentDir, cwd, "project")).exists()).toBe(false);
		} finally {
			localBackend.stop?.(session);
			createEditor.mockRestore();
			registry.unregister(childId);
			registry.unregister(parentId);
			temp.removeSync();
		}
	});

	it("does not start an idle child runner when its parent already owns the same memory scope", () => {
		const registry = AgentRegistry.global();
		const parentId = "memory-scope-parent-test";
		const childId = "memory-scope-child-test";
		const parent = { promptPresetMemory: "whale" } as AgentSession;
		const child = {
			promptPresetMemory: "whale",
			isDisposed: false,
			sessionId: childId,
			getAgentId: () => childId,
			sessionManager: { getCwd: () => "/tmp/project" },
			subscribe: () => () => {},
		} as unknown as AgentSession;
		registry.register({
			id: parentId,
			displayName: "Parent",
			kind: "main",
			session: parent as AgentSessionHandle,
			sessionFile: null,
		});
		registry.register({
			id: childId,
			displayName: "Child",
			kind: "sub",
			parentId,
			session: child,
			sessionFile: null,
		});
		const createEditor = spyOn(memoryEditor, "createMemoryEditor");
		try {
			localBackend.start({
				session: child,
				settings: Settings.isolated({ "memory.backend": "local" }),
				modelRegistry: {} as never,
				agentDir: "/tmp/agent",
				taskDepth: 1,
			});
			expect(createEditor).not.toHaveBeenCalled();
		} finally {
			localBackend.stop?.(child);
			createEditor.mockRestore();
			registry.unregister(childId);
			registry.unregister(parentId);
		}
	});
});
