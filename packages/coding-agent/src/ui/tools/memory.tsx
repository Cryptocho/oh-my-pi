/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `learn` presenter: the lesson as Markdown and its source context muted, so
 * the card opens onto what was stored.
 *
 * Terminal look: `memory` (`src/ui/styles/tools/memory.ts`).
 */
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { ToolPresenter, ToolResult, ToolView } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Terminal facts of the `memory` look. */
export type MemoryTerm = {
	readonly look: "memory";
	readonly result?: boolean;
	/** Tool title. */
	readonly title: string;
	readonly outcome?: string;
	readonly items?: readonly string[];
	readonly error?: string;
};

const LEARN_PREVIEW = 8;

function label(title: string, ...parts: (string | undefined)[]): TspSpan[] {
	const spans: TspSpan[] = [{ s: "toolTitle strong", t: title }];
	for (const part of parts) if (part) spans.push({ t: " " }, { s: "muted", t: part });
	return spans;
}

function errorView(result: ToolResult): ToolView {
	const message = resultText(result).trim() || "Learn failed";
	return {
		label: label("Learn"),
		tone: "error",
		body: <text role="omp.tool.error" spans={[{ s: "error", t: message }]} wrap="word" />,
		term: {
			look: "memory",
			result: true,
			title: "Learn",
			error: message,
		} satisfies MemoryTerm,
	};
}

/** Learn args: the lesson, its source context and scope (a managed skill rides along). */
export interface LearnArgs {
	readonly memory?: string;
	readonly context?: string;
	readonly scope?: string;
	readonly skill?: { readonly name?: string };
}

/** Learn: the lesson as Markdown and its source context muted, so the card opens onto what was stored. */
function learnView(args: LearnArgs | undefined, outcome: string | undefined, result: boolean): ToolView {
	const memory = args?.memory?.trim() ?? "";
	const context = args?.context?.trim() ?? "";
	const scope = args?.scope === "global" ? "global" : undefined;
	const skill = args?.skill?.name?.trim();
	return {
		label: label("Learn", scope, skill ? `skill ${skill}` : undefined, outcome),
		preview: { lines: LEARN_PREVIEW },
		body:
			memory || context ? (
				<col>
					{memory ? <md role="omp.memory.learn" text={memory} stream={!result} /> : undefined}
					{context ? <text spans={[{ s: "muted", t: replaceTabs(context) }]} wrap="word" /> : undefined}
				</col>
			) : undefined,
		term: {
			look: "memory",
			result,
			title: "Learn",
			outcome,
			items: memory ? [replaceTabs(memory)] : [],
		} satisfies MemoryTerm,
	};
}

export const learnPresenter: ToolPresenter<LearnArgs> = {
	inline: true,
	merge: true,
	call: args => learnView(args, undefined, false),
	result(result, _state, args) {
		if (result.isError) return errorView(result);
		return learnView(args, undefined, true);
	},
};

registerToolPresenter("learn", learnPresenter);
