import { AgentTraceRecorder, type AgentTraceRecord } from "../session/agent-trace-recorder";

/** Persist one source-side memory event before its owning operation returns. */
export async function recordMemoryTrace(
	sessionFile: string | null | undefined,
	record: AgentTraceRecord,
): Promise<void> {
	const recorder = new AgentTraceRecorder(() => sessionFile ?? undefined);
	recorder.record(record);
	await recorder.close();
}
