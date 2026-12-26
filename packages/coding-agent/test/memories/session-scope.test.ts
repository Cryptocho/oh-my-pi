import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getMemoryRoot, memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

// Embedded hosts share one Settings (pinned to a host directory) across sessions
// for several projects; memory injection must follow the session's project.
describe("local memory document scope", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let tempDir: TempDir;
	let session: AgentSession | undefined;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage);
		model = createMockModel();
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		await tempDir.remove();
	});

	it("injects the session project's document without another project's legacy lessons", async () => {
		tempDir = TempDir.createSync("pi-memory-session-scope-");
		const agentDir = tempDir.join("agent");
		const hostCwd = tempDir.join("host");
		const projectCwd = tempDir.join("project");
		await Bun.write(memoryDocumentPath(agentDir, projectCwd, "project"), "PROJECT_SCOPE_MEMORY\n");
		await Bun.write(path.join(getMemoryRoot(agentDir, hostCwd), "learned.md"), "- HOST_SCOPE_LESSON\n");

		const settings = Settings.isolated({ "memory.backend": "local" });
		await settings.reloadForCwd(hostCwd);
		const result = await createAgentSession({
			cwd: projectCwd,
			agentDir,
			sessionManager: SessionManager.inMemory(projectCwd),
			agentRegistry: new AgentRegistry(),
			authStorage,
			modelRegistry,
			settings,
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: { rootPath: projectCwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		session = result.session;

		const systemPrompt = session.agent.state.systemPrompt.join("\n");
		expect(systemPrompt).toContain("PROJECT_SCOPE_MEMORY");
		expect(systemPrompt).not.toContain("HOST_SCOPE_LESSON");
	});
});
