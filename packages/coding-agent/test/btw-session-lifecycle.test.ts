import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { BtwController } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createPrefixBindingModel } from "./helpers/Ucodingagen19";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

function answer(text: string): EphemeralTurnResult {
	const assistantMessage = { ...createAssistantMessage(text), model: "claude-sonnet-4-5" };
	return { replyText: text, assistantMessage, messages: [assistantMessage] };
}

interface SideTurn {
	signal?: AbortSignal;
	resolve: (result: EphemeralTurnResult) => void;
}

describe("BTW session boundaries", () => {
	let directory: TempDir;
	let auth: AuthStorage;
	let mode: InteractiveMode;
	let session: AgentSession;
	let manager: SessionManager;
	let btw: BtwController;
	let sourceFile: string;
	let sourceId: string;
	let recordPath: string;
	let originalRecord: string;
	let turns: SideTurn[];
	let previousKeybindings: KeybindingsManager;
	let term: ModeTerminal;

	beforeAll(() => initTheme());
	beforeEach(async () => {
		resetSettingsForTest();
		// The app installs its keymap before any picker opens; picker delete runs through `app.session.delete`.
		previousKeybindings = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory());
		directory = TempDir.createSync("omp-btw-session-lifecycle-");
		await Settings.init({ inMemory: true, cwd: directory.path() });
		auth = await AuthStorage.create(path.join(directory.path(), "auth.db"));
		const registry = new ModelRegistry(auth);
		const model = createPrefixBindingModel();
		manager = SessionManager.create(directory.path(), directory.path());
		manager.appendMessage({ role: "user", content: "Source session", timestamp: Date.now() });
		await manager.ensureOnDisk();
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: registry,
			rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
		});
		// The picker runs on the shell: keys reach it through the terminal.
		term = createModeTerminal();
		await term.start();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, term.frame);
		vi.spyOn(mode, "renderInitialMessages").mockResolvedValue(undefined);
		vi.spyOn(mode, "reloadTodos").mockResolvedValue(undefined);
		vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
		vi.spyOn(mode, "showStatus").mockImplementation(() => {});
		vi.spyOn(mode, "showError").mockImplementation(() => {});
		turns = [];
		vi.spyOn(session, "runEphemeralTurn").mockImplementation(args => {
			const pending = Promise.withResolvers<EphemeralTurnResult>();
			turns.push({ signal: args.signal, resolve: pending.resolve });
			return pending.promise;
		});
		const start = BtwController.prototype.start;
		vi.spyOn(BtwController.prototype, "start").mockImplementation(function (this: BtwController, question) {
			btw = this;
			return start.call(this, question);
		});
		await mode.handleBtwCommand("Slow side question");
		sourceFile = manager.getSessionFile()!;
		sourceId = manager.getSessionId();
		const artifacts = manager.getArtifactsDir()!;
		const record = (await BtwHistoryStore.open(artifacts)).getRecords()[0]!;
		recordPath = path.join(artifacts, "btw-history", `entry-${record.id}.json`);
		originalRecord = await Bun.file(recordPath).text();
	});
	afterEach(async () => {
		for (const turn of turns) turn.resolve(answer("Cleanup"));
		// Restore only this test's deliberately corrupted/deleted checkpoint so even
		// a failing pre-fix run can drain the sticky write before fixture removal.
		if (!(await Bun.file(recordPath).exists())) await Bun.write(recordPath, originalRecord);
		vi.restoreAllMocks();
		await btw.flush();
		await btw.dispose();
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await session.dispose();
		auth.close();
		directory.removeSync();
		resetSettingsForTest();
		setKeybindings(previousKeybindings);
	});

	async function targetSession(): Promise<string> {
		const target = SessionManager.create(directory.path(), directory.path());
		target.appendMessage({ role: "user", content: "Target session", timestamp: Date.now() });
		await target.ensureOnDisk();
		const file = target.getSessionFile()!;
		await target.close();
		return file;
	}

	function notifyCompletion<Args extends unknown[], Result>(
		fn: (...args: Args) => Promise<Result>,
		done: ReturnGate,
	): (...args: Args) => Promise<Result> {
		return async (...args) => {
			try {
				const result = await fn(...args);
				done.resolve();
				return result;
			} catch (error) {
				done.reject(error);
				throw error;
			}
		};
	}

	type ReturnGate = { resolve(): void; reject(error: unknown): void };
	async function startTransition(action: "delete command" | "resume") {
		if (action === "delete command") {
			vi.spyOn(SelectorController.prototype, "showSessionSelector").mockResolvedValue(undefined);
			return { finished: mode.handleSessionDeleteCommand() };
		}
		const target = await targetSession();
		const done = Promise.withResolvers<void>();
		const resume = SelectorController.prototype.handleResumeSession;
		vi.spyOn(SelectorController.prototype, "handleResumeSession").mockImplementation(function (
			this: SelectorController,
			...args
		) {
			return notifyCompletion(resume.bind(this), done)(...args);
		});
		void mode.handleResumeSession(target);
		return { finished: done.promise };
	}

	async function sourceIntact(checkpoint = originalRecord) {
		expect(manager.getSessionId()).toBe(sourceId);
		expect(await Bun.file(sourceFile).exists()).toBe(true);
		expect(await Bun.file(recordPath).text()).toBe(checkpoint);
	}

	async function refusesWhenCorrupt(run: () => Promise<unknown>) {
		const corrupt = "{invalid checkpoint";
		await Bun.write(recordPath, corrupt);
		try {
			await expect(run()).rejects.toThrow("BTW history could not be saved");
			await sourceIntact(corrupt);
		} finally {
			await Bun.write(recordPath, originalRecord);
		}
	}

	async function settleTurn(index: number, text: string) {
		turns[index]!.resolve(answer(text));
		await Promise.resolve();
		await btw.flush();
	}

	async function expectNewSideTurn() {
		const question = "Side question in the destination";
		await mode.handleBtwCommand(question);
		expect(turns).toHaveLength(2);
		await settleTurn(1, "Destination answer");
		const history = await BtwHistoryStore.open(manager.getArtifactsDir() ?? undefined);
		expect(history.getRecords().find(record => record.question === question)?.answer).toBe("Destination answer");
	}

	it.each(["delete command", "resume"] as const)(
		"%s waits for cancelled BTW persistence before changing the source session",
		async action => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const upsert = BtwHistoryStore.prototype.upsert;
			vi.spyOn(BtwHistoryStore.prototype, "upsert").mockImplementationOnce(async function (
				this: BtwHistoryStore,
				record,
			) {
				entered.resolve();
				await release.promise;
				await upsert.call(this, record);
			});
			try {
				const { finished } = await startTransition(action);
				await entered.promise;
				expect(turns[0]!.signal?.aborted).toBe(true);
				await sourceIntact();
				release.resolve();
				await finished;
				expect(manager.getSessionId()).not.toBe(sourceId);
				await settleTurn(0, "Late answer must not resurrect deleted history");
				if (action === "resume") {
					expect((await Bun.file(recordPath).json()).status).toBe("cancelled");
				} else {
					expect(await Bun.file(sourceFile).exists()).toBe(false);
					expect(await Bun.file(recordPath).exists()).toBe(false);
				}
				await expectNewSideTurn();
			} finally {
				release.resolve();
			}
		},
	);

	it.each(["delete", "resume"] as const)("keeps the source intact when BTW persistence blocks %s", async action => {
		const target = action === "resume" ? await targetSession() : undefined;
		await refusesWhenCorrupt(() =>
			action === "delete" ? mode.handleSessionDeleteCommand() : mode.handleResumeSession(target!),
		);
	});

	it("leaves BTW running when the delete confirmation is declined", async () => {
		vi.spyOn(mode, "showHookConfirm").mockResolvedValue(false);
		await mode.handleSessionDeleteCommand();
		expect(manager.getSessionId()).toBe(sourceId);
		expect(turns[0]!.signal?.aborted).toBe(false);
		expect(await Bun.file(recordPath).text()).toBe(originalRecord);
	});
});
