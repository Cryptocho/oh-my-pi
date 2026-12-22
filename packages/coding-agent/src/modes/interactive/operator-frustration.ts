import type { Judge } from "@oh-my-pi/pi-ai";
import { judgeOperatorMessageReaction } from "../assistant-reaction";
import type { AssistantReplyReaction } from "../../session/transcript/assistant-reaction";

export type OperatorFrustration =
	| { target: "assistant"; level: "neutral" | "mild" | "annoyed" | "angry"; emoji?: AssistantReplyReaction }
	| { target: "external"; level: "mild" | "annoyed" | "angry"; emoji?: AssistantReplyReaction }
	| { target: "unknown" };

/**
 * Choose one topical or emotional emoji for the status line. The historical
 * `frustration` segment and result shape remain supported by the legacy fields.
 */
export async function classifyOperatorMessage(text: string, judge: Judge): Promise<OperatorFrustration> {
	const emoji = (await judgeOperatorMessageReaction(text, judge)) ?? "💬";
	return { target: "assistant", level: "neutral", emoji };
}
