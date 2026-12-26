import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const bashResult = {
	output: "old-output",
	exitCode: 0,
	cancelled: false,
	truncated: false,
	totalLines: 1,
	totalBytes: 10,
	outputLines: 1,
	outputBytes: 10,
};
const isWindows = process.platform === "win32";

const findBashEntry = (entries: SessionEntry[], command: string) =>
	entries.find(
		entry => entry.type === "message" && entry.message.role === "bashExecution" && entry.message.command === command,
	);

describe("AgentSession bash session ownership", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let additionalManagers: SessionManager[];
	const sessionsDir = () => path.join(tempDir.path(), "sessions");

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-bash-session-owner-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai-codex", "test-key");
		additionalManagers = [];
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		await Promise.all(additionalManagers.map(manager => manager.close()));
		authStorage.close();
		tempDir.removeSync();
		resetSettingsForTest();
	});

	function createSession(
		sessionManager: SessionManager = SessionManager.inMemory(tempDir.path()),
		responseContent: () => string[] = () => ["Done"],
	): AgentSession {
		const model = getBundledModel("openai-codex", "gpt-6.1-sol");
		if (!model) throw new Error("Expected gpt-6.1-sol model to exist");
		const mock = createMockModel({ handler: () => ({ content: responseContent() }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
		});
		return session;
	}

	/** Creates a persisted session with one completed turn and returns its file. */
	async function createSeededSession(): Promise<string> {
		createSession(SessionManager.create(tempDir.path(), sessionsDir()));
		await session.prompt("seed prompt");
		await session.waitForIdle();
		if (!session.sessionFile) throw new Error("Expected persisted session file");
		return session.sessionFile;
	}

	/** A persisted manager a session can switch to; the mock reply's model id is not registered. */
	async function createSwitchableManager(): Promise<SessionManager> {
		const manager = SessionManager.create(tempDir.path(), sessionsDir());
		manager.appendModelChange("openai-codex/gpt-6.1-sol");
		manager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("seed reply"));
		await manager.ensureOnDisk();
		return manager;
	}

	async function openSession(sessionFile: string): Promise<SessionManager> {
		const manager = await SessionManager.open(sessionFile, sessionsDir(), undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		additionalManagers.push(manager);
		return manager;
	}

	const hasBashMessage = (command: string) =>
		session.messages.some(message => message.role === "bashExecution" && message.command === command);

	/** Runs `command` through a mocked executor that saves `raw` as minimized output after `transition`. */
	async function runMinimizedAcross(command: string, raw: string, transition: () => Promise<unknown>) {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		let artifactId: string | undefined;
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async (_command, options) => {
			started.resolve();
			await finish.promise;
			artifactId = await options?.onMinimizedSave?.(raw, { filter: "test", inputBytes: raw.length, outputBytes: 9 });
			return { ...bashResult, output: artifactId ? `[raw output: local://${artifactId}.log]` : "no artifact" };
		});
		const running = session.executeBash(command);
		await started.promise;
		await transition();
		finish.resolve();
		await running;
		return artifactId;
	}

	/** Holds a real BashRunner execution until a session transition has completed. */
	function createGatedBashExecution() {
		const started = Promise.withResolvers<void>();
		const completion = Promise.withResolvers<typeof bashResult>();
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async () => {
			started.resolve();
			return completion.promise;
		});
		return { started: started.promise, completion };
	}

	it("does not flush a pending bash result into a replacement session", async () => {
		createSession();
		let streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		const oldSessionId = session.sessionId;
		session.recordBashResult("old-session-command", bashResult);
		expect(session.hasPendingBashMessages).toBe(true);

		streaming = false;
		await session.newSession();
		expect(session.sessionId).not.toBe(oldSessionId);
		expect(session.hasPendingBashMessages).toBe(false);
		await session.prompt("new-session-prompt");
		await session.waitForIdle();

		expect(session.messages.some(message => message.role === "bashExecution")).toBe(false);
	});

	it.each([
		["a foreground command", false],
		["a command aborted after its session was replaced", true],
	])("finishes killing %s before session disposal returns", async (_label, replaceFirst) => {
		if (isWindows) return;
		createSession();
		const startedIn = session.sessionId;
		const pidFile = path.join(tempDir.path(), "child.pid");
		// Path-qualified: a bare `perl` runs the embedded shell's in-process builtin, whose `$$`
		// is the test runner itself (the `finally` below would SIGKILL it).
		const perl = $which("perl");
		if (!perl) throw new Error("external perl is required for the TERM-ignoring child");
		const running = session.executeBash(
			`trap '' TERM HUP INT; '${perl}' -e 'open my $f, ">", $ARGV[0] or die $!; print $f $$; close $f; sleep 60' '${pidFile}'`,
		);
		let pid = 0;
		try {
			for (let i = 0; i < 500 && !pid; i++) {
				if (fs.existsSync(pidFile)) pid = Number(fs.readFileSync(pidFile, "utf8"));
				if (!pid) await Bun.sleep(10);
			}
			expect(pid).toBeGreaterThan(0);
			if (replaceFirst) {
				await session.newSession();
				expect(session.sessionId).not.toBe(startedIn);
			}
			session.abortBash();
			expect((await running).cancelled).toBe(true);
			await session.dispose();
			let probeError: unknown;
			try {
				process.kill(pid, 0);
			} catch (error) {
				probeError = error;
			}
			expect(probeError).toMatchObject({ code: "ESRCH" });
		} finally {
			if (pid) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		}
	});

	it("keeps a queued bash result on the branch discarded by an empty stop", async () => {
		const sessionManager = SessionManager.inMemory(tempDir.path());
		let returnEmptyStop = true;
		createSession(sessionManager, () => (returnEmptyStop ? [] : ["Done"]));
		let streaming = false;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		let discardedAssistantTimestamp: number | undefined;
		const unsubscribe = session.agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant" && returnEmptyStop) {
				streaming = true;
				discardedAssistantTimestamp = event.message.timestamp;
				session.recordBashResult("discarded-turn-command", bashResult);
			} else if (event.type === "agent_end") {
				streaming = false;
			}
		});

		const started = await session.sendCustomMessage(
			{ customType: "ownership-test", content: "Run an accepted empty turn", display: false, attribution: "agent" },
			{ deliverAs: "nextTurn", triggerTurn: true, acceptTerminalEmptyStop: true },
		);
		unsubscribe();
		expect(started).toBe(true);
		expect(session.hasPendingBashMessages).toBe(true);
		const discardedAssistantEntry = sessionManager
			.getEntries()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.timestamp === discardedAssistantTimestamp,
			);
		if (!discardedAssistantEntry) throw new Error("Expected discarded assistant entry");

		returnEmptyStop = false;
		await session.prompt("flush queued bash result");
		await session.waitForIdle();

		expect(findBashEntry(sessionManager.getEntries(), "discarded-turn-command")?.parentId).toBe(
			discardedAssistantEntry.id,
		);
		expect(findBashEntry(sessionManager.getBranch(), "discarded-turn-command")).toBeUndefined();
	});

	it("releases the bash owner when session transition preparation fails", async () => {
		await createSeededSession();
		const { started, completion } = createGatedBashExecution();
		const oldSessionId = session.sessionId;
		const bashPromise = session.executeBash("old-session-command");
		await started;
		vi.spyOn(session.sessionManager, "flush").mockRejectedValueOnce(new Error("synthetic flush failure"));

		await expect(session.newSession()).rejects.toThrow("synthetic flush failure");
		expect(session.sessionId).toBe(oldSessionId);
		completion.resolve(bashResult);

		expect(await bashPromise).toEqual(bashResult);
		expect(hasBashMessage("old-session-command")).toBe(true);
	});

	it.each(["new", "switch", "branch"] as const)(
		"records a late bash result in its original session after %s",
		async transition => {
			const oldSessionFile = await createSeededSession();
			const oldSessionId = session.sessionId;
			const { started, completion } = createGatedBashExecution();
			const bashPromise = session.executeBash("old-session-command");
			await started;

			if (transition === "new") {
				await session.newSession();
			} else if (transition === "switch") {
				const targetManager = await createSwitchableManager();
				const targetFile = targetManager.getSessionFile()!;
				await targetManager.close();
				await session.switchSession(targetFile);
			} else {
				const userEntry = session.sessionManager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "user");
				await session.branch(userEntry!.id);
			}

			expect(session.sessionId).not.toBe(oldSessionId);
			completion.resolve(bashResult);
			await bashPromise;
			expect(hasBashMessage("old-session-command")).toBe(false);

			const oldSession = await openSession(oldSessionFile);
			const oldMessages = oldSession.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
			expect(oldMessages.slice(-3)).toMatchObject([
				{ role: "user" },
				{ role: "assistant" },
				{ role: "bashExecution", command: "old-session-command", output: "old-output" },
			]);
		},
	);

	it("starts a fresh shell when it returns to a session it left", async () => {
		const manager = await createSwitchableManager();
		const oldSessionFile = manager.getSessionFile()!;
		createSession(manager);
		const oldSessionId = session.sessionId;
		await session.executeBash(isWindows ? "set PI_LEFT_SESSION_MARK=kept" : "export PI_LEFT_SESSION_MARK=kept");

		await session.newSession();
		await session.switchSession(oldSessionFile);

		expect(session.sessionId).toBe(oldSessionId);
		const inspect = isWindows ? "echo [%PI_LEFT_SESSION_MARK%]" : 'printf "[%s]" "$PI_LEFT_SESSION_MARK"';
		expect((await session.executeBash(inspect)).output).toBe("[]");
	});

	it("stores minimized bash output with the originating session", async () => {
		const oldSessionFile = await createSeededSession();

		const artifactId = await runMinimizedAcross("large old-session command", "full old-session output", () =>
			session.newSession(),
		);

		const oldSession = await openSession(oldSessionFile);
		const artifactPath = await oldSession.getArtifactPath(artifactId!);
		expect(await Bun.file(artifactPath!).text()).toBe("full old-session output");
		expect(await session.sessionManager.getArtifactPath(artifactId!)).toBeNull();
		expect(findBashEntry(oldSession.getBranch(), "large old-session command")).toMatchObject({
			message: { output: expect.stringContaining(`local://${artifactId}.log`) },
		});
	});

	it("does not recreate a dropped session for a late bash result or artifact", async () => {
		const oldSessionFile = await createSeededSession();
		const oldArtifactsDir = oldSessionFile.slice(0, -6);
		const expectDropped = () => {
			expect(fs.existsSync(oldSessionFile)).toBe(false);
			expect(fs.existsSync(oldArtifactsDir)).toBe(false);
		};

		await runMinimizedAcross("dropped-session-command", "discarded raw output", async () => {
			await session.newSession({ drop: true });
			expectDropped();
		});

		expectDropped();
		expect(hasBashMessage("dropped-session-command")).toBe(false);
	});

	it("keeps a late bash result on the branch where it started", async () => {
		createSession(SessionManager.create(tempDir.path(), sessionsDir()));
		for (const text of ["first prompt", "second prompt"]) {
			await session.prompt(text);
			await session.waitForIdle();
		}
		const firstUserEntry = session.sessionManager
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "user");
		if (!firstUserEntry) throw new Error("Expected first user entry");
		const originalLeafId = session.sessionManager.getLeafId();

		const { started, completion } = createGatedBashExecution();
		const bashPromise = session.executeBash("old-branch-command");
		await started;
		await session.navigateTree(firstUserEntry.id);
		expect(session.sessionManager.getLeafId()).toBe(firstUserEntry.parentId);
		completion.resolve(bashResult);
		await bashPromise;

		expect(findBashEntry(session.sessionManager.getEntries(), "old-branch-command")?.parentId).toBe(originalLeafId);
		expect(session.sessionManager.getLeafId()).toBe(firstUserEntry.parentId);
		expect(hasBashMessage("old-branch-command")).toBe(false);
	});
});
