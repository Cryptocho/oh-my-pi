import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { refreshAgentDiscovery, TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { testAgent } from "../helpers/Ucodingagen10";

const initial = discoveryResult("General-purpose task agent");
const refreshed = discoveryResult("Refreshed task agent");

function discoveryResult(description: string): discoveryModule.DiscoveryResult {
	return { agents: [{ ...testAgent(), description }], projectAgentsDir: null };
}

function discoverySequence() {
	return vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);
}

function createSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	} as unknown as ToolSession;
}

describe("TaskTool.create discovery memo", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keys discovery by cwd", async () => {
		const spy = discoverySequence();
		const first = await TaskTool.create(createSession("/tmp"));
		const sameCwd = await TaskTool.create(createSession("/tmp"));
		const otherCwd = await TaskTool.create(createSession("/tmp/omp-memo-other"));
		expect(spy).toHaveBeenCalledTimes(2);
		expect(first.description).toContain("General-purpose task agent");
		expect(sameCwd.description).toContain("General-purpose task agent");
		expect(otherCwd.description).toContain("Refreshed task agent");
	});

	it("does not cache a rejected discovery", async () => {
		const spy = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockRejectedValueOnce(new Error("boom"))
			.mockResolvedValue(initial);

		await expect(TaskTool.create(createSession("/tmp"))).rejects.toThrow("boom");
		const tool = await TaskTool.create(createSession("/tmp"));

		expect(tool.description).toContain("General-purpose task agent");
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("shares a pending discovery for the same cwd", async () => {
		const session = createSession("/tmp/omp-memo-provider-switch");
		const earlier = Promise.withResolvers<discoveryModule.DiscoveryResult>();
		const spy = vi.spyOn(discoveryModule, "discoverAgents").mockReturnValueOnce(earlier.promise);
		const startup = TaskTool.discoverAgents({ cwd: session.cwd });
		const current = TaskTool.create(session);
		earlier.resolve(initial);
		const [, tool] = await Promise.all([startup, current]);

		expect(spy).toHaveBeenCalledTimes(1);
		expect(tool.description).toContain("General-purpose task agent");
	});

	it("publishes refreshed definitions to existing and future tools", async () => {
		const spy = discoverySequence();
		const session = createSession("/tmp/omp-memo-refresh");
		const existing = await TaskTool.create(session);

		expect(existing.description).toContain("General-purpose task agent");
		await refreshAgentDiscovery(session.cwd);

		expect(existing.description).toContain("Refreshed task agent");
		expect(existing.description).not.toContain("General-purpose task agent");
		const future = await TaskTool.create(session);
		expect(future.description).toContain("Refreshed task agent");
		expect(spy).toHaveBeenCalledTimes(2);
	});
});
