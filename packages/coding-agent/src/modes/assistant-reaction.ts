import { judgeQuestions, type Judge } from "@oh-my-pi/pi-ai";
import { assistantReplyReactionForChoice, type AssistantReplyReaction } from "../session/transcript/assistant-reaction";
import questionFile from "../prompts/judge/assistant-reaction.json" with { type: "json" };

const QUESTIONS = judgeQuestions(questionFile);

/** Judge one completed Main reply; unavailable or malformed judgments conservatively mean no emoji. */
export async function judgeAssistantReplyReaction(
	userMessage: string,
	assistantReply: string,
	judge: Judge,
	signal?: AbortSignal,
): Promise<AssistantReplyReaction | null> {
	try {
		const { answers } = await judge.judge(
			{
				state: { user_message: userMessage, assistant_reply: assistantReply },
				questions: { reaction: QUESTIONS.reaction },
			},
			signal ? { signal } : undefined,
		);
		const answer = answers.reaction;
		if (answer?.type !== "choice") return null;
		return assistantReplyReactionForChoice(answer.choice);
	} catch {
		return null;
	}
}
