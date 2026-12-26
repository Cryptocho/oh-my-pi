import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getMemoryRoot, memoryDocumentPath, readMemoryDocument } from "@oh-my-pi/pi-coding-agent/memories";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { TempDir } from "@oh-my-pi/pi-utils";

let tempDir: TempDir | undefined;
afterEach(() => {
	tempDir?.removeSync();
	tempDir = undefined;
});

function makeController(cwd: string, agentDir: string) {
	const settings = Settings.isolated({ "memory.backend": "local" });
	vi.spyOn(settings, "getAgentDir").mockReturnValue(agentDir);
	const showStatus = vi.fn();
	const showError = vi.fn();
	const session = {
		settings,
		sessionManager: {
			getCwd: () => cwd,
			getSessionFile: () => undefined,
			getSessionId: () => "memory-command-test",
			getBranch: () => [],
			appendCustomEntry: vi.fn(),
		},
		forceHeadFold: vi.fn(async () => {}),
	};
	const context = {
		commandSession: () => session,
		showStatus,
		showError,
	} as unknown as InteractiveModeContext;
	return { controller: new CommandController(context), showStatus, showError, session };
}

describe("CommandController /memory clear", () => {
	it("clears the project document by default without removing legacy files", async () => {
		tempDir = TempDir.createSync("memory-command-");
		const agentDir = tempDir.join("agent");
		const cwd = tempDir.join("project");
		const root = getMemoryRoot(agentDir, cwd);
		await Bun.write(`${root}/MEMORY.md`, "Preserved legacy memory.");
		await Bun.write(`${root}/learned.md`, "Preserved legacy lesson.");
		const { controller, showStatus, showError, session } = makeController(cwd, agentDir);

		await controller.handleMemoryCommand("/memory clear");

		expect(await readMemoryDocument(agentDir, cwd, "project")).toBe("");
		expect(await Bun.file(`${root}/MEMORY.md`).text()).toBe("Preserved legacy memory.");
		expect(await Bun.file(`${root}/learned.md`).text()).toBe("Preserved legacy lesson.");
		expect(session.forceHeadFold).toHaveBeenCalledTimes(1);
		expect(showStatus).toHaveBeenCalledWith("Project memory cleared.");
		expect(showError).not.toHaveBeenCalled();
	});

	it("clears global memory only when the global scope is requested", async () => {
		tempDir = TempDir.createSync("memory-command-global-");
		const agentDir = tempDir.join("agent");
		const cwd = tempDir.join("project");
		await Bun.write(memoryDocumentPath(agentDir, cwd, "global"), "Global note.");
		await Bun.write(memoryDocumentPath(agentDir, cwd, "project"), "Project note.");
		const { controller, showStatus, showError } = makeController(cwd, agentDir);

		await controller.handleMemoryCommand("/memory clear global");

		expect(await readMemoryDocument(agentDir, cwd, "global")).toBe("");
		expect(await readMemoryDocument(agentDir, cwd, "project")).toBe("Project note.");
		expect(showStatus).toHaveBeenCalledWith("Global memory cleared.");
		expect(showError).not.toHaveBeenCalled();
	});
});
