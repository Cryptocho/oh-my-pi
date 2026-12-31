import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { errorMessage, prompt } from "@oh-my-pi/pi-utils";
import { sanitizeSkillName, writeManagedSkill } from "../autolearn/managed-skills";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import { isNameClaimedByAuthoredSkill } from "../extensibility/skills";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { redactMemorySecrets } from "../memory-backend/redact";
import { sanitizeMemoryChange } from "../memories/documents";
import { enqueueMemoryChange, type MemoryScope } from "../memories/queue";
import { recordMemoryTrace } from "../memories/trace";
import learnDescription from "../prompts/tools/learn.md" with { type: "text" };
import type { ToolSession } from ".";

const lessonFields = {
	memory: type("string").describe(
		"self-contained durable lesson: reusable project fact, workflow or fix, or user preference supported by explicit feedback or repeated behavior",
	),
	"context?": type("string").describe(
		"brief supporting context, reason, or observations needed to interpret the lesson",
	),
};

const skillField = {
	"skill?": type({
		action: "'create' | 'update'",
		name: type("string").describe("kebab-case skill name"),
		description: type("string").describe("one-line description of when to use the skill"),
		body: type("string").describe("the SKILL.md body in markdown (no frontmatter)"),
	}).describe("also create or enhance a managed skill in the same call"),
};

const learnSchema = type({
	...lessonFields,
	scope: type("'project' | 'global'").describe(
		"required storage scope; choose project for project-specific knowledge and global only for cross-project knowledge",
	),
	...skillField,
});

export type LearnParams = typeof learnSchema.infer;

function textResult(text: string, details: Record<string, unknown>, isError?: true): AgentToolResult {
	return { content: [{ type: "text", text }], ...(isError && { isError }), details };
}

function isClaimedSkillName(name: string): boolean {
	let safeName: string;
	try {
		safeName = sanitizeSkillName(name);
	} catch {
		return false;
	}
	return isNameClaimedByAuthoredSkill(safeName);
}

/**
 * Queues a lesson for local long-term memory and, given a `skill` payload, mints/enhances a managed skill.
 * Gated behind `autolearn.enabled` and the local memory backend.
 */
export class LearnTool implements AgentTool<typeof learnSchema> {
	readonly name = "learn";
	/** Queuing either document scope is a durable local write. */
	readonly approval = "write" as const;
	readonly label = "Learn";
	get description(): string {
		return prompt.render(learnDescription, {});
	}
	get parameters(): typeof learnSchema {
		return learnSchema;
	}
	readonly strict = true;
	readonly loadMode = "essential" as const;
	readonly summary = "Queue a reusable lesson for local memory (and optionally create a managed skill)";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): LearnTool | null {
		if (!cfgAutolearnEnabled.get(session.settings)) return null;
		return cfgMemoryBackend.get(session.settings) === "local" ? new LearnTool(session) : null;
	}

	async execute(_toolCallId: string, params: LearnParams): Promise<AgentToolResult> {
		let memoryMessage: string;
		try {
			memoryMessage = await this.#queueLesson(params, _toolCallId);
		} catch (error) {
			await recordMemoryTrace(this.session.getSessionFile(), {
				agent: "memory",
				agentId: this.session.getSessionId?.() ?? _toolCallId,
				event: "queue.reject",
				traceId: crypto.randomUUID(),
				details: {
					toolCallId: _toolCallId,
					outcome: "rejected",
					reason: redactMemorySecrets(errorMessage(error)),
				},
			});
			throw error;
		}
		const skill = params.skill;
		if (!skill) return textResult(`${memoryMessage}.`, { skill: null });

		// A managed skill resolves below an authored one of the same name, so minting it would never surface.
		if (skill.action === "create" && isClaimedSkillName(skill.name)) {
			return textResult(
				`${memoryMessage}. Did not create managed skill "${skill.name}": an authored skill of that name already exists, and managed skills cannot override authored ones. Choose a different name.`,
				{ skill: null, shadowed: true },
				true,
			);
		}
		try {
			await writeManagedSkill({
				...skill,
				origin: { generator: "learn", sessionId: this.session.getSessionId?.(), project: this.session.cwd },
			});
		} catch (err) {
			throw new Error(`${memoryMessage}, but the managed skill could not be written: ${errorMessage(err)}`);
		}
		const verb = skill.action === "create" ? "Created" : "Updated";
		try {
			await this.session.refreshSkills?.();
		} catch (err) {
			throw new Error(
				`${memoryMessage}. ${verb} managed skill "${skill.name}", but refreshing session skills failed: ${errorMessage(err)}`,
			);
		}
		return textResult(`${memoryMessage}. ${verb} managed skill "${skill.name}".`, {
			skill: skill.name,
			action: skill.action,
		});
	}

	/** Durably queues a sanitized lesson; throws when empty, so no skill is written. */
	async #queueLesson(params: LearnParams, toolCallId: string): Promise<string> {
		if (cfgMemoryBackend.get(this.session.settings) !== "local") {
			throw new Error("Local memory is disabled; no lesson was queued.");
		}
		if (params.scope !== "project" && params.scope !== "global") {
			throw new Error("Choose an explicit memory scope: project or global.");
		}
		const scope: MemoryScope = params.scope;
		const change = sanitizeMemoryChange({ memory: params.memory, context: params.context });
		if (!change.memory) throw new Error("Lesson was empty after sanitization; nothing queued.");
		const memoryName = this.session.getAgentSession?.()?.promptPresetMemory;
		const sessionFile = this.session.getSessionFile();
		const sessionId = this.session.getSessionId?.() ?? undefined;
		const queued = enqueueMemoryChange(
			this.session.settings.getAgentDir(),
			this.session.cwd,
			scope,
			change,
			scope === "global" ? memoryName : undefined,
			{
				sessionId,
				sessionFile: sessionFile ?? undefined,
				toolCallId,
			},
		);
		if (!queued) throw new Error("Lesson was empty after sanitization; nothing queued.");
		if (queued.traceId) {
			await recordMemoryTrace(sessionFile, {
				agent: "memory",
				agentId: sessionId ?? toolCallId,
				event: "queue.enqueue",
				traceId: queued.traceId,
				details: {
					changeId: queued.changeId,
					toolCallId,
					scope,
					outcome: "queued",
				},
			});
		}
		return `Lesson queued for ${scope} memory`;
	}
}
