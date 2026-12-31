import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext, WorkingKind } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as sessionWorktree from "@oh-my-pi/pi-coding-agent/session/session-worktree";

type MoveCtx = InteractiveModeContext & { working: WorkingKind | undefined };

function createMoveContext(sourceDir: string, settingsFlush?: () => Promise<void>) {
	const state = { cwd: sourceDir, movedTo: undefined as string | undefined };
	const captureState = vi.fn(() => ({ cwd: state.cwd, sessionDir: `${sourceDir}/.sessions`, movedTo: state.movedTo }));
	const restoreState = vi.fn((snapshot: { cwd: string }) => {
		state.cwd = snapshot.cwd;
	});
	const rollbackMove = vi.fn(async (snapshot: { cwd: string }) => {
		state.cwd = snapshot.cwd;
		state.movedTo = snapshot.cwd;
		restoreState(snapshot);
	});
	const sendCustomMessage = vi.fn(
		async (_message: { customType?: string; content?: string; display?: boolean; details?: unknown }) => false,
	);
	const ctx = {
		session: {
			isStreaming: false,
			// A session with history: its moves are announced.
			messages: [{ role: "user", content: "Fix the build", timestamp: 0 }],
			moveSession: vi.fn(async (cwd: string) => {
				state.cwd = cwd;
				state.movedTo = cwd;
			}),
			abort: vi.fn(async () => {}),
			withQueueDrainPaused: vi.fn(async (teardown: () => Promise<void>) => {
				await teardown();
			}),
			sendCustomMessage,
		},
		sessionManager: {
			getCwd: () => state.cwd,
			getSessionId: () => "session-1",
			captureState,
			restoreState,
			rollbackMove,
			dropSession: vi.fn(async () => {}),
		},
		settings: { flush: vi.fn(settingsFlush ?? (async () => {})) },
		showHookCustom: vi.fn(),
		showHookConfirm: vi.fn(),
		showError: vi.fn(),
		showWarning: vi.fn(),
		applyCwdChange: vi.fn(async (cwd: string) => {
			expect(state.cwd).toBe(cwd);
			return true;
		}),
		prepareSessionSwitch: vi.fn(async () => {}),
		withBtwSessionMove: vi.fn(async (operation: () => Promise<boolean>) => operation()),
		updateEditorBorderColor: vi.fn(),
		reloadTodos: vi.fn(async () => {}),
		/** The working row's holder (`/wt` shows one while it creates the worktree). */
		working: undefined as WorkingKind | undefined,
		showWorking: vi.fn((kind: WorkingKind) => {
			ctx.working = kind;
		}),
		clearWorking: vi.fn((kind?: WorkingKind) => {
			if (ctx.working === undefined || (kind !== undefined && ctx.working !== kind)) return false;
			ctx.working = undefined;
			return true;
		}),
		present: vi.fn(),
		shutdown: vi.fn(async () => {}),
	} as unknown as MoveCtx;
	/** Nothing moved: cwd and session file untouched. */
	const expectUnmoved = () => {
		expect(state.cwd).toBe(sourceDir);
		expect(state.movedTo).toBeUndefined();
		expect(ctx.session.moveSession).not.toHaveBeenCalled();
		expect(ctx.applyCwdChange).not.toHaveBeenCalled();
		expect(ctx.present).not.toHaveBeenCalled();
	};
	return {
		ctx,
		state,
		captureState,
		restoreState,
		rollbackMove,
		sendCustomMessage,
		expectUnmoved,
	};
}

/** Runs `body` with fresh source and existing target directories, cleaned up afterwards. */
async function withDirs(body: (sourceDir: string, targetDir: string) => Promise<void>): Promise<void> {
	const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-move-source-"));
	const targetDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-move-target-"));
	try {
		await body(sourceDir, targetDir);
	} finally {
		await fs.rm(sourceDir, { recursive: true, force: true });
		await fs.rm(targetDir, { recursive: true, force: true });
	}
}

