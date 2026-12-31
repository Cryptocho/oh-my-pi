import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import advisorWorkingNoteDescription from "../prompts/tools/advisor-working-note.md" with { type: "text" };
import {
	ADVISOR_WORKING_NOTE_ENTRY_TYPE,
	type AdvisorWorkingNoteEntry,
	getAdvisorWorkingNote,
	MAX_ADVISOR_WORKING_NOTE_BYTES,
} from "../session/advisor-working-note";
import type { SessionManager } from "../session/session-manager";
import { ToolError, throwIfAborted } from "./tool-errors";

const advisorWorkingNoteSchema = type({
	"text?": type("string").describe(
		prompt.render(advisorWorkingNoteDescription, { maxBytes: MAX_ADVISOR_WORKING_NOTE_BYTES }),
	),
});

interface AdvisorWorkingNoteToolDetails {
	entryId?: string;
	text: string;
	bytes?: number;
}

/** Reads or replaces the private working note for one advisor on the active branch. */
export class AdvisorWorkingNoteTool implements AgentTool<
	typeof advisorWorkingNoteSchema,
	AdvisorWorkingNoteToolDetails
> {
	readonly name = "advisor_working_note";
	readonly approval = (args: unknown): ToolApprovalDecision =>
		args !== null && typeof args === "object" && Object.hasOwn(args, "text") ? "write" : "read";
	readonly label = "Advisor Working Note";
	readonly description = advisorWorkingNoteDescription;
	readonly parameters = advisorWorkingNoteSchema;
	readonly strict = false;
	readonly loadMode = "essential" as const;
	readonly summary = "Read or replace this advisor's private working note";

	constructor(
		private readonly sessionManager: SessionManager,
		private readonly advisorSlug: string,
	) {}

	async execute(
		_id: string,
		params: typeof advisorWorkingNoteSchema.infer,
		signal?: AbortSignal,
	): Promise<AgentToolResult<AdvisorWorkingNoteToolDetails>> {
		const manager = this.sessionManager;
		const sessionId = manager.getSessionId();
		throwIfAborted(signal);

		if (params.text === undefined) {
			const note = getAdvisorWorkingNote(manager.getBranch(), this.advisorSlug);
			return {
				content: [{ type: "text", text: note?.text ?? "No private working note is stored for this branch." }],
				details: note ? { entryId: note.entryId, text: note.text } : { text: "" },
			};
		}

		if (typeof params.text !== "string") throw new ToolError("advisor_working_note text must be a string.");
		const bytes = Buffer.byteLength(params.text, "utf8");
		if (bytes > MAX_ADVISOR_WORKING_NOTE_BYTES) {
			throw new ToolError(
				`Advisor working note is ${bytes} bytes; the limit is ${MAX_ADVISOR_WORKING_NOTE_BYTES} UTF-8 bytes.`,
			);
		}

		const navigationRevision = manager.branchNavigationRevision;
		const branchLeafId = manager.getBranch().at(-1)?.id;
		await manager.ensureOnDisk();
		throwIfAborted(signal);
		if (
			manager.getSessionId() !== sessionId ||
			manager.branchNavigationRevision !== navigationRevision ||
			(branchLeafId !== undefined && !manager.getBranch().some(entry => entry.id === branchLeafId))
		) {
			throw new ToolError("Advisor working note was not saved because the session branch changed.");
		}

		const data: AdvisorWorkingNoteEntry = {
			version: 1,
			advisorSlug: this.advisorSlug,
			text: params.text,
		};
		const entryId = manager.appendCustomEntry(ADVISOR_WORKING_NOTE_ENTRY_TYPE, data);
		await manager.flush();
		return {
			content: [
				{
					type: "text",
					text: params.text.length === 0 ? "Private working note cleared." : "Private working note saved.",
				},
			],
			details: { entryId, text: params.text, bytes },
		};
	}
}
