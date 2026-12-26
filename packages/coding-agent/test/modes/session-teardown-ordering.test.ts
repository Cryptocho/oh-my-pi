import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import type { Extension, ExtensionContext } from "../../src/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { RemoteDesktopRuntime } from "@oh-my-pi/pi-coding-agent/remote/runtime";
import { createRemoteDesktopHost } from "@oh-my-pi/pi-coding-agent/remote/session-host";
import type { RemoteActionAuthorization, RemoteActor } from "@oh-my-pi/pi-coding-agent/remote/protocol";
import { executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { nativeShell } from "../helpers/native-shell";
import { createModeHarness, type ModeHarness } from "../helpers/tcodingagen19";
import { useControllerEnv } from "../helpers/ucodingagen14";
import { withBuiltinRunner } from "../../src/session/agent-session-internal";
import type { AgentSessionConfig } from "../../src/session/agent-session-types";

useControllerEnv();

beforeAll(() => initTheme());
beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

async function createModeWithBuiltinHandlers(
	handlers: Extension["handlers"],
	model?: Model<Api>,
): Promise<ModeHarness> {
	const runtime = new ExtensionRuntime();
	const h = await createModeHarness({
		...(model ? { model } : {}),
		startTerminal: true,
		session: ({ dir, modelRegistry, sessionManager }) =>
			withBuiltinRunner(
				{
					settings: Settings.isolated({ "startup.quiet": true }),
				} as AgentSessionConfig,
				new ExtensionRunner(
					[
						{
							path: dir,
							resolvedPath: dir,
							handlers,
							tools: new Map(),
							fileWriteFallbackHandlers: [],
							fileDeleteFallbackHandlers: [],
							composerShapes: new Map(),
							commands: new Map(),
							flags: new Map(),
							shortcuts: new Map(),
						},
					],
					runtime,
					dir,
					sessionManager,
					modelRegistry,
				),
			),
	});
	await h.mode.init({ suppressWelcomeIntro: true });
	return h;
}

describe("session teardown ordering", () => {
	it("clears terminal progress, OSC 7501 status, and background compaction on session replacement", async () => {
		const h = await createModeHarness();
		try {
			const setTerminalProgressSpy = spyOn(h.mode, "setTerminalProgress");
			const setRunStatusSpy = spyOn(runStatus, "setRunStatus");
			const prevTermProgram = Bun.env.TERM_PROGRAM;
			Bun.env.TERM_PROGRAM = "tern";
			try {
				Object.defineProperty(h.session, "isRunActive", { configurable: true, value: true });
				h.mode.eventController.reconcileTerminalProgress();
				expect(setTerminalProgressSpy).toHaveBeenCalledWith(true);
			} finally {
				if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
				else Bun.env.TERM_PROGRAM = prevTermProgram;
			}
			h.mode.hud.status.background.run.set({ label: "Compacting", startedAt: Date.now() });

			h.mode.clearTransientSessionUi({ sessionReplaced: true });

			expect(setTerminalProgressSpy).toHaveBeenLastCalledWith(false);
			expect(setRunStatusSpy).toHaveBeenLastCalledWith({ state: "idle" });
			expect(h.mode.hud.status.background.run()).toBeUndefined();
		} finally {
			await h.dispose();
		}
	});

	it("preserves a focused running subagent's terminal progress and run status on non-replacement clearTransientSessionUi", async () => {
		const h = await createModeHarness();
		try {
			const setTerminalProgressSpy = spyOn(h.mode, "setTerminalProgress");
			const setRunStatusSpy = spyOn(runStatus, "setRunStatus");
			const subagentView = {
				isStreaming: true,
				isCompacting: false,
				runStartedAt: Date.now(),
				messages: [],
			} as unknown as typeof h.mode.viewSession;
			Object.defineProperty(h.mode, "viewSession", { configurable: true, get: () => subagentView });

			const prevTermProgram = Bun.env.TERM_PROGRAM;
			Bun.env.TERM_PROGRAM = "tern";
			try {
				h.mode.eventController.retargetView(subagentView, true);
				expect(setTerminalProgressSpy).toHaveBeenCalledWith(true);
			} finally {
				if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
				else Bun.env.TERM_PROGRAM = prevTermProgram;
			}

			setTerminalProgressSpy.mockClear();
			setRunStatusSpy.mockClear();

			h.mode.clearTransientSessionUi();

			expect(setRunStatusSpy).not.toHaveBeenCalledWith({ state: "idle" });
			expect(setTerminalProgressSpy).not.toHaveBeenCalledWith(false);
		} finally {
			await h.dispose();
		}
	});

	it("accepted /new drops outgoing built-in terminal input listeners and widgets while preserving session_switch-registered ones", async () => {
		const oldSeen: string[] = [];
		const newSeen: string[] = [];
		const handlers: Extension["handlers"] = new Map([
			[
				"session_start",
				[
					async (...args: unknown[]) => {
						const ctx = args[1] as ExtensionContext;
						ctx.ui.setWidget("stale", ["stale-line"]);
						ctx.ui.setWidget("replaced", ["old-replaced"]);
						ctx.ui.onTerminalInput(data => {
							oldSeen.push(data);
							return undefined;
						});
					},
				],
			],
			[
				"session_switch",
				[
					async (...args: unknown[]) => {
						const ctx = args[1] as ExtensionContext;
						ctx.ui.setWidget("replaced", ["new-replaced"]);
						ctx.ui.setWidget("fresh", ["fresh-line"]);
						ctx.ui.onTerminalInput(data => {
							newSeen.push(data);
							return undefined;
						});
					},
				],
			],
		]);
		const h = await createModeWithBuiltinHandlers(handlers);
		try {
			h.term.type("a");
			expect(oldSeen).toEqual(["a"]);
			expect(h.mode.hud.widgets.above().map(entry => entry.key)).toEqual(["stale", "replaced"]);

			await h.mode.handleClearCommand();

			const widgets = h.mode.hud.widgets.above();
			expect(widgets.map(entry => [entry.key, entry.content])).toEqual([
				["replaced", ["new-replaced"]],
				["fresh", ["fresh-line"]],
			]);

			oldSeen.length = 0;
			newSeen.length = 0;
			h.term.type("b");
			expect(oldSeen).toEqual([]);
			expect(newSeen).toEqual(["b"]);
		} finally {
			await h.dispose();
		}
	});

	it("reports the exact session id committed through the normal /new TUI flow", async () => {
		const h = await createModeHarness({ model: createMockModel({ provider: "openai", id: "gpt-test" }) });
		const previousSessionId = h.session.sessionManager.getSessionId();
		let createdSessionId: string | undefined;
		try {
			await h.mode.handleNewCommand(sessionId => {
				createdSessionId = sessionId;
			});
			expect(createdSessionId).toBe(h.session.sessionManager.getSessionId());
			expect(createdSessionId).not.toBe(previousSessionId);
		} finally {
			await h.dispose();
		}
	});

	it("rechecks remote new-session authorization after the session flush await", async () => {
		const enteredFlush = Promise.withResolvers<void>();
		const releaseFlush = Promise.withResolvers<void>();
		const handlers: Extension["handlers"] = new Map();
		const h = await createModeWithBuiltinHandlers(handlers, createMockModel({ provider: "openai", id: "gpt-test" }));
		const previousSessionId = h.session.sessionManager.getSessionId();
		const flush = h.session.sessionManager.flush.bind(h.session.sessionManager);
		let waitForFlush = true;
		spyOn(h.session.sessionManager, "flush").mockImplementation(async () => {
			if (waitForFlush) {
				waitForFlush = false;
				enteredFlush.resolve();
				await releaseFlush.promise;
			}
			await flush();
		});
		let authorized = true;
		const actor: RemoteActor = {
			connectionId: "remote-connection",
			identityId: "remote-identity",
			deviceId: "remote-device",
			name: "Remote device",
		};
		const authorization: RemoteActionAuthorization = {
			isAuthorized: () => authorized,
			onRevoke: () => () => {},
		};
		const host = createRemoteDesktopHost(h.session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		try {
			const pending = host.createSession(actor, authorization);
			await enteredFlush.promise;
			authorized = false;
			releaseFlush.resolve();
			expect(await pending).toBeUndefined();

			expect(h.session.sessionManager.getSessionId()).toBe(previousSessionId);
			await h.mode.handleNewCommand();
			expect(h.session.sessionManager.getSessionId()).not.toBe(previousSessionId);
		} finally {
			releaseFlush.resolve();
			await h.dispose();
		}
	});

	it("/remote setup masks the activation code before it reaches the activation request", async () => {
		const h = await createModeHarness({ model: createMockModel({ provider: "openai", id: "gpt-test" }) });
		const agentDir = vi.spyOn(h.mode.settings, "getAgentDir").mockReturnValue(h.dir);
		try {
			await using ui = await nativeShell(h.mode.shell);
			const addressPrompt = Promise.withResolvers<void>();
			const fallbackPrompt = Promise.withResolvers<void>();
			const activationPrompt = Promise.withResolvers<boolean>();
			const namePrompt = Promise.withResolvers<void>();
			const labelPrompt = Promise.withResolvers<void>();
			const showHookInput = h.mode.showHookInput.bind(h.mode);
			const showHookConfirm = h.mode.showHookConfirm.bind(h.mode);
			let inputOpen = false;
			const inputSpy = vi.spyOn(h.mode, "showHookInput").mockImplementation((title, placeholder, options, extra) => {
				const result = showHookInput(title, placeholder, options, extra);
				inputOpen = true;
				if (title === "Remote 服务器 IP 地址") addressPrompt.resolve();
				if (title === "激活码") activationPrompt.resolve(options?.secret === true);
				if (title === "此身份的用户名") namePrompt.resolve();
				if (title === "这台电脑的名称") labelPrompt.resolve();
				return result;
			});
			const confirmSpy = vi.spyOn(h.mode, "showHookConfirm").mockImplementation((title, message, options, extra) => {
				const result = showHookConfirm(title, message, options, extra);
				if (title === "平台安全存储不可用") fallbackPrompt.resolve();
				return result;
			});
			const runtimeSetup = vi.spyOn(RemoteDesktopRuntime.prototype, "setup").mockImplementation(async options => {
				await options.requestName?.();
				return { credentialStorage: "file" };
			});
			const showStatus = vi.spyOn(h.mode, "showStatus");
			const setup = executeBuiltinSlashCommand("/remote setup", { ctx: h.mode, draftDetached: true });
			try {
				await addressPrompt.promise;
				ui.type("127.0.0.1");
				ui.type("\r");
				inputOpen = false;
				await fallbackPrompt.promise;
				expect(confirmSpy).toHaveBeenCalledWith(
					"平台安全存储不可用",
					expect.stringContaining(path.join(h.mode.settings.getAgentDir(), "remote", "desktop.json")),
					undefined,
					{ kind: "permission" },
				);
				ui.type("\r");
				expect(await activationPrompt.promise).toBe(true);
				const code = "01234567890123456789012345678901";
				ui.type(code);
				expect(ui.node("input").p.text).toBe("•".repeat(code.length));
				expect(JSON.stringify(ui.tree("dock"))).not.toContain(code);
				ui.type("\r");
				inputOpen = false;
				await labelPrompt.promise;
				ui.type("Test desktop");
				ui.type("\r");
				inputOpen = false;
				await namePrompt.promise;
				ui.type("Test owner");
				ui.type("\r");
				inputOpen = false;
				await setup;
				expect(runtimeSetup).toHaveBeenCalledWith(
					expect.objectContaining({
						address: "127.0.0.1",
						code,
						label: "Test desktop",
						allowFileFallback: true,
						requestName: expect.any(Function),
					}),
				);
				expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("电脑尚未完成手机确认"), { key: "remote" });
				expect(showStatus).toHaveBeenCalledWith(
					expect.stringContaining(
						`Remote 设备凭证已保存到权限受限的本地文件（明文）：${path.join(h.mode.settings.getAgentDir(), "remote", "desktop.json")}`,
					),
					{ key: "remote-credential" },
				);
			} finally {
				if (inputOpen) ui.type("\x1b[27u");
				await setup.catch(() => {});
				inputSpy.mockRestore();
				confirmSpy.mockRestore();
				runtimeSetup.mockRestore();
				showStatus.mockRestore();
				agentDir.mockRestore();
			}
		} finally {
			await h.dispose();
		}
	});

	it("/remote pair displays an eight-digit code as a string, preserving leading zeroes", async () => {
		const h = await createModeHarness({ model: createMockModel({ provider: "openai", id: "gpt-test" }) });
		const pairBegin = vi
			.spyOn(RemoteDesktopRuntime.prototype, "beginPairing")
			.mockResolvedValue({ code: "00123456", expiresAt: Date.now() + 60_000 });
		const showStatus = vi.spyOn(h.mode, "showStatus");
		try {
			await h.mode.handleRemoteCommand("pair");
			expect(pairBegin).toHaveBeenCalledTimes(1);
			expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("00123456"), { key: "remote-pair" });
		} finally {
			pairBegin.mockRestore();
			showStatus.mockRestore();
			await h.dispose();
		}
	});

	it("cancelled /new preserves outgoing widgets, terminal input listeners, and working row", async () => {
		const oldSeen: string[] = [];
		const handlers: Extension["handlers"] = new Map([
			[
				"session_start",
				[
					async (...args: unknown[]) => {
						const ctx = args[1] as ExtensionContext;
						ctx.ui.setWidget("keep-me", ["kept-line"]);
						ctx.ui.onTerminalInput(data => {
							oldSeen.push(data);
							return undefined;
						});
					},
				],
			],
		]);
		const h = await createModeWithBuiltinHandlers(handlers, createMockModel({ provider: "openai", id: "gpt-test" }));
		try {
			const newSession = spyOn(h.session, "newSession").mockResolvedValue(false);
			h.mode.showWorking("turn", { label: "Working…", startedAt: Date.now() });

			let createdSessionId: string | undefined;
			await h.mode.handleNewCommand(sessionId => {
				createdSessionId = sessionId;
			});

			expect(createdSessionId).toBeUndefined();
			expect(newSession).toHaveBeenCalledTimes(1);
			expect(h.mode.hud.widgets.above().map(entry => entry.key)).toEqual(["keep-me"]);
			expect(h.mode.working).toBe("turn");
			h.term.type("z");
			expect(oldSeen).toEqual(["z"]);
		} finally {
			await h.dispose();
		}
	});

	it("/resume invalidates pending subagent focus, loads the resumed transcript, and clears outgoing listeners and widgets", async () => {
		const oldSeen: string[] = [];
		const handlers: Extension["handlers"] = new Map([
			[
				"session_start",
				[
					async (...args: unknown[]) => {
						const ctx = args[1] as ExtensionContext;
						ctx.ui.setWidget("outgoing", ["outgoing-line"]);
						ctx.ui.onTerminalInput(data => {
							oldSeen.push(data);
							return undefined;
						});
					},
				],
			],
		]);
		const h = await createModeWithBuiltinHandlers(handlers);
		try {
			const model = h.session.model;
			if (!model) throw new Error("Expected a session model");
			h.authStorage.keys.setRuntime(model.provider, "test-key");
			let targetPath: string;
			const targetManager = SessionManager.create(h.dir, path.join(h.dir, "sessions"));
			try {
				targetManager.appendMessage({ role: "user", content: "saved session", timestamp: Date.now() });
				targetManager.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "saved reply" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				});
				await targetManager.flush();
				const file = targetManager.getSessionFile();
				if (!file) throw new Error("Expected saved session file path");
				targetPath = file;
			} finally {
				await targetManager.close();
			}
			expect(await Bun.file(targetPath).exists()).toBe(true);

			const { promise: revivePromise, resolve: resolveRevive } = Promise.withResolvers<typeof h.session>();
			spyOn(AgentLifecycleManager.global(), "ensureLive").mockImplementation(() => revivePromise);
			const pendingFocus = h.mode.focusAgentSession("subagent-1");
			expect(h.mode.focusedAgentId).toBeUndefined();

			await h.mode.handleResumeSession(targetPath);
			resolveRevive(h.session);
			await pendingFocus;

			expect(h.mode.focusedAgentId).toBeUndefined();
			expect(h.session.messages.map(m => m.role)).toEqual(["user", "assistant"]);
			expect(h.mode.hud.widgets.above()).toEqual([]);
			h.term.type("x");
			expect(oldSeen).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("clears outgoing widgets and listeners across back-to-back /new transitions", async () => {
		const outgoingSeen: string[] = [];
		const switchSeen: Array<{ gen: number; data: string }> = [];
		let switchGen = 0;
		const handlers: Extension["handlers"] = new Map([
			[
				"session_start",
				[
					async (...args: unknown[]) => {
						const ctx = args[1] as ExtensionContext;
						ctx.ui.setWidget("outgoing", ["outgoing-line"]);
						ctx.ui.onTerminalInput(data => {
							outgoingSeen.push(data);
							return undefined;
						});
					},
				],
			],
			[
				"session_switch",
				[
					async (...args: unknown[]) => {
						const ctx = args[1] as ExtensionContext;
						const gen = ++switchGen;
						ctx.ui.setWidget(`gen-${gen}`, [`gen-${gen}`]);
						ctx.ui.onTerminalInput(data => {
							switchSeen.push({ gen, data });
							return undefined;
						});
					},
				],
			],
		]);
		const h = await createModeWithBuiltinHandlers(handlers);
		try {
			await h.mode.handleClearCommand();
			await h.mode.handleClearCommand();

			expect(h.mode.hud.widgets.above().map(entry => entry.key)).toEqual(["gen-2"]);
			h.term.type("k");
			expect(outgoingSeen).toEqual([]);
			expect(switchSeen).toEqual([{ gen: 2, data: "k" }]);
		} finally {
			await h.dispose();
		}
	});

	it("does not re-enable terminal progress on clearTransientSessionUi after idle handoff auto_compaction_end", async () => {
		const h = await createModeHarness();
		const prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			const setTerminalProgressSpy = spyOn(h.mode, "setTerminalProgress");
			const listeners: Array<(event: Parameters<Parameters<typeof h.session.subscribe>[0]>[0]) => void> = [];
			const origSubscribe = h.session.subscribe.bind(h.session);
			spyOn(h.session, "subscribe").mockImplementation(listener => {
				listeners.push(listener);
				return origSubscribe(listener);
			});
			h.mode.eventController.subscribeToAgent();
			Object.defineProperty(h.session, "isCompacting", { configurable: true, get: () => true });

			for (const listener of listeners) {
				listener({ type: "auto_compaction_start", reason: "idle", action: "handoff" });
			}
			expect(setTerminalProgressSpy).toHaveBeenLastCalledWith(true);

			for (const listener of listeners) {
				listener({
					type: "auto_compaction_end",
					result: undefined,
					aborted: false,
					willRetry: false,
					action: "handoff",
				});
			}
			expect(setTerminalProgressSpy).toHaveBeenLastCalledWith(false);
			setTerminalProgressSpy.mockClear();
			h.mode.clearTransientSessionUi();

			expect(setTerminalProgressSpy).not.toHaveBeenCalledWith(true);
			await h.mode.eventController.runSerialized(async () => {});
		} finally {
			if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
			else Bun.env.TERM_PROGRAM = prevTermProgram;
			await h.dispose();
		}
	});

	it("clears turn working row when optimistic /skill: preflight cancels before a turn starts", async () => {
		const h = await createModeHarness();
		try {
			h.mode.renderOptimisticSkillMessage({
				role: "custom",
				customType: "skill-prompt",
				content: "skill content",
				display: true,
				timestamp: Date.now(),
			});
			expect(h.mode.working).toBe("turn");

			h.mode.clearOptimisticSkillMessage();

			expect(h.mode.working).toBeUndefined();
			expect(h.mode.hud.status.row()).toBeUndefined();
		} finally {
			await h.dispose();
		}
	});

	it("restores turn working row when maintenance working row clears mid-turn", async () => {
		const h = await createModeHarness();
		try {
			Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => true });
			h.mode.showWorking("maintenance", { label: "Running hook…", startedAt: Date.now() });
			expect(h.mode.working).toBe("maintenance");

			h.mode.clearWorking("maintenance");

			expect(h.mode.working).toBe("turn");
		} finally {
			await h.dispose();
		}
	});

	it("restores outgoing widgets and terminal input listeners when switchSession fails late and rolls back", async () => {
		const oldSeen: string[] = [];
		const newSeen: string[] = [];
		const handlers: Extension["handlers"] = new Map([
			[
				"session_start",
				[
					async (...args: unknown[]) => {
						const ctx = args[1] as ExtensionContext;
						ctx.ui.setWidget("outgoing", ["outgoing-line"]);
						ctx.ui.onTerminalInput(data => {
							oldSeen.push(data);
							return undefined;
						});
					},
				],
			],
			[
				"session_switch",
				[
					async (...args: unknown[]) => {
						const ctx = args[1] as ExtensionContext;
						ctx.ui.setWidget("incoming", ["incoming-line"]);
						ctx.ui.onTerminalInput(data => {
							newSeen.push(data);
							return undefined;
						});
					},
				],
			],
		]);
		const h = await createModeWithBuiltinHandlers(handlers);
		try {
			const model = h.session.model;
			if (!model) throw new Error("Expected a session model");
			h.authStorage.keys.setRuntime(model.provider, "test-key");
			let targetPath: string;
			const targetManager = SessionManager.create(h.dir, path.join(h.dir, "sessions"));
			try {
				targetManager.appendMessage({ role: "user", content: "target message", timestamp: Date.now() });
				await targetManager.flush();
				const file = targetManager.getSessionFile();
				if (!file) throw new Error("Expected saved session file path");
				targetPath = file;
			} finally {
				await targetManager.close();
			}

			spyOn(h.session.sessionManager, "commitSessionClaim").mockImplementationOnce(() => {
				throw new Error("late switch failure");
			});

			await expect(h.session.switchSession(targetPath)).rejects.toThrow("late switch failure");

			expect(h.mode.hud.widgets.above().map(entry => entry.key)).toEqual(["outgoing"]);
			h.term.type("z");
			expect(oldSeen).toEqual(["z"]);
			expect(newSeen).toEqual([]);
		} finally {
			await h.dispose();
		}
	});
});
