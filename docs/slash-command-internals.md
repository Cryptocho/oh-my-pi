# Slash command internals

This document describes how slash commands are discovered, deduplicated, surfaced in interactive mode, and expanded at prompt time in `coding-agent`.

## Implementation files

- [`src/extensibility/slash-commands.ts`](../packages/coding-agent/src/extensibility/slash-commands.ts)
- [`src/capability/slash-command.ts`](../packages/coding-agent/src/capability/slash-command.ts)
- [`src/discovery/builtin.ts`](../packages/coding-agent/src/discovery/builtin.ts)
- [`src/discovery/claude.ts`](../packages/coding-agent/src/discovery/claude.ts)
- [`src/discovery/agents.ts`](../packages/coding-agent/src/discovery/agents.ts)
- [`src/discovery/opencode.ts`](../packages/coding-agent/src/discovery/opencode.ts)
- [`src/capability/index.ts`](../packages/coding-agent/src/capability/index.ts)
- [`src/discovery/helpers.ts`](../packages/coding-agent/src/discovery/helpers.ts)
- [`src/utils/command-args.ts`](../packages/coding-agent/src/utils/command-args.ts)
- [`src/slash-commands/builtin-registry.ts`](../packages/coding-agent/src/slash-commands/builtin-registry.ts)
- [`src/slash-commands/acp-builtins.ts`](../packages/coding-agent/src/slash-commands/acp-builtins.ts)
- [`src/slash-commands/available-commands.ts`](../packages/coding-agent/src/slash-commands/available-commands.ts)
- [`src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts)
- [`src/modes/interactive-mode.ts`](../packages/coding-agent/src/modes/interactive-mode.ts)
- [`src/modes/controllers/input-controller.ts`](../packages/coding-agent/src/modes/controllers/input-controller.ts)
- [`src/modes/utils/ui-helpers.ts`](../packages/coding-agent/src/modes/utils/ui-helpers.ts)

## 1) Discovery model

Slash commands are a capability (`id: "slash-commands"`) keyed by command name (`key: cmd => cmd.name`).

The capability registry loads enabled providers in parallel, consumes their results in provider-priority order (descending), and deduplicates by key with **first wins** semantics. `disabledProviders` removes entire providers; `disabledExtensions` entries such as `slash-command:<name>` omit individual commands from normal loads.

### Provider precedence

Current slash-command providers and priorities:

1. `native` (OMP) — priority `100`
2. `claude` — priority `80`
3. `agents` (`.agent`/`.agents` standard dirs) — priority `70`
4. `opencode` — priority `55`

Claude and OpenCode commands load only from the project; their home-directory commands are never read.

### Name-collision behavior

For `slash-commands`, collisions are resolved strictly by capability dedup:

- highest-precedence item is kept in `result.items`
- lower-precedence duplicates remain only in `result.all` and are marked `_shadowed = true`

This applies across providers and also within a provider if it returns duplicate names.

Built-ins are not items in this file capability. They live in the unified built-in registry and are dispatched before Markdown file-command expansion in TUI and ACP/RPC modes. Autocomplete/ACP availability also reserves built-in names and aliases first.

### File scanning behavior

Providers mostly use `loadFilesFromDir(...)`, which currently:

- defaults to non-recursive matching (`*.md`)
- uses native glob with `gitignore: true`, `hidden: false`, `fileType: File`
- reads matching files in parallel and transforms them into `SlashCommand` items

So hidden files/directories are not loaded, ignored paths are skipped, and file order follows native glob result order unless a provider adds its own ordering.

## 2) Provider-specific source paths and local precedence

## `native` provider (`builtin.ts`)

Search roots come from `.omp` directories:

- project: `<cwd>/.omp/commands/*.md`
- user: active profile agent directory `commands/*.md` (`~/.omp/agent/commands/*.md` for the default profile; `~/.omp/profiles/<name>/agent/commands/*.md` for a named profile)

`getConfigDirs()` returns project first, then user, so **project native commands beat user native commands** when names collide.
The default paths above can be relocated by `PI_CONFIG_DIR`, the default-profile `PI_CODING_AGENT_DIR`, or an SDK discovery `agentDir`; the project directory remains `.omp`.

## `claude` provider (`claude.ts`)

Controlled by `commands.enableClaudeProject` (default `true`). Loads `<cwd>/.claude/commands/**/*.md` (recursive).

Commands in subdirectories additionally get a namespaced alias: `foo/bar.md` is registered under both `bar` and `foo:bar` (`addClaudeCommandNamespaceAliases`).

## `opencode` provider (`opencode.ts`)

Controlled by `commands.enableOpencodeProject` (default `true`). Loads `<cwd>/.opencode/commands/*.md`. OpenCode command content is parsed with frontmatter stripping, and command name can be overridden by frontmatter `name`; otherwise filename is used.

## `agents` provider (`agents.ts`)

Scans non-recursive `commands/*.md` under `.agent/` and `.agents/` from cwd up to the repository root (or home when there is no repository), then `~/.agent/commands` and `~/.agents/commands`. Home is not scanned again as a project root. Under WSL, Windows-host home candidates are appended when discoverable. Within this provider, the nearest project root is first; `.agent` precedes `.agents`; project entries precede user entries.

## 3) Materialization to runtime `FileSlashCommand`

`loadSlashCommands()` in `src/extensibility/slash-commands.ts` converts capability items into `FileSlashCommand` objects used at prompt time.

For each command:

1. parse frontmatter/body (`parseFrontmatter`)
2. description source:
   - `frontmatter.description` if present
   - else first non-empty body line (max 60 chars with `...`)
3. keep parsed body as executable template content
4. compute a display source string like `via Claude Code Project`
5. preserve `argumentHint` from discovery, or parse `argumentHint`/`argument-hint` frontmatter for autocomplete ghost text and ACP input hints

The OpenCode provider strips frontmatter before this stage. Its discovered argument hints survive, but the runtime description currently falls back to the body rather than using the separately discovered description.

Frontmatter parse severity is level-dependent:

- discovered user/project commands use warning-level parsing with fallback key/value parsing
- a capability item explicitly marked `native` would use fatal parsing
- bundled fallback templates use fatal parsing

### Bundled fallback commands

After filesystem/provider commands, embedded command templates are appended (`EMBEDDED_COMMAND_TEMPLATES`) if their names are not already present.

The current embedded set is `/init`, from `src/task/commands.ts`, and is used as a fallback (`source: "bundled"`).

## 4) Interactive mode: where command lists come from

Interactive mode combines multiple command sources for autocomplete and command routing.

At construction time it builds a pending command list from:

- built-ins (`buildTuiBuiltinSlashCommands(...)`, materialized from `BUILTIN_SLASH_COMMAND_DEFS` with live argument completion and inline hints)
- MCP prompt commands
- optional skill commands (`/skill:<name>`) when `skills.enableSkillCommands` is enabled

Then `init()` calls `refreshSlashCommandState(...)`, reusing the session's startup-discovered commands when available, to install the base autocomplete provider (`createPromptActionAutocompleteProvider`) containing:

- pending commands above
- discovered file-based commands
- discovered prompt-template commands whose names aren't already taken by a built-in/skill/file command

`refreshSlashCommandState(...)` also updates `session.setSlashCommands(...)` so prompt expansion uses the same discovered file command set.
While writing a prompt, type a space and a slash prefix such as `/ultrafas`. Enter runs the highlighted bare command. Tab completes its name without running it and opens any inline subcommand choices. You can also type `/advisor sta` directly: press Enter or Tab, or click `status`, to run `/advisor status`. Only the invocation disappears; the rest of the draft stays untouched. Free-form arguments and destructive subcommands are not offered. Skills still insert a `/skill:<name>` token for the eventual prompt.

### Refresh lifecycle

Slash command state is refreshed:

- during interactive init
- after cwd changes, including `/move` (`applyCwdChange` reloads project settings and refreshes session skills/commands)
- when the editor component is swapped
- by explicit resource reload flows such as `/reload keep`
- when session command-metadata notifications arrive, including live settings changes, skill management, and MCP prompt updates (autocomplete rebuilds from current session state)
- after `/wt` ran a new worktree's `post-checkout` hook (linked git worktree or ovnfs checkout): once the move and `worktree.cleanSource` are done and reported, `/wt` runs the hook with the arguments `git worktree add` gives it (`vcs.runPostCheckoutHook`, the helper behind `omp worktree add`) and then refreshes session skills/commands, so they include what the hook added. A failing hook keeps the worktree and shows a warning; the hook cannot be cancelled. An ovnfs checkout has its own git dir without `hooks/`: only a hook found through `core.hooksPath` runs there, not one in the source repo's `.git/hooks`

There is no continuous file watcher for command directories.

### Other surfacing

`/resources` also lists active and shadowed Markdown command entries, including `_shadowed` duplicates.

## 5) Routing and prompt-pipeline placement

The unified built-in registry is checked before `AgentSession.prompt(...)` in TUI and ACP/RPC modes. A built-in can consume input or return residual prompt text. TUI-only built-ins are omitted from ACP availability and dispatch; ACP-visible built-ins are the entries with a text-mode `handle`.

Built-in parsing splits at the first whitespace or colon, so `/model:opus` is a built-in invocation. File command parsing instead splits only at the first literal space. In the TUI, a built-in with arguments falls through when its spec does not declare `allowArgs`; the ACP dispatcher leaves argument validation to the handler.

After that boundary, `AgentSession.prompt(...)` processes slash input in this order when `expandPromptTemplates !== false`:

1. **MCP prompt commands**
   A match may return:
   - nonempty `string` -> replace prompt text with that string
   - empty string or `void/undefined` -> treated as handled; no LLM prompt
2. **File-based slash commands** (`expandSlashCommand`)
   If text still starts with `/`, attempt markdown command expansion.
3. **Prompt templates** (`expandPromptTemplate`)
   Applied after slash/custom processing.
4. **Delivery**
   - idle: prompt is sent immediately to agent
   - streaming: prompt is queued according to `streamingBehavior` (`steer`, `followUp`, or `aside`)

`runCommands: false` skips MCP prompt commands but still expands file commands and prompt templates. `expandPromptTemplates: false` bypasses all four expansion stages. Normal user prompts then undergo model-mention expansion and magic-keyword matching; synthetic prompts do not trigger magic notices.

This is why built-ins reserve their names before file commands are considered and slash command expansion sits before prompt-template expansion.

## 6) Expansion semantics for file-based slash commands

`expandSlashCommand(text, fileCommands)` behavior:

- only runs when text begins with `/`
- splits the command name at the first literal space after `/` (tabs/newlines do not delimit the name)
- parses args from remaining text via `parseCommandArgs`
- finds exact name match in loaded `fileCommands`
- if matched, applies:
   - positional replacement: `$1`, `$2`, ...
   - slice replacement: `$@[start]` / `$@[start:length]` using 1-based positions
   - aggregate replacement: `$ARGUMENTS` and `$@`
   - template rendering via `prompt.render` with `{ args, ARGUMENTS, arguments }`
   - inline-argument fallback append when the template did not use an inline argument placeholder

### `parseCommandArgs` caveats

The parser is simple quote-aware splitting:

- supports `'single'` and `"double"` quoting to keep spaces; a quote delimits when it starts an argument or follows an option `=`, and a matching quote ends one (followed by a space, tab, or end of input)
- strips quote delimiters; other quote characters, such as apostrophes in `user's` or `don't`, stay literal
- does not implement backslash escaping rules
- a leading quote with no matching closing quote is literal, not an error
- empty quoted arguments are discarded in this default, non-strict parsing mode

Argument substitution is one pass over the template; dollar placeholders inside argument values are not substituted again. Missing positional values, zero start/length slices, and out-of-range slice starts render as empty strings.

## 7) Unknown `/...` behavior

Unknown slash input is **not rejected** by core slash logic.

If no built-in, MCP prompt, or file command handles it, `expandSlashCommand` returns the original text and the literal `/...` prompt proceeds through prompt-template expansion and LLM delivery.

TUI and ACP/RPC dispatch the shared built-in registry before `session.prompt(...)`. A TUI-only built-in is not advertised or handled in ACP, so an otherwise unhandled spelling can still fall through as ordinary prompt text there.

## ACP/RPC availability

`buildAvailableSlashCommands(...)` publishes commands first-wins in this order: text-capable built-ins, optional skill commands, MCP prompt commands, then discovered Markdown commands. Built-in primary names and aliases are reserved. The same file-command load updates the session expansion set.

## 8) Streaming-time differences vs idle

## Idle path

- `session.prompt("/x ...")` runs command pipeline and either executes command immediately or sends expanded text directly.

## Streaming path (`session.isStreaming === true`)

- `prompt(...)` still runs MCP/file/template transforms first
- then requires `streamingBehavior`:
   - `"steer"` -> queue interrupt message (`agent.steer`)
   - `"followUp"` -> queue post-turn message (`agent.followUp`)
   - `"aside"` -> inject at the next step boundary without interrupting an in-flight tool batch (a running interruptible `wait` ends)
- if `streamingBehavior` is omitted, prompt throws an error

### Important command-specific streaming behavior

- MCP prompt commands are resolved before delivery, including during streaming.
- `steer(...)`/`followUp(...)` helper methods expand prompt templates but do not run MCP prompt commands or expand file commands. Use `prompt(..., { streamingBehavior })` for the full command pipeline.
- Compaction queue replay uses `isKnownSlashCommand(...)` to decide whether queued entries should be replayed via `session.prompt(...)` (for known slash commands) vs raw steer/follow-up methods.

## 9) Error handling and failure surfaces

- Provider load failures are isolated; registry collects warnings and continues with other providers.
- Invalid slash command items (missing name/path/content or invalid level) are dropped by capability validation.
- Frontmatter parse failures:
   - items explicitly marked `level: "native"` and bundled templates: fatal parse error bubbles
   - discovered user/project commands (including the native OMP provider): warning + fallback key/value parse
- MCP prompt-command failures are reported without treating the command text as a normal prompt.

## 10) Built-in command note: `/pause`

`/pause` (host interactive sessions only) holds agents at safe boundaries; in-flight calls finish. The screen counts draining turns and running jobs; parked or finished turns stop counting. When both counts reach zero, it hides the rows and signals readiness.

The interrupt key (Esc by default), Enter, Space, or Ctrl+C resumes; Ctrl+C does not abort agents.

## 12) Bundled command note: `/annotate`

`/annotate` lets the operator attach notes to a diff or text before the agent acts. With no argument it opens a source menu.

| Command                         | Source                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `/annotate code-review [focus]` | Local base-branch, working-copy, or commit diff, a GitHub PR, or a GitLab MR |
| `/annotate last`                | Latest non-empty assistant reply on the active branch                        |
| `/annotate session`             | A message or block picked in the `/copy` selector                            |
| `/annotate path/to/file`        | Text read from a file                                                        |
| `/annotate "text"`              | Literal text                                                                 |

`/copy` and `/annotate session` use the same picker. Highlight a message and choose **Blocks** in Tern (or press Right) to browse its blocks. Choose **Copy** or **Select** (or press Enter) to accept the highlighted message or block. When Tern has room for a side preview, you can also click a preview section to accept its full text and close the picker.

The whole remainder after `/annotate` is one source specification and is
received verbatim as `rawArgs`:

- A remainder wrapped in matching `"` or `'` is literal text; only the outer pair is stripped and the interior is kept byte-for-byte.
- Unquoted `last`, `session`, and `code-review …` select those modes. To annotate a file whose path starts with one of these words, prefix it with `./` (for example `/annotate ./code-review notes.md`).
- Anything else is one file path, spaces included, resolved with `resolveReadPath` against the live session cwd. Missing or non-regular paths notify and never fall back to literal text.

Argument completion offers the modes, a `./` file-path starter, and a quote
starter. File suggestions follow the live session cwd after `/move` and `/wt`.

The annotation pane syntax-highlights supported file types, selected code blocks with a known language, and diff contents in ANSI terminals and Tern. In ANSI, added and removed code keeps a distinct background tint even when syntax colors are active. Line notes still refer to the original source line or old/new diff line, including when the display wraps.

**Code review.** The menu lists up to three GitHub PRs or GitLab MRs referenced in the conversation, then the local diff kinds. `/annotate code-review` takes the same arguments as `/review`; a ref or `#N`/`!N` skips the menu. The diff is resolved once in the review checkout and frozen; the overlay and reviewer prompt use the same snapshot and exclusion rules. The overlay offers **Continue with LLM review** (submits the `/review` prompt with the notes as operator focus) and **Paste annotations into prompt**. Both include the optional `[focus]` text. Nothing is posted to GitHub or GitLab.

Without an interactive UI, `code-review` delegates to `/review` instead of opening the annotation overlay; text-source annotation refuses to send a message.

**Text sources.** Feedback is always pasted into the composer, never submitted. A local file is referenced, not embedded: each note becomes a `path:line — note` line (`path — note` for a general note). Literal sources are embedded verbatim. The latest reply is referenced as "your last reply" and only the annotated lines are quoted. An older session prose message longer than 1,000 characters is condensed by one call to the current session model (its credentials, no fallback model); if that call fails or returns an unusable result, the full source is embedded with a warning.

**ANSI layout.** Diff and text source lines hard-wrap by terminal cells, preserving indentation, expanded tabs, internal/trailing spaces, empty lines, and intact graphemes rather than wrapping prose words. Diff continuation rows align with the content, with foreground styling closed on each physical row; every continuation retains the same original logical note anchor. PgUp/PgDn page through visual rows, and `g`/`G` reach the beginning/end, including continuations of a single long source line. A focused truncated filename floats over existing rows without reflowing the file list, moves upward if needed to fit, and collapses when focus leaves. Paths taller than the whole pane show an explicit omission marker and retain the filename suffix. Like ask-tool notes, the note editor follows the configured terminal hardware-cursor preference, using the terminal's native cursor when enabled and a software cursor when disabled. The final glyph stays visible at the exact text width; the first overflow glyph wraps.

**Overlay keys.** `a` adds a line note, `A` a whole-file/whole-text note, `e` edits the note(s) at the cursor (with a chooser when several apply), `u` undoes the last add/edit/delete. The external-editor key (`app.editor.external`, Ctrl+G by default) opens `$VISUAL` or `$EDITOR`. While writing a note, it replaces the draft without saving it. Otherwise, for a file source it edits the file in place and re-reads it; for a typed prompt it replaces the text the paste uses; for a local diff review (not a PR) it opens the current file from the repository root, and the review still uses the frozen snapshot. Session messages are not editable, since the paste omits or summarizes them and notes on edited text would quote lines the model never sees. After a source edit, a line note whose quote still matches its row is kept; a quote that moved to exactly one row is retargeted; any other line note is dropped and undo history is cleared. A non-zero editor exit warns but still uses what the editor saved. In the note editor, Enter saves, Shift+Enter inserts a newline, Escape discards the draft. Notes are trimmed on save; saving an empty edit deletes the note, and an empty new note is ignored. Line anchors (quoted source line, diff hunk header and raw row) are kept exactly.

## 13) Built-in command note: `/plan-review`

`/plan-review` reopens the Plan Review overlay for the latest plan (plan mode only). In the Contents sidebar `a` annotates the selected section; in the plan body `a` annotates the top visible line. `e` edits the annotation(s) at that section or line (with a chooser when several apply) and `u` undoes the latest section deletion or annotation change. The note editor behaves like `/annotate`'s: Enter saves, Shift+Enter inserts a newline, Escape discards the draft, the external-editor key replaces the draft without saving, and saving an empty edit deletes the annotation.

The decision options are the approval choices and **Save**, which writes the plan to a chosen path, reports the destination, and leaves the review open (plan mode and the session stay as they are). **Refine plan** appears only while the plan has feedback (annotations or deleted sections); it is then the first, preselected option and re-prompts the model with that feedback.

Under Tern the plan is one editable document: double-click edits it in place (edits are mirrored to the plan file and annotations follow their text), and selecting text offers a Comment bubble whose comments become Refine feedback (`> "quote"` then the note, under the section heading). Below it a dock holds the Approve split button (Refine while the plan has comments; its menu lists every approval choice), the execution model chip, Save and Cancel; Enter runs the main button, ←/→ change the model, ↑/↓ walk the Contents (hidden while the plan has comments). Older Tern builds keep one Markdown block per section and the option bar.

## 14) Built-in command note: `/context`

`/context` opens a read-only Context Viewer over a snapshot of the active system prompt, loaded instruction files and skill listings, tool definitions, and messages, with estimated tokens per entry and per category. The snapshot is taken on open and does not refresh; close and reopen to update. Messages go through the same per-message conversion as `convertToLlm`, with steering wrapped by `wrapSteeringForModel` and provider refusals dropped as live replay drops them, but not image blocking, obfuscation, request normalization, provider encoding, or provider transforms, so content and token counts can differ from the provider request.

Instruction files and skill listings stay in the provider-facing system prompt but are shown in their own categories, also under a literal custom prompt or a custom template. `buildSystemPrompt` renders its blocks with `prompt.renderTracked`, passing the context file and skill objects as tracked items: the template engine records the output range of every `{{#each}}` iteration over one of them, and each iteration that covers whole lines is formatted on its own and joined into the formatted template as one block, so its block index and range are known by construction. The session commits these sources together with the base prompt (rebuilds, prepared commits, and session-switch rollback). When the viewer opens, it attributes the sources of every block that is unchanged at the same index in the effective prompt. System Prompt entries show an attributed source as a `[Shown in <category>: <source>]` marker at its original position, colored with that category's theme color; markers carry no tokens. Sources in a block that changed or moved after the build stay in System Prompt, and the Overview says how many instruction files and skills stayed there because the prompt changed after it was built; a `systemPrompt` callback that appends to block 0 leaves every skill there. An iteration inside a helper block such as `{{#list}}`, sharing a line with other text, or inside a code fence the template opened is formatted in place and not attributed, so that source stays in System Prompt without a note. The status line's context breakdown counts Instruction files and Skills through the same attribution (`claimPromptSources` in `packages/coding-agent/src/session/context-usage.ts`), so its figures match `/context`. A file that leaves a code fence open has it closed at its end, so the rest of the prompt is formatted as usual.

Estimate rules: Overview category and per-tool rows split the reported Used total by each row's estimated share, while entry headers show their own unscaled estimates, so the entries in a category need not add up to its Overview row; the Overview notes this under its legend. Multiple thinking blocks in one message share a total shown on a group heading, and grouped entries show `—`; empty interrupted thinking without usage shows `N/A · Interrupted`, not zero. Search calls and results appear in Tool Calls and Tool Output as JSON; opaque provider data (thinking signatures, `encrypted_content`, `encrypted_index`) is shown only as its size, such as `signature · 1,024 chars`, while still counted.

Navigation uses the `tui.select.*` bindings: up/down select and scroll, confirm opens an entry, cancel goes back or closes, and page up/down scroll full-content view (see [keybindings](./keybindings.md)). In Tern, click selects, double-click opens, and the mouse wheel scrolls. Categories without entries cannot be opened. Opening the viewer does not submit the composer draft or interrupt a background turn.

## 15) Bundled command note: `/review`

`/review` does not run a reviewer itself. It builds a prompt and returns it to the main session, which then calls the `task` tool with `agent: "reviewer"`. The reviewer is an ordinary task agent, so discovery, model routing, and spawn limits follow [Task agent discovery](./task-agent-discovery.md).

**Target.** `/review [<dir>] [<ref> | #N | !N] [instructions]`. A ref is a GitHub PR URL, `pr://owner/repo/N`, `owner/repo#N`, a GitLab MR URL, or a fully qualified `mr://host/group/project/iid`; it needs no checkout, and the remaining words become extra instructions. URL and scheme refs count anywhere in the arguments; `owner/repo#N` only in the leading position, so prose citing a related PR stays an instruction. A first argument shaped like a path (`.`, `..`, `~`, absolute, or starting with one of those plus a separator) that is an existing directory names the review checkout instead of the session cwd; any other path stays instruction text. Directly after it (or first, without one), `#N` is a GitHub PR and `!N` a GitLab MR in that checkout's repository; later `#N` text stays an instruction.

**Menu.** Without a ref, an interactive session opens a Review Mode menu: up to three PRs or MRs mentioned in the conversation, a base branch, uncommitted changes, a specific commit, a specific open PR or MR, and custom instructions (the last only when no extra instructions were given). The open PR/MR picker searches the forge as you type (from two characters, after a pause), loads further pages through **Load more…**, and offers `#N`/`!N` or a pasted PR/MR reference directly. When the checkout is outside any repository, the local and open-PR choices first ask for one of its direct child repositories. A local review whose checkout differs from the session cwd names the repository root in the prompt, because diff paths are relative to it and reviewer tasks start in the session cwd. Without a UI and without a ref, the prompt asks for one reviewer task over recent code changes.

**Fan-out.** The prompt asks for one reviewer task when the diff has fewer than 100 changed lines or at most two files. Larger diffs ask for more reviewers, up to 16 once a diff reaches 5000 changed lines, grouped by locality. A diff over 50,000 characters or 20 files is not inlined. The prompt then carries a short preview per file and tells each reviewer to read its own diff.

**Result.** The bundled `reviewer` declares this `output` schema in its frontmatter:

| Field | Type | Meaning |
| ----- | ---- | ------- |
| `overall_correctness` | `correct` or `incorrect` | Whether the change has bugs or blockers |
| `explanation` | string | Verdict summary, 1 to 3 sentences |
| `confidence` | number, 0.0 to 1.0 | Confidence in the verdict |
| `findings` (optional) | list | One entry per issue: `title`, `body`, `priority` (0 blocks release to 3 nice to have), `confidence`, `file_path`, `line_start`, `line_end` |

The schema applies only to structured runs: `task.structured` on, or `structured: true` in the agent definition. The bundled `reviewer` does not set `structured`, so with the default `task.structured: false` the task result is the reviewer's final message as text. The `/review` request also asks reviewers to report through incremental `yield` sections, and the `yield` tool exists only on structured runs. See [model and structured-output precedence](./task-agent-discovery.md#model-and-structured-output-precedence).

**Replacing the reviewer.** `/review` looks the agent up by name, so any task agent whose frontmatter has `name: reviewer` replaces the bundled one. The first match wins in this order:

1. nearest project `.omp/agents/*.md`
2. user `~/.omp/agent/agents/*.md`
3. other supported filesystem agent definitions
4. the bundled `reviewer`

The name comes from the frontmatter, not the file name. The replacement is the whole definition. Nothing merges with the bundled file, so restate `tools`, `spawns`, `model`, and `output` if the replacement needs them. To change only the model, set `task.agentModelOverrides.reviewer` instead. See [task agent discovery](./task-agent-discovery.md) and [merge and collision rules](./task-agent-discovery.md#merge-and-collision-rules).

```md
---
name: reviewer
description: Review a change against the team rubric.
tools: read, grep, find, bash
model: "@slow"
autoloadSkills: [team-review-rubric]
---

Apply the rubric from the loaded skill. Report only issues introduced by the patch.
```

**`autoloadSkills` and `spawns`.** The bundled `reviewer` sets no `autoloadSkills` and sets `spawns: scout`.

- `autoloadSkills` names skills from the parent session. Each one is injected as a hidden message before the reviewer's first prompt, like `/skill:<name>`. A name the parent does not know is ignored.
- `spawns` limits which agents the reviewer may start with `task`. `scout` allows only an agent named `scout`, `*` allows any agent, and omitting it (with no `task` in `tools`) gives no spawning. When `tools` is declared and `spawns` is set, `task` is added to the tool list. At the maximum recursion depth `task` is removed and spawning is off.
