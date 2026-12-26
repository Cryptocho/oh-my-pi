# Memory

Memory is off by default. `memory.backend` supports `off` and `local`:

| Value | Behavior |
| --- | --- |
| `off` | No memory subsystem runs. |
| `local` | Maintains one global Markdown document and one Markdown document per project; both are included in the prompt within a shared token budget. |

Enable local memory in `config.yml`:

```yaml
memory:
  backend: local
autolearn:
  enabled: true
```

## Documents and scope

Local memory has two scopes:

- **Global** — `~/.omp/agent/memories/global.md`, recalled in every project.
- **Project** — `~/.omp/agent/memories/<encoded-project-cwd>/memory.md`, recalled only for that exact project working directory.

The agent-directory path follows the configured profile and `PI_CODING_AGENT_DIR` overrides. `memory://global` reads the global document; `memory://root` reads the current project's document. `memory://root/...` addresses files beneath that project's memory directory.

When the new project `memory.md` does not exist, local memory can read the preserved `MEMORY.md` and `learned.md` files as legacy input. A newly created empty `memory.md` is an explicit reset marker and prevents those legacy files from being injected. Enabling the new backend does not delete or rewrite legacy files.

Memory is heuristic context, not authority. Verify time-sensitive or repository-specific claims against current project state and user instructions.

## Capturing and applying changes

With `autolearn.enabled: true`, the `learn` tool accepts a durable memory change and its required scope (`project` or `global`). The change is sanitized and queued; a successful tool response means it was queued, not yet applied. A background editor uses the `memory` model role to update the selected Markdown document. Each edit is isolated to that document and its scoped changes, without the main session's conversation history or tools.

The current conversation uses a stable document snapshot. Queued edits become available after the background editor applies them and a later prompt snapshot is built, such as in a new session. The `memories.summaryInjectionTokenLimit` setting bounds the combined global/project prompt content.

A `learn` call may also create or update a managed skill under `<agent-dir>/managed-skills`; managed skills are separate from memory documents. Use `/skills learned` to review them and `/skills forget <name>` to delete one.

## `/memory` command

| Command | Effect |
| --- | --- |
| `/memory view` | Show the current global and project memory prompt content. |
| `/memory clear` | Clear the current project's document and queued changes. |
| `/memory clear global` | Clear the global document and queued changes. |

## Configuration

| Setting | Default | Description |
| --- | --- | --- |
| `memory.backend` | `off` | Select `off` or `local`. If unset, legacy `memories.enabled: true` migrates to `local`, and `false` migrates to `off`. |
| `autolearn.enabled` | `false` | Enables the `learn` tool and managed-skill guidance. |
| `memories.summaryInjectionTokenLimit` | `5000` | Shared approximate token cap for the global and project documents injected into the prompt. |
| `modelRoles.memory` | unset | Model role used by the background memory editor. |
