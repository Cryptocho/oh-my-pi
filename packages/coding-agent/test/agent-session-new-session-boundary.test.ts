import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg } from "./utilities";

const cleanup: Array<() => Promise<void>> = [];
let sharedDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

/** A hook that parks until opened; `pass` is the hook body. All gates are opened after each test. */
interface Gate {
	reached: Promise<void>;
	pass(): Promise<void>;
	open(): void;
}
const gates: Gate[] = [];
function gate(): Gate {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const created: Gate = {
		reached: reached.promise,
		pass: async () => {
			reached.resolve();
			await release.promise;
		},
		open: () => release.resolve(),
	};
	gates.push(created);
	return created;
}

/** Session on a fresh on-disk session dir. */
async function createHarness(): Promise<{ agent: Agent; session: AgentSession; sessionManager: SessionManager }> {
	const tempDir = TempDir.createSync("pi-new-session-boundary-");
	const cwd = tempDir.path();
	const sessionManager = SessionManager.create(cwd, path.join(cwd, "sessions"));
	const agent = new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated(),
		modelRegistry,
	});
	cleanup.push(async () => {
		await session.dispose();
		tempDir.removeSync();
	});
	return { agent, session, sessionManager };
}

/**
 * Asserts the session stays transitioning (and readiness pending) while `held` is parked, then opens it
 * and returns the operation's result once readiness is released.
 */
async function expectHeldUntilOpened<T>(
	session: AgentSession,
	held: Gate,
	operation: Promise<T>,
	whileHeld?: () => void,
): Promise<T> {
	await held.reached;
	whileHeld?.();
	expect(session.isSessionTransitioning).toBe(true);
	let ready = false;
	const waiting = session.waitForSessionTransition().then(() => {
		ready = true;
	});
	await Promise.resolve();
	expect(ready).toBe(false);
	held.open();
	const result = await operation;
	await waiting;
	expect(session.isSessionTransitioning).toBe(false);
	return result;
}

