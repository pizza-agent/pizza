<p align="center">
	<img src="./resources/banner.png" alt="Pizza — 事件驱动的 agent，没有 while true" width="760" />
</p>

Pizza 是一个事件驱动的 agent，没有 `while true`。你的每一次对话、工具调用和文件修改，都是不可变日志里的一条事件。UI、LLM 上下文和会话树，都只是这条日志的投影。

[![npm](https://img.shields.io/npm/v/@tomsun28/pizza)](https://www.npmjs.com/package/@tomsun28/pizza)
[![CI](https://github.com/pizza-agent/pizza/actions/workflows/ci.yaml/badge.svg)](https://github.com/pizza-agent/pizza/actions/workflows/ci.yaml)
[![license](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README.zh-CN.md)

[官网](https://pizza.hertzbeat.com/zh/) · [桌面演示](https://pizza.hertzbeat.com/media/demos/pizza-promo-60s-2026-12-27-3f7c0ddb.mp4) · [终端演示](https://pizza.hertzbeat.com/media/demos/pizza-terminal-legacy-2026-11-15.gif)


## 关于它

### 底层设计

- **Reactor 驱动的 turn 循环**
  区别于 `Pi, Claude Code, Codex`，Pizza 没有用一个脆弱的 `while true` 循环来跑 agent 主循环。每一次 turn 都是一张事件-处理器表驱动的状态机。结果是：中断、重试、并行工具调用、turn 内失败都能被可靠处理。

- **日志是唯一事实来源**
  每一条消息、每一次模型调用、每一个工具结果、每一次文件变更，都会被写入不可变的 `EventStore`（SQLite）。UI、LLM 上下文、会话树都是这条日志的实时投影。状态不再藏在可变对象里 —— 它可以被重建、审计、回放，因为日志就是唯一的事实来源。

- **只有一个执行工具 - CLI**
  JSON 在 API 层对程序处理友好但对模型可不是，Pizza 激进的只提供给模型一个工具 - `CLI Tool`, 模型通过其来调用 `_read`、`_write`、`_edit` 和其它命令行命令，出乎意料的是，它表现的更好更稳，还更省 token。

- **所有界面共享同一个运行时**
  桌面 GUI、交互式 TUI、JSON-RPC 服务、单次打印模式都消费同一个 `SessionFacade` 的事件流。你可以脚本化它、嵌入它，或者直接在终端聊天 —— 它是同一个 agent。

### 记忆与协作

- **为什么要 New Session**
  在 Pizza 中你不需要手工去新建会话，把它看作你可以持续聊十年的朋友的长程任务，朋友自己会去管理好自己的上下文。

- **夜间梦境**
  默认开启，可在「助理档案 → 日记」关闭。本地时间 03:00–06:00，Main 或其 Gateway 在线且 Main 空闲满 30 分钟时，梦境会合并重复记忆，清理明确到期的条目和失效的索引。即便当天没有聊天，这一步也能在本地完成。

  前一天有新对话时，Main 会把对话摘录、部分已有记忆和待办发给当前模型，每晚最多一次，可能产生费用。它提炼长期事实，整理语义重复的条目，并依据用户明确的更正或撤回更新旧记忆。拿不准的内容会写进日记的「待确认」。长期不用的偏好不会仅因时间过去而失效。

  梦境整理用户资料、主题文件和 `memory/dreams/notes.md` 的独立列表项。用 `- [pinned] ...` 保护条目，或在行尾添加 `[expires: 2026-12-31]` 标明最后有效日期。不会改动身份文件、历史日记、手写段落或 `_context` 固定记忆。日记显示本次整理数量。误删时可从 Main 下的 `.dream-recovery/review-YYYY-MM-DD.json` 按文件名和行号找回原文。恢复记录不参与回顾，7 天后在下次运行时清除。整理不会删除原始聊天记录。

- **极致的省 token**
  只给模型一个工具：每次调用就一个小 schema，不用背一堆工具定义。上下文快满时自动压缩，旧工具结果用占位符遮掉不花钱，不够才写总结。

- **Git Log 一样的分支树记忆**
  会话可以从任意一条历史消息分叉。回退、分支、对比。随时随地重开人生。

- **Agent 之间自由通行协作**
  任意 agent 都能通过 `tell` 与另一个工作区的 agent 相互交流协作。对话是连续的 —— 对方会在自己的工作区里把事办了，其它项目的细节不会泄漏进你的上下文。

### 生态

- **任何 SSH 主机都是工作区**
  指向一台远程机器，Pizza 会把自己部署上去 —— agent 在远程机器上干活，就像在本地项目里一样。

- **在你已有的地方找到它**
  gateway 把 Slack、Discord、Telegram、飞书 / Lark、语音电话和 webhook 都接到同一个 agent 上。

- **你不在，它也在干活**
  内置 cron 定时任务处理周期性工作，外加一个永远在线的常驻 main agent。

- **带上你自己的模型**
  40+ provider —— Anthropic、OpenAI、Google、DeepSeek、GLM、Kimi 等 —— API key 或 OAuth 订阅登录都可以。

- **天生可折腾**
  应用连接（MCP 协议）、skills、hooks、extensions、主题，外加 JSON-RPC / FS-RPC 模式和 SDK 可以嵌入。

- **PR 与 CI 跟踪**
  在本地 SQLite 工作区，点击输入框下方的 PR 图标，或从 **＋** 菜单打开 **PR 与 CI 跟踪**。使用前请登录本机 GitHub CLI（`gh`）。后台检查不调用模型。

  在对话中成功运行 `gh pr create` 或 `git push` 后，Pizza 会自动跟踪能唯一识别的 GitHub.com `origin` 仓库 PR。也可以点 **跟踪 PR** 粘贴链接。原对话会显示检查结果和合并冲突。点击状态行可查看详情，或核对最新提交后起草分析或修复请求，由你决定何时发送。Pizza 在本地保存状态变化和最多十个失败检查的名称，不保存任务日志。

  从最近一次关联起最多跟踪 14 天，合并、关闭或手动停止后移入 **历史记录**。关闭自动跟踪只影响后续命令。手动停止的 PR 可以从历史记录恢复跟踪。

  选择 **CI 失败提醒**，指定仓库、分支和 GitHub Actions 工作流，或在对话中用 `_radar propose pizza-agent/pizza ci.yaml main 5` 起草规则。Pizza 会从当前工作区推荐默认值。点 **预览提醒** 可比较不同等待时间的预计提醒次数，确认后才会启用。预览取近七天最多 100 次运行，可能遗漏重跑记录。Gateway 在线时每两分钟检查分支最新提交，到期复查，持续失败才提醒，恢复后自动关闭。可以暂停规则、调整等待时间或从历史记录恢复已忽略的提醒。删除规则会保留历史记录。

## 快速开始

### 桌面应用

从 [GitHub Releases](https://github.com/pizza-agent/pizza/releases) 下载对应平台的安装包（macOS / Linux / Windows），安装后打开即可使用。

**对 macOS 用户**：由于应用未经签名，打开时可能会提示"Pizza.app 已损坏，无法打开。"请在终端执行以下命令即可解决：

```bash
xattr -cr /Applications/Pizza.app
```

### 后台任务

在项目工作区右上角打开终端，切换到 **后台任务** 标签页，输入 `npm run dev` 并运行。收起面板或切换对话后，任务会继续执行。点击输入框上方的 **后台命令** 可展开列表，点击命令查看日志，点击行末的方块停止该命令。输出默认只读，点 **接管终端** 可输入内容。结束后可以重新运行，或清除任务记录。任务及近期日志保存在当前工作区后端的内存中，后端退出时会停止任务。

聊天框里的 `!命令` 可在命令卡片中转到后台，运行满 10 秒会自动转入。AI 的普通本地命令没有显式超时时间时，运行满 30 秒会自动转入。转入时保留原进程和输出流。需要键盘输入时，请从面板启动，或让 AI 用 `_process start '命令'` 启动交互式任务。AI 可通过 `_process list`、`read`、`wait`、`send` 和 `stop` 管理任务。

默认不会调用模型。勾选 **结束后让 AI 在原对话跟进** 或使用 `_process start --notify '命令'` 后，成功和失败都会触发跟进，手动停止不会触发。跟进消息只包含任务 ID、状态和退出码，AI 可按需读取日志。

### CLI

```bash
npm install -g @tomsun28/pizza
pizza
```

### 单次执行 & 脚本化

```bash
pizza -p "总结这个仓库"              # 单次打印模式
pizza --mode rpc                    # JSON-RPC 服务
pizza --continue                    # 继续上一次会话
pizza --export session.html         # 把会话导出成可分享的 HTML 页面
pizza sessions                      # 列出当前工作区保存的会话
```

## 致谢

Pizza 的表壳来源于 Pi → Pizza，感谢 Pi 的开源。

## License

[Apache-2.0](./LICENSE)
