import type { TranscriptBlock } from "../../extensibility/extensions/render-types";
import {
	type BashExecutionMessage,
	type CustomMessage,
	type HookMessage,
	type PythonExecutionMessage,
} from "./messages";

type WrappedTranscriptBlock = Exclude<TranscriptBlock, { type: "toolCall" }>;

/** The `message` block of a session message: its id is the decimal `timestamp`. */
export function messageBlock(
	message: CustomMessage | HookMessage | BashExecutionMessage | PythonExecutionMessage,
): WrappedTranscriptBlock {
	// A legacy `hookMessage` is a custom message under its old role name.
	const shown = message.role === "hookMessage" ? { ...message, role: "custom" as const } : message;
	return { type: "message", id: String(message.timestamp), message: shown };
}
