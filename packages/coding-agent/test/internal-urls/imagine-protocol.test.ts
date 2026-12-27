import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";

let tempDir: string | undefined;

function makeSession(options: { active?: boolean; agentId?: string } = {}) {
	let active = options.active ?? true;
	const transitions: boolean[] = [];
	const session = {
		cwd: tempDir!,
		hasUI: false,
		settings: Settings.isolated(),
		getAgentId: () => options.agentId ?? MAIN_AGENT_ID,
		getArtifactsDir: () => path.join(tempDir!, "artifacts"),
		getAgentSession: () => ({
			get imagineModeEnabled() {
				return active;
			},
			async setImagineMode(enabled: boolean) {
				transitions.push(enabled);
				active = enabled;
			},
		}),
	} as unknown as ToolSession;
	return { session, transitions, isActive: () => active };
}

afterEach(async () => {
	InternalUrlRouter.resetForTests();
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("imagine://build", () => {
	it("ends active Main Imagine mode and returns the same-turn intent handoff", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-imagine-build-"));
		const { session, transitions, isActive } = makeSession();
		const tool = new WriteTool(session);
		const content =
			"Keep the project tree left, let source tabs occupy the center, and keep the composer as the only bottom dock.";

		expect(tool.approval({ path: "imagine://build", content })).toBe("read");
		const result = await tool.execute("build", { path: "imagine://build", content });
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");

		expect(isActive()).toBe(false);
		expect(transitions).toEqual([false]);
		expect(text).toContain(content);
		expect(text).toContain("Continue in ordinary mode");
		expect(await fs.readdir(tempDir)).toEqual([]);
	});

	it("rejects the handoff when Imagine is inactive", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-imagine-build-"));
		const { session, transitions } = makeSession({ active: false });

		await expect(
			new WriteTool(session).execute("inactive", { path: "imagine://build", content: "Build it." }),
		).rejects.toThrow("only while Imagine mode is active");
		expect(transitions).toEqual([]);
	});

	it("rejects non-Main sessions and other URLs", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-imagine-build-"));
		const { session, transitions } = makeSession({ agentId: "Scout" });
		const tool = new WriteTool(session);

		await expect(tool.execute("child", { path: "imagine://build", content: "Build it." })).rejects.toThrow(
			"only to the active Main session",
		);
		await expect(tool.execute("other", { path: "imagine://review", content: "Build it." })).rejects.toThrow(
			"only supported Imagine handoff",
		);
		expect(transitions).toEqual([]);
	});
});
