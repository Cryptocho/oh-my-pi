# @oh-my-pi/pi-coding-agent

Core implementation package for the `omp` coding agent in the `omp` monorepo.

For installation, setup, provider configuration, model roles, slash commands, and full CLI reference, see:

- [Monorepo README (local)](../../README.md)
- [Monorepo README (GitHub)](https://github.com/can1357/oh-my-pi#readme)

Package-specific references:

- [CHANGELOG](./CHANGELOG.md)
- [MCP configuration guide](../../docs/mcp-config.md)
- [MCP runtime lifecycle](../../docs/mcp-runtime-lifecycle.md)
- [MCP server/tool authoring](../../docs/mcp-server-tool-authoring.md)
- [DEVELOPMENT](./DEVELOPMENT.md)

## Bash visualization

Embedded-shell calls default to Python-like **Pseudo**; switch to **Raw** for the original command. Syntax appears incrementally as the shell compiles it. Active commands retain their colors while inactive code fades; only failures get `×`. Values appear beside each variable's latest observed setter.

In Tern, the toggle and menu stay in the command segment; replay controls live in the inspector. In the inspector, `v` toggles Raw/Pseudo; `c/i/d/e/u` toggle color, inline variables, idioms, effects and embedded programs; `s` splits original/Pseudo. Space plays or pauses retained execution, arrows step, `r` resets, `l` returns live, and `−/+` changes speed. Escape closes.

Replay retains up to 20,000 records, 2 MiB output and 8 MiB payload; evictions are indicated. Effect badges are heuristic, not safety guarantees. Remote-script interiors are marked untraced; PTY/user-shell calls keep their plain command view.

## Tool views for other hosts

The package ships `dist/tool-views.js`, a self-contained browser script that registers the `<omp-tool-view>` element and injects its styles. It holds the same tool cards as omp's HTML export, with React included, and nothing else.

The package `exports` cover TypeScript modules only, so resolve the file from the package entry, which works with any `node_modules` layout: `new URL("../dist/tool-views.js", import.meta.resolve("@oh-my-pi/pi-coding-agent"))`. Copy it into your host's assets and load it as a classic script (`<script src="tool-views.js"></script>`, not a module). The styles are injected as an inline `<style>` at the start of `<head>`, so host stylesheets win at equal specificity, and the page's content security policy must allow inline styles. Give each card the tool `name`, its `args` and its `result` through the `data` property; assigning it again re-renders the card. A JSON `payload` attribute is read only when the element connects. The boolean `open` attribute expands the card. Code blocks are syntax-highlighted when the page provides highlight.js as a global `hljs`.

## Memory

Memory is either disabled or uses local project/global Markdown documents. See the [memory guide](../../docs/memory.md).
