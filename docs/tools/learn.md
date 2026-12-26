# learn

> Queue a reusable lesson for local long-term memory and optionally create or update a managed skill.

## Source

- Entry: `packages/coding-agent/src/tools/learn.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/learn.md`
- Managed-skill helper: `packages/coding-agent/src/autolearn/managed-skills.ts`
- Local memory document and queue: `packages/coding-agent/src/memories/documents.ts`, `packages/coding-agent/src/memories/queue.ts`

## Registration / Visibility

- `loadMode = "essential"` and `strict = true`.
- Every call has `approval = "write"` because it durably queues a local memory change.
- Registration requires `autolearn.enabled = true` and `memory.backend = "local"`. Auto-Learn defaults to off; the memory backend defaults to off.
- A stale call is rejected if local memory has been turned off before execution.

## Inputs

| Field     | Type                                                                                | Required | Description |
| --------- | ----------------------------------------------------------------------------------- | -------: | ----------- |
| `memory`  | `string`                                                                            |      Yes | Durable, self-contained lesson to remember: what, when, and why. |
| `context` | `string`                                                                            |       No | Optional source context for the lesson. |
| `scope`   | `"project" \| "global"`                                                          |      Yes | Main must choose explicitly. `project` is for knowledge specific to the current project; `global` is for knowledge that applies across projects. |
| `skill`   | `{ action: "create" \| "update"; name: string; description: string; body: string }` |       No | Managed skill to create or enhance after queueing the lesson. `body` is Markdown without frontmatter. |

## Outputs

- Lesson only: `content[0].text` says the lesson was queued for its chosen scope; `details = { skill: null }`.
- Lesson plus skill: the text reports the queued lesson and the created or updated skill; `details = { skill: "<name>", action: "create" | "update" }`.
- A create request shadowed by an authored skill returns `isError: true` and `details = { skill: null, shadowed: true }`. The lesson has already been queued.

The tool reports queue acceptance, not completion of the later memory-document edit.

## Flow

1. `LearnTool.createIf(...)` exposes the tool only when Auto-Learn is enabled and local memory is active.
2. `execute(...)` validates the explicit scope, sanitizes the lesson and optional context, then durably adds the change to the local memory queue. Empty sanitized lessons are rejected.
3. A background memory worker later applies queued changes to the selected Markdown document. Project and global documents are edited independently; the global document is included in every project's memory instructions.
4. If `skill` is absent, the tool returns after queueing. Otherwise it checks for an authored-name conflict, writes the managed skill, and refreshes session skills. A conflict or skill-write failure does not undo the already queued memory change.

## Scopes and Side Effects

- Project scope writes to the memory document for the session's current working directory under `<agent-dir>/memories/`.
- Global scope writes to `<agent-dir>/memories/global.md`, which is available to every project.
- Sanitization neutralizes prompt-injection delimiters, redacts credential-shaped secrets, collapses whitespace, and caps lesson content at 2,000 characters and context at 400 characters.
- Managed skills write to `<agent-dir>/managed-skills/<sanitized-name>/SKILL.md`; the default agent directory is `~/.omp/agent`. Skills never override authored skills.
- The local memory editor may run in the background after the tool result; therefore queueing is synchronous and document editing is not.

## Errors

- `Local memory is disabled; no lesson was queued.` if the backend is no longer local at execution time.
- `Choose an explicit memory scope: project or global.` if a direct call has no valid scope.
- `Lesson was empty after sanitization; nothing queued.` if sanitization leaves no lesson text.
- An authored-name conflict on `skill.action = "create"` returns an error result after queueing the lesson.
- Managed-skill validation, create/update, safety, or size failures report a partial outcome because the memory change is already queued.

## Notes

- Capture sparingly: one precise reusable lesson is better than several vague ones.
- Use `skill` only for repeatable procedures worth codifying as `SKILL.md`; ordinary facts should remain memory-only.
- Managed skill frontmatter is generated from the normalized name and sanitized description.
