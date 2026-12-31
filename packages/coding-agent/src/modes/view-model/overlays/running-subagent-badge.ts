import { type AgentRef } from "../../../registry/agent-registry";
import { type AgentHubRegistry, MAIN_AGENT_ID } from "../../../registry/agent-hub-types";

export function getRunningSubagentBadgeAgentIds(refs: readonly AgentRef[]): string[] {
	return refs.filter(ref => ref.status === "running").map(ref => ref.id);
}

/**
 * Agents the Agent Hub roster can show (every registry ref but the main
 * session), whatever their status: finished, parked and killed subagents
 * stay inspectable after the last one stops running.
 */
export function getInspectableSubagentCount(registry: AgentHubRegistry): number {
	let count = 0;
	for (const ref of registry.list()) if (ref.id !== MAIN_AGENT_ID) count++;
	return count;
}
