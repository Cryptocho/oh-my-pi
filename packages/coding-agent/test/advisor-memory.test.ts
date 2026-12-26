import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("openai", "test-key");
const modelRegistry = new ModelRegistry(authStorage);
const modelMock = createMockModel({ provider: "openai", id: "gpt-4o-mini" });
const model = modelMock.model;
let tempDir: TempDir;
let session: AgentSession | undefined;

afterAll(() => authStorage.close());
afterEach(async () => {
	await session?.dispose();
	session = undefined;
	await tempDir.remove().catch(() => {});
});

async function startAdvised() {
	const settings = Settings.isolated({
		"advisor.enabled": true,
		"compaction.enabled": false,
		"memory.backend": "local",
	});
	settings.setModelRole("advisor", "openai/gpt-4o-mini");
	await settings.reloadForCwd(tempDir.path());
	const cwd = tempDir.path();
	({ session } = await createAgentSession({
		...LEAN_STARTUP,
		cwd,
		agentDir: cwd,
		sessionManager: SessionManager.create(cwd, cwd),
		agentRegistry: new AgentRegistry(),
		authStorage,
		modelRegistry,
		settings,
		model,
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	}));
	const advisor = session.getAdvisorAgent();
	if (!advisor) throw new Error("Expected advisor agent to exist");
	const tools = new Map<string, AgentTool>(advisor.state.tools.map(tool => [tool.name, tool]));
	return { session, advisor, tools };
}

describe("advisor memory context", () => {
	it("injects local project memory into main and advisor prompts without a recall tool", async () => {
		tempDir = TempDir.createSync("pi-advisor-memory-");
		const decision = "Keep storage project-scoped for advisor memory test.";
		const memoryFile = memoryDocumentPath(tempDir.path(), tempDir.path(), "project");
		await fs.mkdir(path.dirname(memoryFile), { recursive: true });
		await Bun.write(memoryFile, `# Project\n\n- ${decision}\n`);

		const { session, advisor, tools } = await startAdvised();
		expect(session.agent.state.systemPrompt.join("\n")).toContain(decision);
		const advisorPrompt = advisor.state.systemPrompt.join("\n");
		expect(advisorPrompt).toContain("<memory-context>");
		expect(advisorPrompt).toContain(decision);
		expect(tools.has("recall")).toBe(false);
	});
});
