import type { CustomEntry, SessionEntry } from "./session-entries";
import { prompt } from "@oh-my-pi/pi-utils";
import advisorWorkingNoteContext from "../prompts/system/advisor-working-note-context.md" with { type: "text" };

export const ADVISOR_WORKING_NOTE_ENTRY_TYPE = "advisor_working_note";
export const MAX_ADVISOR_WORKING_NOTE_BYTES = 16_384;

export interface AdvisorWorkingNoteEntry {
	version: 1;
	advisorSlug: string;
	text: string;
}

export interface AdvisorWorkingNoteRevision {
	text: string;
	entryId: string;
}

function isAdvisorWorkingNoteEntry(entry: SessionEntry): entry is CustomEntry<unknown> {
	return entry.type === "custom" && entry.customType === ADVISOR_WORKING_NOTE_ENTRY_TYPE;
}

function isAdvisorWorkingNoteData(data: unknown, advisorSlug: string): data is AdvisorWorkingNoteEntry {
	if (data === null || typeof data !== "object") return false;
	const candidate = data as Record<string, unknown>;
	const keys = Object.keys(candidate);
	return (
		keys.length === 3 &&
		keys.includes("version") &&
		keys.includes("advisorSlug") &&
		keys.includes("text") &&
		candidate.version === 1 &&
		candidate.advisorSlug === advisorSlug &&
		typeof candidate.text === "string" &&
		Buffer.byteLength(candidate.text, "utf8") <= MAX_ADVISOR_WORKING_NOTE_BYTES
	);
}

/**
 * Returns the latest valid note for one advisor on the supplied active branch.
 * A reset boundary clears earlier notes; an invalid entry cannot hide an older
 * valid revision.
 */
export function getAdvisorWorkingNote(
	entries: readonly SessionEntry[],
	advisorSlug: string,
): AdvisorWorkingNoteRevision | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "reset_boundary") return undefined;
		if (!isAdvisorWorkingNoteEntry(entry) || !isAdvisorWorkingNoteData(entry.data, advisorSlug)) continue;
		return { text: entry.data.text, entryId: entry.id };
	}
	return undefined;
}

/** Renders one advisor's private continuity note, clearly separate from source evidence. */
export function formatAdvisorWorkingNote(entries: readonly SessionEntry[], advisorSlug: string): string {
	const note = getAdvisorWorkingNote(entries, advisorSlug);
	return note?.text ? prompt.render(advisorWorkingNoteContext, { note: note.text }).trim() : "";
}
