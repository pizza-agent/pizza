<p align="center">
	<img src="./resources/banner.png" alt="Pizza — an event-driven agent without while true" width="760" />
</p>

Pizza is an event-driven agent, without `while true`. Every conversation, tool call, and file edit is an event in an immutable log. Your UI, the LLM context, and the session tree are all projections of that log.

[![npm](https://img.shields.io/npm/v/@tomsun28/pizza)](https://www.npmjs.com/package/@tomsun28/pizza)
[![CI](https://github.com/pizza-agent/pizza/actions/workflows/ci.yaml/badge.svg)](https://github.com/pizza-agent/pizza/actions/workflows/ci.yaml)
[![license](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README.zh-CN.md)

[Website](https://pizza.hertzbeat.com/) · [Desktop demo](https://pizza.hertzbeat.com/media/demos/pizza-promo-60s-2026-12-27-3f7c0ddb.mp4) · [Terminal demo](https://pizza.hertzbeat.com/media/demos/pizza-terminal-legacy-2026-11-15.gif)

## About It

### Under the hood

- **Reactor-driven turn cycle**
  Unlike `Pi, Claude Code, and Codex`, Pizza does not run the agent loop as a brittle `while true` loop. Each turn is a state machine driven by an event-handler table. The result: interrupts, retries, parallel tool calls, and mid-turn failures can all be handled reliably.

- **The log is the single source of truth**
  Every message, model call, tool result, and file change is written to an immutable `EventStore` (SQLite). The UI, the LLM context, and the session tree are all live projections of that log. State is no longer hidden in mutable objects — it can be rebuilt, audited, and replayed, because the log is the single source of truth.

- **Only one execution tool — the CLI**
  JSON is program-friendly at the API level but not model-friendly. Pizza aggressively gives the model only one tool: the `CLI Tool`. The model uses it to call `_read`, `_write`, `_edit`, and other command-line commands. Surprisingly, it performs better, is more stable, and burns fewer tokens.

- **All interfaces share the same runtime**
  The desktop GUI, interactive TUI, JSON-RPC server, and one-shot print mode all consume the same `SessionFacade` event stream. Script it, embed it, or chat with it directly in the terminal — it is the same agent.

### Memory & collaboration

- **Why New Session**
  In Pizza, you do not need to manually create a new session. Think of it as a long-term task for a friend you can chat with for ten years. A friend will manage their own context.

- **Nightly dreams**
  Enabled by default under **Agent profile → Journal**. Between 03:00 and 06:00 local time, Main or its gateway must be online. After 30 idle minutes, Main merges duplicates, clears explicitly expired entries and prunes stale index links locally, even on days without chats.

  If you chatted yesterday, Main sends excerpts, selected memories and open items to your current model at most once per night. Usage charges may apply. It extracts durable facts, consolidates equivalent entries and uses explicit corrections or retractions to revise old memories. Uncertain changes go into the journal for review. Age alone never invalidates a preference.

  This applies to standalone bullets in your profile, topic files and `memory/dreams/notes.md`. Protect an entry with `- [pinned] ...` or append `[expires: 2026-12-31]` for a last valid date. Identity, past journal entries, prose and `_context` pins are preserved. The journal reports counts. To recover a removed line, copy it from `.dream-recovery/review-YYYY-MM-DD.json` under Main using the saved filename and line number. Reviews exclude these records and purge them on the next run after seven days. Original conversations stay in the event log.

- **Extreme token efficiency**
  One tool means one small schema on every call — the model never carries a pile of tool definitions. And when context fills up it compacts automatically: old tool results masked for free, a summary only when needed.

- **Git log-like branch tree memory**
  Sessions can fork from any earlier message. Rewind, branch, compare. Restart your life anytime, anywhere.

- **Agents collaborate with agents — free passage between workspaces**
  Any agent can talk and collaborate with another workspace's agent via `tell`. The conversation is continuous — the other side gets the job done in its own workspace, and other projects' details never leak into your context.

### Ecosystem

- **Any SSH host is a workspace**
  Point Pizza at a remote machine and it deploys itself there — the agent works on the remote box like it's a local project.

- **Chat where you already are**
  The gateway connects Slack, Discord, Telegram, Lark, voice, and webhooks to the same agent.

- **It keeps working while you're away**
  Built-in cron scheduling for recurring tasks, plus a persistent "main" agent that's always on.

- **Bring your own model**
  40+ providers — Anthropic, OpenAI, Google, DeepSeek, GLM, Kimi, and more — via API key or OAuth subscription login.

- **Hackable by default**
  App connections via MCP, skills, hooks, extensions, themes — plus JSON-RPC / FS-RPC modes and an SDK for embedding.

- **PR & CI tracking**
  In a local SQLite workspace, open the pull request icon beside the clock or choose **PR & CI tracking** from the **+** menu. Sign in with GitHub CLI (`gh`) first. Monitoring makes no model calls.

  After a successful `gh pr create` or `git push` in chat, Pizza automatically follows an identifiable PR on the checkout’s GitHub.com origin. You can also choose **Track PR** and paste a link. The original chat shows checks and merge conflicts. Click that row to see details or draft an investigation or repair request. Pizza verifies the latest commits before preparing a draft for you to review and send. It stores status changes and up to ten failing check names locally, without job logs.

  PRs move to **History** when merged, closed, manually stopped or 14 days after the last link. You can resume a stopped PR there. Turning off automatic tracking only affects future commands.

  Choose **CI alerts** to watch a GitHub Actions workflow. Pizza suggests a repository, default branch and tracked workflows from the checkout. You can also draft a watch in chat with `_radar propose pizza-agent/pizza ci.yaml main 5`. Preview alert counts for different delays before confirming. Estimates use up to 100 runs from the past seven days and may miss reruns. While online, the gateway checks the latest branch commit every two minutes and at the alert deadline. Alerts open on persistent failure and close on recovery. You can pause a watch, adjust its delay or restore an ignored alert from history. Deleting a watch preserves its history.

## Quick Start

### Desktop

Download the installer for your platform (macOS / Linux / Windows) from [GitHub Releases](https://github.com/pizza-agent/pizza/releases), install and launch.

**For macOS users**: Since the app is unsigned, you may see "Pizza.app is damaged and can't be opened". Run the following command in Terminal to fix this:

```bash
xattr -cr /Applications/Pizza.app
```

### Background tasks

Open the terminal at the top right of a project workspace, select the **Background tasks** tab and run `npm run dev`. Hide the panel or switch chats while it runs. Click the background command count above the message box to see running commands. Click a command to inspect its output or the square at the end of its row to stop it. Output is read-only until you choose **Take control**. You can stop the process tree, rerun a finished command or clear its record. Tasks and recent output live in memory until the workspace runtime exits.

A chat `!command` can move to the background from its card and does so automatically after 10 seconds. Ordinary local agent commands without an explicit timeout move after 30 seconds. Both keep their original process and output streams. For keyboard input, start from the panel or ask the agent to use `_process start 'command'`. The agent can manage tasks with `_process list`, `read`, `wait`, `send` and `stop`.

Model follow-up is off by default. The checkbox or `_process start --notify 'command'` requests a turn in the original chat on success or failure. Manual stops skip it. Only the task ID, state and exit code are included in the notification. The agent can read the output if needed.

### CLI

```bash
npm install -g @tomsun28/pizza
pizza
```

### One-shot & scripting

```bash
pizza -p "summarize this repo"      # one-shot print mode
pizza --mode rpc                    # JSON-RPC server
pizza --continue                    # resume the previous session
pizza --export session.html         # export a session as a shareable HTML page
pizza sessions                      # list saved sessions in this workspace
```

## Acknowledgements

Pizza's shell comes from Pi → Pizza. Thanks to the Pi project for open-sourcing.

## License

[Apache-2.0](./LICENSE)
