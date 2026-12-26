import { afterEach, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSessionConfig } from "../src/session/agent-session-types";
import { useSessionHarness } from "./helpers/agent-session-8";

describe("AgentSession concurrent disposal", () => {
	const harness = useSessionHarness();
	const model = createMockModel({ provider: "openai", id: "dispose-test" }).model;
	const createSession = (config: Partial<AgentSessionConfig> = {}) =>
		harness.create({ model, config: { agentId: "Main", ...config } }).session;

	afterEach(() => {
		vi.useRealTimers();
		AsyncJobManager.resetForTests();
	});

	it.each([
		["tags an owner's jobs with the shutdown reason before disposing the manager", false],
		["propagates a generic cancellation for a subagent dispose so nested children stay terminal", true],
	])("%s", async (_, subagent) => {
		// A main session pre-cancels its owned manager's jobs with the shutdown reason so subagent jobs park
		// (regression: they were tombstoned). A subagent inherits the shared manager; its dispose (e.g. a hard
		// kill) must cancel generically, or nested children would be rediscovered as parked instead of terminal.
		const manager = new AsyncJobManager({ maxRunningJobs: 1 });
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<unknown>();
		manager.register(
			"task",
			"child",
			async ({ signal }) => {
				signal.addEventListener("abort", () => aborted.resolve(signal.reason), { once: true });
				started.resolve();
				await aborted.promise;
				return "stopped";
			},
			{ ownerId: subagent ? "Sub" : "Main", agentId: "Child" },
		);
		const session = createSession(
			subagent ? { agentId: "Sub", asyncJobManager: manager } : { ownedAsyncJobManager: manager },
		);

		await started.promise;
		await session.dispose();

		const reason = await aborted.promise;
		expect(reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON).toBe(!subagent);
		if (subagent) expect(reason).toBeInstanceOf(DOMException);
		await manager.dispose({ timeoutMs: 1_000 });
	});

	it("stops the active memory backend before closing session storage", async () => {
		const order: string[] = [];
		const session = createSession();
		const backend: MemoryBackend = {
			id: "local",
			async start() {},
			async stop() {
				order.push("memory:stop");
			},
			async buildDeveloperInstructions() {
				return undefined;
			},
			async clear() {},
		};
		await session.startMemoryBackend(async () => backend);
		vi.spyOn(session.sessionManager, "close").mockImplementation(async () => {
			order.push("session:close");
		});

		await session.dispose();

		expect(order).toEqual(["memory:stop", "session:close"]);
	});

	it("bounds post-prompt work that ignores abort", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const session = createSession();
		session.trackPostPromptTaskForTests(Promise.withResolvers<void>().promise);

		const dispose = session.dispose();
		for (let i = 0; i < 3; i++) await Promise.resolve();
		vi.advanceTimersByTime(5_000);
		await dispose;

		expect(warn).toHaveBeenCalledWith(
			"Post-prompt tasks still draining at dispose deadline",
			expect.objectContaining({ error: "Error: Timed out draining post-prompt tasks during dispose" }),
		);
	});

	it("clears the owned async manager when its dispose rejects", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const owned = new AsyncJobManager({ maxRunningJobs: 1, retentionMs: 1_000, onJobComplete: () => {} });
		vi.spyOn(owned, "dispose").mockRejectedValue(new Error("async dispose failed"));
		AsyncJobManager.setInstance(owned);

		await createSession({ ownedAsyncJobManager: owned }).dispose();

		expect(AsyncJobManager.instance()).toBeUndefined();
		expect(warn).toHaveBeenCalledWith("Session dispose subsystem failed during parallel teardown", {
			error: "Error: async dispose failed",
		});
	});
});
