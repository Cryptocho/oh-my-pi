import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { LiveCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/live-command-controller";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem } from "@oh-my-pi/pi-utils";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode long shutdown status", () => {
	const h = useModeHarness({ sessionManager: dir => SessionManager.inMemory(dir) });
	beforeEach(() => {
		vi.spyOn(postmortem, "quit").mockResolvedValue(undefined);
		vi.useFakeTimers();
		vi.spyOn(h.mode, "showStatus").mockImplementation(() => {});
	});
	afterEach(() => vi.useRealTimers());

	/** A cleanup step that holds shutdown until released. */
	function held() {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const hold = () => {
			entered.resolve();
			return release.promise;
		};
		return { hold, entered: entered.promise, release };
	}

	it.each(["live command", "main session"] as const)(
		"shows progress only once pending %s cleanup lingers",
		async pendingCleanup => {
			const { hold, entered, release } = held();
			const dispose = vi.spyOn(h.session, "dispose").mockResolvedValue(undefined);
			if (pendingCleanup === "live command")
				vi.spyOn(LiveCommandController.prototype, "stop").mockImplementation(hold);
			else dispose.mockImplementation(hold);

			const shutdown = h.mode.shutdown();
			await entered;
			vi.advanceTimersByTime(2_999);
			expect(h.mode.showStatus).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(h.mode.showStatus).toHaveBeenCalledTimes(1);
			expect(postmortem.quit).not.toHaveBeenCalled();

			release.resolve();
			await shutdown;
			expect(postmortem.quit).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(10_000);
			expect(h.mode.showStatus).toHaveBeenCalledTimes(1);
		},
	);

	it("cancels pending progress before returning the terminal", async () => {
		vi.spyOn(h.session, "dispose").mockResolvedValue(undefined);
		const { hold, entered, release } = held();
		// The shell stops last: its driver drains in-flight keys and restores the terminal.
		vi.spyOn(h.mode.shell, "stop").mockImplementation(hold);

		const shutdown = h.mode.shutdown();
		await entered;
		vi.advanceTimersByTime(10_000);
		expect(postmortem.quit).not.toHaveBeenCalled();

		release.resolve();
		await shutdown;
		expect(postmortem.quit).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(10_000);
		expect(h.mode.showStatus).not.toHaveBeenCalled();
	});
});
