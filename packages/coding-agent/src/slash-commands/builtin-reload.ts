import { reset as resetCapabilities } from "../capability";
import type { InteractiveModeContext } from "../modes/types";

/** Refresh the interactive session's built-in resources and configured MCP servers. */
export async function reloadTuiBuiltins(ctx: InteractiveModeContext): Promise<void> {
	const cwd = ctx.sessionManager.getCwd();
	const { refreshAgentDiscovery } = await import("../task");
	await refreshAgentDiscovery(cwd);
	await ctx.refreshSkillState();
	await ctx.refreshSlashCommandState();
	resetCapabilities();
	if (ctx.mcpManager) {
		const { MCPCommandController } = await import("../modes/controllers/mcp-command-controller");
		await new MCPCommandController(ctx).reloadServers();
	}
}
