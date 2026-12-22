import { judgeQuestions, type Judge } from "@oh-my-pi/pi-ai";
import { assistantReplyReactionForChoice, type AssistantReplyReaction } from "../session/transcript/assistant-reaction";
import questionFile from "../prompts/judge/assistant-reaction.json" with { type: "json" };

const QUESTIONS = judgeQuestions(questionFile);

/** Judge one completed Main assistant message; unavailable or malformed judgments mean no emoji. */
export async function judgeAssistantReplyReaction(
	userMessage: string,
	assistantReply: string,
	judge: Judge,
	signal?: AbortSignal,
): Promise<AssistantReplyReaction | null> {
	return judgeReactionText(assistantReply, userMessage, judge, signal);
}

/** Choose an optional topical or emotional emoji for a status-line operator message. */
export async function judgeOperatorMessageReaction(
	operatorMessage: string,
	judge: Judge,
	signal?: AbortSignal,
): Promise<AssistantReplyReaction | null> {
	return judgeReactionText(operatorMessage, "", judge, signal);
}

async function judgeReactionText(
	targetText: string,
	context: string,
	judge: Judge,
	signal?: AbortSignal,
): Promise<AssistantReplyReaction | null> {
	if (!targetText.trim()) return null;
	try {
		const { answers } = await judge.judge(
			{
				state: { context, target_text: targetText },
				questions: { reaction: QUESTIONS.reaction },
			},
			signal ? { signal } : undefined,
		);
		const answer = answers.reaction;
		if (answer?.type !== "choice" || typeof answer.choice !== "string") return null;
		return assistantReplyReactionForChoice(answer.choice);
	} catch {
		return null;
	}
}
