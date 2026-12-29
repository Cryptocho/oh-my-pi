import type { AssistantMessage } from "@oh-my-pi/pi-ai";

/** Detects terminal assistant stops eligible for mechanical recovery or a smart self-check. */
export function isUnexpectedStopCandidate(message: AssistantMessage): boolean {
	if (message.stopReason !== "stop") return false;
	let hasContent = false;
	for (const content of message.content) {
		// A tool call or image is deliverable output; retrying would repeat it.
		if (content.type === "toolCall" || content.type === "image") return false;
		if (content.type === "text" && /\S/.test(content.text)) {
			hasContent = true;
		}
		// A signed thinking-only stop has no visible reply but is still terminal.
		if (content.type === "thinking" && /\S/.test(content.thinkingSignature ?? "")) {
			hasContent = true;
		}
	}
	return hasContent;
}
