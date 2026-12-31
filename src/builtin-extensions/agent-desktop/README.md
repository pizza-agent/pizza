# agent-desktop (built-in extension)

Optional native desktop control for Pizza. It wraps the
[agent-desktop](https://github.com/vercel-labs/agent-desktop) CLI
(Apache-2.0, docs at https://agent-browser.dev/desktop) as an execution
tool. Pizza keeps planning, retry, pause, resume, and approval. agent-desktop
has no model loop, and this extension does not add one.

Prefer `_browser` / the `agent-browser` built-in for web pages. `_desktop`
may also drive a browser window when that is the better path.


## Enable

Desktop control ships with Pizza and is enabled by default. Open **Settings → Customize → Extensions → Desktop control** to switch it off or on. In the CLI, use `pizza builtin disable agent-desktop` or `pizza builtin enable agent-desktop`.

Pizza includes `agent-desktop@1.3.1`. A separate global installation is unnecessary. Older releases used a separate `pi-computer-use` package. Pizza no longer loads that package from `~/.pizza/agent/computer-use/pkg`.

### Permissions

On macOS 13 or later, open the desktop control card or use `/desktop status` to check permissions.

1. Allow Accessibility for Pizza to inspect controls, click and type. When running the CLI in a terminal, macOS may identify the terminal as the requesting app. Use `/desktop permissions` to open settings.
2. Allow Screen Recording only for screenshots. Use `/desktop permissions screen` to open its settings.
3. Return to Pizza and choose **Recheck**. Quit and reopen Pizza if macOS requests it.

The signed app includes the CLI, native library and helper. Upgrades with a compatible Developer ID normally retain permissions. Switching from a development or self-signed build can require new grants.

### Updates

The in-app updater waits for busy agents, stops the gateway and asks the matching desktop worker to exit before replacing the bundle. If a desktop action is still running, wait for it to finish and retry. The next desktop request starts a fresh worker. Workers are isolated by installation, version and agent directory and stop after 15 idle minutes. Releases predating this shutdown mechanism may leave an older process running until logout. Current releases use a separate connection.

Windows (UI Automation, Windows 10 1809+, interactive desktop, no grant
dialog, UIPI blocks cross-integrity input) and Linux (AT-SPI, Ubuntu 24.04+,
graphical session) use the same commands when the CLI is installed. They are
not the primary path: `/desktop status` prints the platform limits instead of
pretending the macOS guide applies.

## What the model calls

Start with a snapshot scoped to the named app. Use one command per `cli` call.
Add `-i` to show only interactive controls. Omit it to read dialog text or status messages.

```text
_desktop snapshot --app Notes -i --compact
_desktop click @<snapshot>:eN
_desktop type @<snapshot>:eN "text"
```

When a snapshot identifies several distinct controls and the next actions
are low risk and predictable, use up to six refs from that snapshot in
separate `cli` calls in the same assistant response.
Pizza executes them in order, checks each target against
the updated window, and skips the remaining desktop calls on failure.
Pause to inspect the new state when a later decision depends on the result.
If the action reports `retry=unsafe`, verify its effect with a read-only
observation. An unchanged tree can reflect a delayed update.

For a closed menu and an exact, low-risk choice requested by the user,
only the opener needs to be visible. For example, if View is a button
and the user asks for View → Grid, issue two separate `cli` calls in the
same response, in this order.

1. `_desktop click @s1:e2 --no-observe`
2. `_desktop click --app "App Name" --surface menu --target "menuitem:Grid"`

Use the app and opener ref from the snapshot. The second call uses a fresh
menu snapshot. Pizza waits locally for a unique enabled menu item and
observes the window after selection.
Skip the opener when the menu is already open. If the user only wants
to see the choices, or the choice depends on new information, inspect
the menu with `_desktop snapshot --app "App Name" --surface menu --compact`.

Pizza keeps one agent-desktop session per workspace. Refs belong to the
workspace and thread that captured them. After `_desktop invalidate` or a
`STALE_REF` error, take a fresh snapshot before continuing.

Send, pay, delete, quit, notification actions, and controls whose accessible
name matches those verbs wait for Pizza's runtime approval even when safe
mode is off. `_desktop batch` and held keys (`key-down`, `mouse-down`, …) are refused
so they cannot skip that check.

Typed text and clipboard writes are stashed outside the event log. The log
records a desensitized `DESKTOP_ACTION` (action, outcome, app, snapshot id,
artifact path) and does not store the vendor envelope, passwords, cookies, or
screenshot bytes.

The published `agent-desktop` package contains the native binaries for macOS,
Windows, and Linux (about 32 MB unpacked). npm installs that one package on
darwin, win32, and linux. The desktop app build copies only the current
platform binary and its helper next to the Pizza executable.

## Tests

`test/agent-desktop-simulator.ts` is a fake agent-desktop CLI. It returns
JSON envelopes, session ids, snapshot refs, and permission, stale, and
session-ended errors. `test/agent-desktop.test.ts` drives `_desktop` through
that simulator and checks that the bundled package resolves without PATH.
It does not click a real desktop. A real macOS Accessibility session is still
required before trusting live clicks, typing, or screenshots.
