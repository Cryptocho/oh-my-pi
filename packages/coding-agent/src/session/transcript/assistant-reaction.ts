import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../session-entries";
import type { SessionManager } from "../session-manager";
import { sessionMessagePersistenceKey } from "../turn-persistence";

/** Display-only journal entries for one finished Main assistant reply's optional reaction. */
export const ASSISTANT_REPLY_REACTION_ENTRY_TYPE = "assistant-reply-reaction";

/** ASCII judgment ids mapped to the only emoji this feature may persist and show. */
export const ASSISTANT_REPLY_REACTION_CHOICES = {
	happy: "😊",
	laughing: "😆",
	excited: "🤩",
	cool: "😎",
	smirking: "😏",
	thinking: "🤔",
	curious: "🧐",
	surprised: "😮",
	embarrassed: "😳",
	nervous_laugh: "😅",
	silly: "🙃",
	overwhelmed: "🫠",
	pleading: "🥺",
	sad: "😭",
	frustrated: "😤",
	loving: "🥰",
	touched: "🥹",
	playful: "😋",
	shy: "🤭",
	code: "💻",
	bug: "🐛",
	tests: "🧪",
	research: "🔎",
	report: "📝",
	plan: "🗺️",
	files: "📄",
	data: "📊",
	git: "🌿",
	web: "🌐",
	conversation: "💬",
} as const;
export const ASSISTANT_REPLY_REACTIONS = Object.values(ASSISTANT_REPLY_REACTION_CHOICES);
export type AssistantReplyReaction = (typeof ASSISTANT_REPLY_REACTIONS)[number];

/** `none`, malformed choices, and future unsupported labels all stay reaction-free. */
export function assistantReplyReactionForChoice(choice: string): AssistantReplyReaction | null {
	if (choice === "none") return null;
	if (!Object.hasOwn(ASSISTANT_REPLY_REACTION_CHOICES, choice)) return null;
	return ASSISTANT_REPLY_REACTION_CHOICES[choice as keyof typeof ASSISTANT_REPLY_REACTION_CHOICES] ?? null;
}

interface AssistantReplyReactionRecord {
	readonly assistantKey: string;
	readonly emoji: AssistantReplyReaction | null;
}

/** The persistence key is stable across transcript replay and avoids message-body edits. */
export function assistantReplyReactionKey(message: AssistantMessage): string | undefined {
	return sessionMessagePersistenceKey(message);
}

function assistantReplyReactionRecord(entry: SessionEntry): AssistantReplyReactionRecord | undefined {
	if (entry.type !== "custom" || entry.customType !== ASSISTANT_REPLY_REACTION_ENTRY_TYPE || !isRecord(entry.data))
		return undefined;
	const { assistantKey, emoji } = entry.data;
	if (
		typeof assistantKey !== "string" ||
		(emoji !== null && !(ASSISTANT_REPLY_REACTIONS as readonly unknown[]).includes(emoji))
	) {
		return undefined;
	}
	return { assistantKey, emoji: emoji as AssistantReplyReaction | null };
}

/** Index the journal annotations for transcript replay; active-branch entries do not include them. */
export function assistantReplyReactionResults(
	entries: readonly SessionEntry[],
): ReadonlyMap<string, AssistantReplyReaction | null> {
	const results = new Map<string, AssistantReplyReaction | null>();
	for (const entry of entries) {
		const record = assistantReplyReactionRecord(entry);
		if (record) results.set(record.assistantKey, record.emoji);
	}
	return results;
}

/** `undefined` means no result, while `null` is a completed judgment of no emoji. */
export function assistantReplyReactionResult(
	manager: Pick<SessionManager, "getChildren">,
	assistantEntryId: string,
): AssistantReplyReaction | null | undefined {
	for (const entry of manager.getChildren(assistantEntryId)) {
		const record = assistantReplyReactionRecord(entry);
		if (record) return record.emoji;
	}
}

/** Persist a completed judgment, including `null` when no emoji is warranted. */
export function appendAssistantReplyReactionResult(
	manager: Pick<SessionManager, "appendCustomAnnotation">,
	owner: { sessionId: string; parentId: string },
	assistantKey: string,
	emoji: AssistantReplyReaction | null,
): boolean {
	const data: AssistantReplyReactionRecord = { assistantKey, emoji };
	return manager.appendCustomAnnotation(ASSISTANT_REPLY_REACTION_ENTRY_TYPE, data, owner);
}
