import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "../src/extensibility/custom-tools/types";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { createAgentSessionWithBuiltinTools } from "../src/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const customTool = (name: string, extra: Partial<CustomTool> = {}) =>
	({
		name,
		label: name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [] }),
		...extra,
	}) as CustomTool;
const commandNames = (session: AgentSession) => session.getToolCommandEntries().map(entry => entry.name);

// Regression for issue #5305: image-gen is a settings-gated builtin, and builtin activation follows
// the `toolNames` filter. Before the fix, `generate_image` survived `--no-tools` (an empty
// `toolNames`), any explicit whitelist that omitted it, and had no `generate_image.enabled` settings toggle.
describe("generate_image tool gating", () => {
	const kit = new LeanSessionKit("pi-generate-image-gating-");
	afterEach(() => kit.disposeSessions());
	afterAll(() => kit[Symbol.asyncDispose]());

	const start = async (options: Partial<CreateAgentSessionOptions> = {}, mcpTools: CustomTool[] = []) => {
		const result = await createAgentSessionWithBuiltinTools(
			{
				...bareSessionOptions(),
				cwd: kit.dir.path(),
				agentDir: kit.dir.path(),
				authStorage: kit.authStorage,
				modelRegistry: kit.modelRegistry,
				sessionManager: SessionManager.inMemory(kit.dir.path()),
				settings: Settings.isolated({ "features.precise": false }),
				model: getBundledModel("openai", "gpt-4o-mini"),
				rules: [],
				workspaceTree: {
					rootPath: kit.dir.path(),
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				},
				...options,
			},
			[],
			{ tools: mcpTools },
		);
		kit.sessions.push(result.session);
		return result.session;
	};
	const explicit = (toolNames: string[], mcpTools: CustomTool[]) =>
		start({ settings: Settings.isolated({ "plan.enabled": false }), toolNames }, mcpTools);

	it.each<{ lane: string; setting?: boolean; toolNames: string[]; active: boolean }>([
		{ lane: "a whitelist omitting it", setting: undefined, toolNames: ["read"], active: false },
		{ lane: "--no-tools (empty whitelist)", setting: undefined, toolNames: [], active: false },
		{ lane: "generate_image.enabled=false", setting: false, toolNames: ["read", "generate_image"], active: false },
		{ lane: "an explicit, enabled request", setting: true, toolNames: ["read", "generate_image"], active: true },
	])("activates generate_image top-level under $lane: $active", async ({ setting, toolNames, active }) => {
		const settings = Settings.isolated(setting === undefined ? {} : { "generate_image.enabled": setting });
		const session = await start({ settings, toolNames });
		expect(session.getActiveToolNames().includes("generate_image")).toBe(active);
	});

	it("mounts generate_image as a command in a default session", async () => {
		const session = await start({ settings: Settings.isolated({ "generate_image.enabled": true }) });
		expect(session.getActiveToolNames()).not.toContain("generate_image");
		expect(commandNames(session)).toContain("generate_image");
	});

	it("keeps MCP tools top-level when the explicit list omits bash", async () => {
		let mcpCalls = 0;
		const mcpTool = customTool("mcp__test__search", {
			mcpServerName: "test",
			mcpToolName: "search",
			execute: async () => {
				mcpCalls++;
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		const session = await start(
			{
				settings: Settings.isolated({ "generate_image.enabled": true }),
				toolNames: ["read", "generate_image"],
			},
			[mcpTool],
		);
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["generate_image", mcpTool.name]));
		expect(session.getActiveToolNames()).not.toContain("write");
		expect(commandNames(session)).not.toContain(mcpTool.name);
		const result = await session.getToolByName(mcpTool.name)!.execute("mcp-direct-dispatch", {});
		expect(result.content.find(part => part.type === "text")?.text).toBe("ok");
		expect(mcpCalls).toBe(1);
	});

	it("preserves an explicitly requested write after MCP tools disconnect", async () => {
		const mcpTool = customTool("mcp__test__search", { mcpServerName: "test", mcpToolName: "search" });
		const session = await explicit(["read", "write"], [mcpTool]);
		await session.refreshMCPTools([]);
		expect(session.getActiveToolNames()).toContain("write");
	});
});
