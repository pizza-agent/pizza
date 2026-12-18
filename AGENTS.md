# AGENTS.md — Development guide for agents working on Pizza

Pizza is an event-driven agent runtime. Everything (messages, tool calls, file
edits) is an event in an immutable SQLite EventStore; the UI, the LLM context,
and the session tree are projections of that log. There is exactly one model-facing
tool: the CLI tool (`_read`, `_write`, `_edit`, shell commands, …).

## Repo layout

```
src/               Core agent runtime (TypeScript, Node/Bun)
  core/            EventStore, reactors, session logic
  builtin-skills/  Skills shipped inside the binary (synced to dist on build)
  modes/           CLI modes (interactive TUI, print, rpc, gateway, …)
packages/          Supporting TS packages: cli, tui, gateway, rpc, protocol,
                   channels, http-bridge, pty
apps/
  desktop/         Tauri v2 desktop app (Rust shell + web frontend)
  web/             Web frontend (Vite + SolidJS, own package.json/node_modules)
infra/
  website/         Marketing/docs site
  mcp-oauth/       Cloudflare Worker OAuth broker
scripts/           Build/release/utility scripts (*.mjs, *.sh)
test/              Vitest tests, mirrors src structure; test/stubs/ holds
                   @tauri-apps/* stubs so root tests can load web sources
```

## Common commands

```bash
npm ci                     # install (use ci, not install, for reproducibility)
npm run dev                # tsc --watch for fast TS iteration
npm start                  # run the CLI from dist/ (build first)

npm test                   # offline test suite (PIZZA_OFFLINE=1, single fork)
npm run test:online        # includes network-dependent tests
npx vitest --run test/foo.test.ts   # run one test file

npm run build              # compile TS -> dist/
npm run dev:desktop        # run desktop app in dev mode
```

Tests are serial by design (`--no-file-parallelism`, single fork). Do not
"fix" that parallelism without checking for port/DB collisions first.
`PIZZA_OFFLINE=1` must stay set for the default suite; tests that need the
network belong in `test:online`.

## Desktop builds & macOS signing

macOS TCC (Accessibility/Screen Recording) grants anchor to the **code
signing identity**. Adhoc-signed builds never match the user's grant, so
`_desktop` (computer use) is dead and every rebuild invalidates grants.
Everything must ship signed with the stable self-signed cert
**"Pizza Local Signing"** (identity `ai.pizza.gui`):

```bash
npm run build:desktop        # CI release path. Signs dist/ binaries in-build
                             # (scripts/sign-dist-macos.sh) and tauri signs the
                             # bundle via signingIdentity in tauri.updater.conf.json
npm run build:desktop-local  # local builds: same chain + re-signs the final
                             # bundle afterwards (scripts/sign-desktop-local.sh)
```

Rules:

- **Never reintroduce `codesign --deep` alone** — it does not re-sign nested
  adhoc binaries (agent-desktop, helpers, dylibs). Sign inside-out, every
  Mach-O. Both scripts already do this correctly.
- After installing a freshly built app locally, fully restart it (Cmd+Q) for
  TCC to evaluate the new binary. The gateway daemon (`--mode gateway`) can
  outlive app restarts; if `_desktop status` still shows denied after a
  correct re-sign, kill leftover `pizza` backend processes and retry.
- tauri.conf.json version, Cargo.toml, Cargo.lock, package.json and
  apps/web/package.json versions must stay in sync — use the bump script.

## Version bump & release

```bash
node scripts/bump-version.mjs patch   # or minor / major / x.y.z
```

This updates package.json, package-lock.json, dist/package.json,
apps/desktop/tauri.conf.json, apps/desktop/Cargo.toml+lock, apps/web/package.json.

Release flow:

1. Bump version, commit, push to main.
2. Create/publish a GitHub release → `release.yaml` publishes to npm,
   `desktop-release.yaml` builds mac/win/linux desktop artifacts.
3. Desktop CI needs secrets: `TAURI_SIGNING_PRIVATE_KEY(+PASSWORD)` (updater
   signatures) and `MACOS_SIGN_CERT_BASE64` / `MACOS_SIGN_CERT_PASSWORD`
   (the self-signed identity p12; CI fails loudly if missing).

## Conventions

- TypeScript: strict, ESM. Tabs for indentation in TS/JS/JSON files.
- Rust (apps/desktop): `cargo fmt` + `cargo check` run in CI; keep it clean.
- Web (apps/web): own npm project — `npm install && npm run lint && npm run build`
  inside `apps/web` must pass (CI wipes and reinstalls its node_modules).
- Commits: conventional commits (`feat:`, `fix:`, …). Do not add
  Co-Authored-By trailers manually — the runtime appends them.
- Pull requests are merged with **squash merge** (`gh pr merge --squash`),
  never a merge commit — main stays linear, one commit per PR.
- The CLI is the product's only tool surface: prefer adding/adjusting CLI
  commands over new bespoke tool schemas.
- EventStore is append-only; never mutate or rewrite historical events.
  Schema changes go through migrations, not edits.