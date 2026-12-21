import { judgeQuestions } from "@oh-my-pi/pi-ai";
import questionFile from "./prompts/judge/frustration.json" with { type: "json" };

/**
 * Both the dashboard's cached classifications and the interactive per-message
 * indicator use these same questions, labels, and order. Changing this rubric
 * changes cached-verdict meaning and the dashboard's cost estimate.
 */
export const FRUSTRATION_QUESTIONS = judgeQuestions(questionFile);