const worktree = (target: string, sourceCwd: string) => ({
	path: target,
	branch: "feature",
	sourceCwd,
	baseCommit: "0",
	keptChanges: true,
});

describe("CommandController /wt", () => {
	afterEach(() => vi.restoreAllMocks());

	it("prepares the session before creating and moving into a worktree", async () => {
		await withDirs(async sourceDir => {
			const { ctx, state } = createMoveContext(sourceDir);
			const order: string[] = [];
			ctx.prepareSessionSwitch = vi.fn(async () => {
				order.push("prepare");
			});
			const target = path.join(sourceDir, "checkout");
			vi.spyOn(sessionWorktree, "createSessionWorktree").mockImplementation(async () => {
				order.push("create");
				await fs.mkdir(target);
				return worktree(target, sourceDir);
			});
			ctx.session.moveSession = vi.fn(async cwd => {
				order.push("move");
				state.cwd = cwd;
				state.movedTo = cwd;
			});
			vi.spyOn(sessionWorktree, "cleanSourceCheckoutIfConfigured").mockResolvedValue({ cleaned: false });
			await new CommandController(ctx).handleWorktreeCommand("feature");
			expect(order).toEqual(["prepare", "create", "move"]);
			expect(state.cwd).toBe(target);
			expect(ctx.present).toHaveBeenCalled();
			expect(ctx.working).toBeUndefined();
		});
	});

	it("reports worktree creation failure without relocating", async () => {
		await withDirs(async sourceDir => {
			const { ctx, expectUnmoved } = createMoveContext(sourceDir);
			vi.spyOn(sessionWorktree, "createSessionWorktree").mockRejectedValue(new Error("Branch already exists"));
			await new CommandController(ctx).handleWorktreeCommand("feature");
			expect(ctx.prepareSessionSwitch).toHaveBeenCalledTimes(1);
			expectUnmoved();
			expect(ctx.working).toBeUndefined();
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Branch already exists"));
		});
	});

	it("interrupts a running turn before creating the worktree", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, state, sendCustomMessage } = createMoveContext(sourceDir);
			const order: string[] = [];
			Object.defineProperty(ctx.session, "isStreaming", { value: true });
			ctx.session.withQueueDrainPaused = vi.fn(async (teardown: () => Promise<void>) => {
				order.push("pause");
				await teardown();
				order.push("resume");
			});
			ctx.session.abort = vi.fn(async () => {
				order.push("abort");
			});
			vi.spyOn(sessionWorktree, "createSessionWorktree").mockImplementation(async () => {
				order.push("create");
				return worktree(targetDir, sourceDir);
			});
			ctx.session.moveSession = vi.fn(async (cwd: string) => {
				order.push("move");
				state.cwd = cwd;
				state.movedTo = cwd;
			});
			vi.spyOn(sessionWorktree, "cleanSourceCheckoutIfConfigured").mockResolvedValue({ cleaned: false });

			expect(await new CommandController(ctx).handleWorktreeCommand("feature")).toMatchObject({
				path: targetDir,
			});

			// The turn stops before the checkout is rewritten, so no tool call lands in the
			// source directory while it is being carried over and cleaned.
			expect(order).toEqual(["pause", "abort", "resume", "create", "move"]);
			expect(ctx.showWarning).not.toHaveBeenCalled();
			expect(sendCustomMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					customType: "session-move",
					display: true,
					details: { fromCwd: sourceDir, cwd: targetDir },
				}),
			);
		});
	});
});

