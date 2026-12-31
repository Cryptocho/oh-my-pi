import { type AgentRef } from "../../../registry/agent-registry";

export function getRunningSubagentBadgeAgentIds(refs: readonly AgentRef[]): string[] {
	return refs.filter(ref => ref.status === "running").map(ref => ref.id);
}