describe("AgentSession.newSession boundary", () => {
	beforeAll(async () => {
		sharedDir = TempDir.createSync("pi-new-session-boundary-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});
	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});
	afterEach(async () => {
		for (const parked of gates.splice(0)) parked.open();
		for (const run of cleanup.splice(0).reverse()) await run();
	});

	it("retargets routing identity to the new session", async () => {
		const { session, sessionManager } = await createHarness();
		const previousSessionId = session.sessionId;

		expect(await session.newSession()).toBe(true);

		expect(session.sessionId).not.toBe(previousSessionId);
		expect(session.sessionId).toBe(sessionManager.getSessionId());
	});

	it("keeps the /delete successor lazy so quitting leaves no empty session", async () => {
		const { session, sessionManager } = await createHarness();
		await sessionManager.ensureOnDisk();
		const droppedSessionFile = sessionManager.getSessionFile()!;
		expect(fs.existsSync(droppedSessionFile)).toBe(true);

		expect(await session.newSession({ drop: true })).toBe(true);

		expect(fs.existsSync(droppedSessionFile)).toBe(false);
		const successorSessionFile = sessionManager.getSessionFile();
		expect(successorSessionFile).toBeDefined();
		expect(successorSessionFile).not.toBe(droppedSessionFile);
		expect(sessionManager.isSessionOnDisk()).toBe(false);
		expect(fs.existsSync(successorSessionFile!)).toBe(false);

		// A zero-turn quit must not materialize the successor either.
		await session.dispose();
		expect(fs.existsSync(successorSessionFile!)).toBe(false);
	});

	it("waits through full switch rollback before exposing the restored session", async () => {
		const { session, sessionManager, agent } = await createHarness();
		const target = await createHarness();
		sessionManager.appendMessage({ role: "user", content: "source", timestamp: 1 });
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const originalId = sessionManager.getSessionId();
		target.sessionManager.appendMessage({ role: "user", content: "target", timestamp: 2 });
		await target.sessionManager.ensureOnDisk();
		await target.sessionManager.flush();
		const targetFile = target.sessionManager.getSessionFile();
		if (!targetFile) throw new Error("Expected persisted target session");
		const adoption = gate();
		const rollback = gate();
		session.setSessionSwitchReconciler(rollback.pass);
		let firstCwdChange = true;
		const failure = new Error("settings adoption failed");
		const operation = session.switchSession(targetFile, {
			onCwdChange: async () => {
				if (!firstCwdChange) return true;
				firstCwdChange = false;
				await adoption.pass();
				throw failure;
			},
		});

		await adoption.reached;
		expect(sessionManager.getSessionId()).toBe(target.sessionManager.getSessionId());
		expect(session.isSessionTransitioning).toBe(true);
		adoption.open();
		const outcome = await expectHeldUntilOpened(
			session,
			rollback,
			operation.catch((error: unknown) => error),
			() => {
				expect(sessionManager.getSessionId()).toBe(originalId);
			},
		);
		expect(outcome).toBe(failure);
		expect(session.messages).toEqual([{ role: "user", content: "source", timestamp: 1 }]);
	});

	it("keeps the outer transition pending after an awaited reset finishes inside its hook", async () => {
		const hook = gate();
		const { session } = await createHarness();
		session.setSessionSwitchReconciler(async () => {
			await session.resetSessionContext();
			await hook.pass();
		});
		await expectHeldUntilOpened(session, hook, session.newSession());
	});

	it("keeps an in-place reset unavailable until system-prompt refresh finishes", async () => {
		const { session, sessionManager, agent } = await createHarness();
		sessionManager.appendMessage({ role: "user", content: "discard", timestamp: 1 });
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const originalId = sessionManager.getSessionId();
		const refresh = gate();
		spyOn(session, "proposeHeadRefresh").mockImplementation(refresh.pass);

		expect(await expectHeldUntilOpened(session, refresh, session.resetSessionContext())).toEqual({ droppedCount: 1 });
		expect(sessionManager.getSessionId()).toBe(originalId);
		expect(session.messages).toEqual([]);
	});

	/** Event types the session forwards for one agent message, i.e. whether it still listens to its agent. */
	async function forwardedEvents(agent: Agent, session: AgentSession, text: string): Promise<string[]> {
		const observed: string[] = [];
		const unsubscribe = session.subscribe(event => observed.push(event.type));
		try {
			agent.emitExternalEvent({ type: "message_end", message: assistantMsg(text) });
			await session.settleInFlightMessagePersistence();
		} finally {
			unsubscribe();
		}
		return observed;
	}

	it("reports a failure after the commit and still answers in the new session", async () => {
		const { agent, session, sessionManager } = await createHarness();
		const previousSessionId = sessionManager.getSessionId();
		const reload = spyOn(session.scheduledPrompts, "reload").mockImplementationOnce(() => {
			throw new Error("scheduled prompts reload failed");
		});
		try {
			await expect(session.newSession()).rejects.toThrow("scheduled prompts reload failed");
		} finally {
			reload.mockRestore();
		}
		expect(sessionManager.getSessionId()).not.toBe(previousSessionId);
		expect(await forwardedEvents(agent, session, "after late failure")).toContain("message_end");
	});

	it("does not reattach agent subscriptions when dispose finishes while newSession awaits mode reconciliation", async () => {
		const reconcile = gate();
		const { agent, session } = await createHarness();
		session.setSessionSwitchReconciler(reconcile.pass);

		const starting = session.newSession();
		await reconcile.reached;
		await session.dispose();
		reconcile.open();
		await starting;

		expect(await forwardedEvents(agent, session, "after dispose")).toEqual([]);
	});

	it("preserves a nested transition's agent disconnect when an outer newSession unwinds", async () => {
		const childDisconnected = gate();
		const target: { file?: string } = {};
		let childSwitch: Promise<boolean> | undefined;
		const { agent, session, sessionManager } = await createHarness();
		session.setSessionSwitchReconciler(async () => {
			if (childSwitch || !target.file) return;
			// An unawaited nested transition can reach #disconnectFromAgent() while the outer hook unwinds.
			childSwitch = session.switchSession(target.file);
			await childDisconnected.reached;
		});
		const cwd = sessionManager.getCwd();
		const targetManager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		await targetManager.ensureOnDisk();
		target.file = targetManager.getSessionFile();
		await targetManager.close();
		if (!target.file) throw new Error("Expected persisted target session");
		session.setSessionBeforeSwitchReconciler(childDisconnected.pass);

		expect(await session.newSession()).toBe(true);
		expect(childSwitch).toBeDefined();

		try {
			expect(await forwardedEvents(agent, session, "while child disconnected")).toEqual([]);
		} finally {
			childDisconnected.open();
		}
		expect(await childSwitch!).toBe(true);
	});
});
