/**
 * The SnapCompact archive span in a session's model-visible live branch.
 * Bounds are derived from the model-visible compaction and the latest reset.
 */
import type { ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../session/async-job-delivery";
import { getReadableCompactionEntry } from "../session/session-context";
import type { CompactionEntry, CustomMessageEntry, SessionEntry } from "../session/session-entries";
import type { ToolSession } from "../tools/registry";
import { ownedSessionJournal } from "../tools/context-notes";

export interface SnapcompactArchiveSpan {
	/** The caller's model-visible branch, owned by its session manager: never mutate it. */
	branch: readonly SessionEntry[];
	/** First archived index: just after the latest reset, else 0. */
	start: number;
	/** End of the archive (exclusive): the compaction's first kept entry. */
	end: number;
	/** The compaction whose archive the model context attaches. */
	compaction: CompactionEntry;
}

/** Return the active readable archive only when the caller owns its live journal. */
export function snapcompactArchiveSpan(session: ToolSession): SnapcompactArchiveSpan | undefined {
	const manager = ownedSessionJournal(session);
	if (typeof manager === "string") return undefined;
	const branch = manager.getModelBranchView?.() ?? manager.getBranch();
	const start = branch.findLastIndex(entry => entry.type === "reset_boundary") + 1;
	const compaction = getReadableCompactionEntry(branch.slice(start), session.getActiveModel?.());
	if (!compaction || !snapcompact.getPreservedArchive(compaction.preserveData)) return undefined;
	const firstKept = branch.findIndex(entry => entry.id === compaction.firstKeptEntryId);
	if (firstKept < start || firstKept < 0) return undefined;
	return { branch, start, end: firstKept, compaction };
}

/** Recovery hints must not reveal calls that the archive itself hides. */
export function* snapcompactArchiveItems({
	branch,
	start,
	end,
}: SnapcompactArchiveSpan): Generator<
	{ entryId: string; call: ToolCall } | { entryId: string; result: ToolResultMessage }
> {
	const hiddenCalls = new Set<string>();
	for (let i = start; i < end; i++) {
		const entry = branch[i];
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.collapsedAt !== undefined) {
			hiddenCalls.add(entry.message.toolCallId);
		}
	}
	for (let i = start; i < end; i++) {
		const entry = branch[i];
		if (entry.type === "custom_message") {
			if (entry.customType !== ASYNC_RESULT_MESSAGE_TYPE || entry.excludeFromContext) continue;
			yield {
				entryId: entry.id,
				result: customMessageResult(entry),
			};
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant" && !message.retryRecovery) {
			for (const block of message.content) {
				if (block.type === "toolCall" && !hiddenCalls.has(block.id)) yield { entryId: entry.id, call: block };
			}
		} else if (message.role === "toolResult" && message.collapsedAt === undefined) {
			yield { entryId: entry.id, result: message };
		}
	}
}

function customMessageResult(entry: CustomMessageEntry): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: entry.id,
		toolName: entry.customType,
		content: typeof entry.content === "string" ? [{ type: "text", text: entry.content }] : entry.content,
		isError: false,
		timestamp: Date.parse(entry.timestamp),
	};
}