describe("CommandController /move", () => {
	afterEach(() => vi.restoreAllMocks());

	it("relocates the active session before re-scoping cwd-derived state", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, state, sendCustomMessage } = createMoveContext(sourceDir);
			await new CommandController(ctx).handleMoveCommand(targetDir);
			expect(state.movedTo).toBe(targetDir);
			expect(ctx.sessionManager.dropSession).not.toHaveBeenCalled();
			expect(ctx.applyCwdChange).toHaveBeenCalledWith(targetDir);
			expect(ctx.updateEditorBorderColor).toHaveBeenCalled();
			expect(ctx.reloadTodos).toHaveBeenCalled();
			expect(ctx.present).toHaveBeenCalled();
			expect(ctx.showError).not.toHaveBeenCalled();
			// The move is recorded for the model: the entry type persists, the text names both directories.
			expect(sendCustomMessage).toHaveBeenCalledWith({
				customType: "session-move",
				content: expect.any(String),
				display: true,
				details: { fromCwd: sourceDir, cwd: targetDir },
			});
			const notice = sendCustomMessage.mock.calls[0]?.[0];
			expect(notice?.content).toContain(sourceDir);
			expect(notice?.content).toContain(targetDir);
		});
	});

	it("moves an empty session without a word, as if it had started there", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, state, sendCustomMessage } = createMoveContext(sourceDir);
			Object.assign(ctx.session, { messages: [] });
			await new CommandController(ctx).handleMoveCommand(targetDir);
			expect(state.movedTo).toBe(targetDir);
			expect(ctx.applyCwdChange).toHaveBeenCalledWith(targetDir);
			expect(ctx.present).not.toHaveBeenCalled();
			expect(sendCustomMessage).not.toHaveBeenCalled();
		});
	});

	it("interrupts a running turn before moving", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, state, sendCustomMessage } = createMoveContext(sourceDir);
			const order: string[] = [];
			Object.defineProperty(ctx.session, "isStreaming", { value: true });
			ctx.session.withQueueDrainPaused = vi.fn(async (teardown: () => Promise<void>) => {
				order.push("pause");
				await teardown();
				order.push("resume");
			});
			ctx.session.abort = vi.fn(async () => {
				order.push("abort");
			});
			ctx.session.moveSession = vi.fn(async (cwd: string) => {
				order.push("move");
				state.cwd = cwd;
				state.movedTo = cwd;
			});

			await new CommandController(ctx).handleMoveCommand(targetDir);

			// The turn stops inside the paused drain, before the relocation, so nothing
			// restarts in the directory being left.
			expect(order).toEqual(["pause", "abort", "resume", "move"]);
			expect(ctx.showWarning).not.toHaveBeenCalled();
			expect(state.movedTo).toBe(targetDir);
			expect(sendCustomMessage).toHaveBeenCalledTimes(1);
		});
	});

	it("restores captured manager state when cwd application fails", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, state, captureState, restoreState, rollbackMove } = createMoveContext(sourceDir);
			ctx.applyCwdChange = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
			await new CommandController(ctx).handleMoveCommand(targetDir);
			const snapshot = captureState.mock.results[0]?.value;
			expect(ctx.session.moveSession).toHaveBeenCalledTimes(1);
			expect(rollbackMove).toHaveBeenCalledWith(snapshot);
			expect(restoreState).toHaveBeenCalledWith(snapshot);
			expect(state.cwd).toBe(sourceDir);
			expect(ctx.prepareSessionSwitch).toHaveBeenCalledTimes(1);
			expect(ctx.shutdown).not.toHaveBeenCalled();
			expect(ctx.updateEditorBorderColor).not.toHaveBeenCalled();
			expect(ctx.reloadTodos).not.toHaveBeenCalled();
		});
	});

	it("after a failed rollback, shuts down unless realignment with the moved session succeeds", async () => {
		for (const realigned of [false, true]) {
			await withDirs(async (sourceDir, targetDir) => {
				const { ctx, rollbackMove } = createMoveContext(sourceDir);
				ctx.applyCwdChange = vi
					.fn()
					.mockRejectedValueOnce(new Error("target setup failed"))
					.mockResolvedValue(realigned);
				rollbackMove.mockRejectedValueOnce(new Error("rollback denied"));
				await new CommandController(ctx).handleMoveCommand(targetDir);
				expect(ctx.shutdown).toHaveBeenCalledTimes(realigned ? 0 : 1);
				expect(ctx.present).not.toHaveBeenCalled();
				if (realigned) {
					expect(ctx.applyCwdChange).toHaveBeenCalledTimes(2);
					expect(ctx.applyCwdChange).toHaveBeenNthCalledWith(1, targetDir);
					expect(ctx.applyCwdChange).toHaveBeenNthCalledWith(2, targetDir);
				}
			});
		}
	});

	it("does not prompt or create a move target when pending settings cannot be saved", async () => {
		await withDirs(async sourceDir => {
			const { ctx, expectUnmoved } = createMoveContext(sourceDir, async () => {
				throw new Error("disk full");
			});
			ctx.showHookConfirm = vi.fn(async () => true);
			const mkdir = vi.spyOn(fs, "mkdir");
			await new CommandController(ctx).handleMoveCommand(path.join(sourceDir, "destination"));
			expect(ctx.showHookConfirm).not.toHaveBeenCalled();
			expect(mkdir).not.toHaveBeenCalled();
			expect(await fs.readdir(sourceDir)).toEqual([]);
			expectUnmoved();
			expect(ctx.prepareSessionSwitch).not.toHaveBeenCalled();
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("disk full"));
		});
	});

	it("keeps local BTW available after a failed move while preparing other session requests", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx } = createMoveContext(sourceDir);
			let localBtwDisposed = false;
			const otherRequestsDisposed = vi.fn();
			ctx.prepareSessionSwitch = vi.fn(async options => {
				otherRequestsDisposed();
				if (!options?.preserveLocalBtw) localBtwDisposed = true;
			});
			ctx.withBtwSessionMove = vi.fn(async operation => {
				const moved = await operation();
				if (moved) localBtwDisposed = true;
				return moved;
			});
			ctx.session.moveSession = vi.fn(async () => {
				throw new Error("move rejected");
			});

			await new CommandController(ctx).handleMoveCommand(targetDir);

			expect(ctx.prepareSessionSwitch).toHaveBeenCalledWith({ preserveLocalBtw: true });
			expect(otherRequestsDisposed).toHaveBeenCalledTimes(1);
			expect(localBtwDisposed).toBe(false);
			expect(ctx.applyCwdChange).not.toHaveBeenCalled();
		});
	});

	it.each(["cancelled picker", "empty path", "missing parent", "declined creation"] as const)(
		"preserves the session when /move is cancelled or rejected on %s",
		async rejection => {
			await withDirs(async sourceDir => {
				const { ctx, expectUnmoved } = createMoveContext(sourceDir);
				const targetDir = path.join(sourceDir, "destination");
				const targetPath = {
					"cancelled picker": undefined,
					"empty path": '""',
					"missing parent": path.join(targetDir, "nested"),
					"declined creation": targetDir,
				}[rejection];
				if (rejection === "declined creation") ctx.showHookConfirm = vi.fn(async () => false);
				await new CommandController(ctx).handleMoveCommand(targetPath);

				if (rejection === "declined creation") expect(ctx.prepareSessionSwitch).toHaveBeenCalledTimes(1);
				else expect(ctx.prepareSessionSwitch).not.toHaveBeenCalled();
				expectUnmoved();
				await expect(fs.stat(targetDir)).rejects.toMatchObject({ code: "ENOENT" });
			});
		},
	);

	it("keeps the source session intact when moving the session fails", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, expectUnmoved } = createMoveContext(sourceDir);
			const moveSession = vi.fn(async () => {
				throw new Error("session move denied");
			});
			ctx.session.moveSession = moveSession;
			await new CommandController(ctx).handleMoveCommand(targetDir);
			expect(ctx.prepareSessionSwitch).toHaveBeenCalledTimes(1);
			moveSession.mockClear();
			expectUnmoved();
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("session move denied"));
		});
	});
});
