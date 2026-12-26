The `memory://` protocol exposes local Markdown memory documents when `memory.backend=local`:

- `memory://global` reads the global document.
- `memory://root` reads the current project's document.
- `memory://root/MEMORY.md` and `memory://root/learned.md` remain readable as preserved legacy project files when present.
- `memory://root/memory_summary.md` remains readable as an old generated artifact, but is not part of the active document fallback.
- `memory://root/skills/<name>/SKILL.md` reads an existing managed skill.

Use memory URLs to inspect the full document when the injected snapshot is abbreviated. The global namespace exposes only its document; it does not expose the surrounding state directory.
