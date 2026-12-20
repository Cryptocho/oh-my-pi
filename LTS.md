# OMP LTS fork maintenance notes

This repository is Zhichen's long-lived local OMP fork, based on upstream
`v19.8.4` (branch `lts`, starting commit `8894f6f8e1`). It intentionally does
not track upstream `main`; take only reviewed fixes that matter to this fork.

## Current environment

- OS: Gentoo Linux x86_64, Wayland.
- Runtime: Bun `1.5.0` (`9749a871a`), kept on purpose.
- Checkout: `/home/cryptocho/workspace/oh-my-pi`.
- Global launcher: `~/.bun/bin/omp` is a symlink to
  `packages/coding-agent/scripts/omp`, which runs this checkout's TypeScript
  sources directly. Editing TypeScript only requires restarting `omp`.
- Personal state lives in `~/.omp` (config, credentials, sessions, memories,
  extensions, caches) and is compatible with this fork. Do not replace it with
  another global package install.

## Compatibility notes

### Bun 1.5 legacy Pi import shim (#23416)

Bun 1.5 also dispatches runtime `onResolve` hooks for bare package lookups.
Before the fix, OMP's legacy Pi compatibility hook rewrote host imports of
`@oh-my-pi/pi-ai` to `legacy-pi-ai-shim.ts`, and host startup failed with
`Export named 'streamSimple' not found`.

Backported upstream commit `3205060a3f3d2e6073acc20fd2e074853817100e`
("scoped legacy pi resolution to extension graphs"). The hook now only rewrites
TypeBox/Pi imports whose importer belongs to a loaded legacy extension graph.
Regression coverage is in
`packages/coding-agent/test/extensibility/legacy-pi-canonical-require.test.ts`
and `legacy-pi-inplace-load.test.ts`.

### Independent subagent reasoning effort (#23602)

Upstream `v19.8.5` added `parentEffortCeiling` (commit `2a37f428c5`), capping a
subagent's effort at its parent's effective effort. This fork stays on the
`v19.8.4` behavior where it does not exist: a subagent's explicit configured
model level is respected independently of the parent.

Zhichen's typical config remains valid:

```yaml
modelRoles:
  default: openai-codex/gpt-6.3-astra:medium
  task: openai-codex/gpt-6-luna:xhigh
defaultThinkingLevel: auto
task:
  enableEffort: false
  showResolvedModelBadge: true
```

`task.maxEffort`, `task.maxEffortByModel`, model capability clamps, effort hints,
fallback, revive, and `auto` behavior remain in place. Regression coverage pairs
`packages/coding-agent/test/task/executor-pass-through.test.ts` (explicit role
suffix precedence) with
`packages/coding-agent/test/task/structured-subagent.test.ts`, which spawns from
a real medium parent session through the task tool and asserts no parent-effort
cap reaches the executor. Do not merge the upstream parent-cap commits without
reworking them for this fork.

### Local source setup and `bun link`

`bun --cwd=packages/coding-agent link` creates a global package entry and a
`$BUN_INSTALL/bin/omp` symlink. Re-running it fails with `EEXIST` once the
source wrapper owns that path, and it leaves a duplicate global copy.

`bun setup` now runs only:

1. `bun install`
2. `bun run build:native`
3. `sh scripts/link-omp.sh` (idempotently links `~/.bun/bin/omp` to this
   checkout's wrapper)

No global `@oh-my-pi/*` package is required. The old bun global install
(`@oh-my-pi/pi-coding-agent`, `@oh-my-pi/pi-natives`, and the platform leaf)
was removed; the unrelated `@opencode/cli` global package was kept.

The wrapper starts Bun from `~/.omp/.dev-cwd` and restores `OMP_LAUNCH_CWD`
before OMP reads the project directory, so foreign `bunfig.toml` preloads do
not run and project/config discovery still uses the directory `omp` was
launched from.

### Update safety for a source checkout

OMP's startup update check and background auto-update already skip source
checkouts (`isSourceCheckout()`). In addition, `omp update` now refuses to
install an official release over a source checkout and points to git +
`bun setup`; `omp update --plugins` still upgrades plugins normally. Model
catalog updates, provider features, and plugin management are untouched.

### Selected upstream fixes backported from v19.8.5/v19.8.6

Only targeted fixes were taken onto the v19.8.4 base; upstream `main` was not
merged:

- Retry/stream fixes: `7f5e4b9229`, `df3128f087`, `21e3e5a033`.
- Restore, wait and goal-tool fixes: `be816475a0`, `d440074365`.
- Bun 1.5 compile/type and formatting fixes: `7ab44ae5d2`, `413c7acb95`.
- Context meter, browser target, LSP, streaming output and SQLite read fixes:
  `e9cc83b83b`, `398bb1ad9a`, `fb570961ff`, `63506a4795`, `7739966d35`,
  `a0268dd592`.
- Image-budget/prompt-cache stability fixes: `9b0636757f` (with regenerated
  catalog rules), `ffcfb95ef4`, `fa42b655ce`.

The upstream `parentEffortCeiling` commits (`2a37f428c5`, `3c235b7c4d`) remain
intentionally excluded.

## Verification

Commands used to validate this environment:

```sh
bun setup                 # run twice; must stay idempotent
omp --version
omp render-system         # from repo and from a plain project dir
omp --mode rpc --no-ui --no-session  # send get_state over stdin
omp update --check        # must refuse official app update
bun test packages/coding-agent/test/extensibility/legacy-pi-canonical-require.test.ts \
  packages/coding-agent/test/extensibility/legacy-pi-inplace-load.test.ts \
  packages/coding-agent/test/task/executor-pass-through.test.ts \
  packages/coding-agent/test/task/structured-subagent.test.ts \
  packages/coding-agent/test/update-cli.test.ts
```

From the repo, `omp render-system` includes the project `.omp` skills, rules,
context, and the project `tui` tool command; from a plain directory it does not.
RPC `get_state` reports the configured default model and thinking level.

## Routine maintenance

- **TypeScript edits:** edit files in this checkout and restart `omp`; no
  build step is needed for TS.
- **Rust/native edits:** run `bun run build:native` (or `bun setup`).
- **Upstream fixes:** add/fetch upstream and inspect a specific commit; prefer
  small backports with their regression tests instead of merging `main`.
- **Dependencies:** update with Bun in this repo (`bun install`), then re-run
  `bun setup`; keep Bun 1.5.0.
- **Do not** run `bun --cwd=packages/coding-agent link`, the official binary
  installer, or `omp update` against this checkout. Re-link with
  `sh scripts/link-omp.sh` if needed.

## Known limitations

- Official OMP app self-updates are intentionally unavailable for this source
  checkout; update through git instead.
- Upstream's parent-effort cap is intentionally not backported (see above).
- `bun check` still reports pre-existing unused `@ts-expect-error` directives in
  untouched files (such as `eval/touch-hook/stage.ts`, `archive/prelude-definition.ts`
  and `mcp/eval-namespaces.ts`). The `session-move-notice.ts` template error was
  fixed by the `413c7acb95` backport. `bun run check:tools` and the affected
  test suites pass.
