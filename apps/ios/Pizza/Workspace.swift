import Foundation
import Observation

enum Workspace: String, CaseIterable, Identifiable {
	case main = "Pizza"
	case runtime = "pizza"
	case site = "pizza-web"
	case monitor = "hertzbeat"
	case builds = "pizza-desktop"

	var id: Self { self }

	var location: String {
		switch self {
		case .main: "~/.pizza/main"
		case .runtime: "~/Code/pizza"
		case .site: "~/Code/pizza/infra/website"
		case .monitor: "SSH · devbox"
		case .builds: "~/Build/pizza/apps/desktop"
		}
	}
}

struct FileChange: Identifiable {
	let path: String
	let start: Int
	let lines: [String]

	var id: String { path }
	var added: Int { lines.filter { $0.hasPrefix("+") }.count }
	var removed: Int { lines.filter { $0.hasPrefix("-") }.count }

	// Deleted lines are numbered in the old file, additions/context in the new one.
	func number(at index: Int) -> Int {
		let omitted = lines[index].hasPrefix("-") ? "+" : "-"
		return start + lines.prefix(index).filter { !$0.hasPrefix(omitted) }.count
	}
}

struct TaskLink: Identifiable {
	let session: Session
	let needsApproval: Bool

	var id: UUID { session.id }
}

enum EventBody {
	case user(String)
	case assistant(String)
	case report([TaskLink])
	case command(String, result: String)
	case changes([FileChange])
	case running(String)
	case approval(String, command: String, effect: String)
	case decision(intent: UUID, allowed: Bool)
	case stopped
	case fork(parent: UUID, event: UUID)
}

struct SessionEvent: Identifiable {
	let id = UUID()
	let session: UUID
	let time: Date
	let body: EventBody
}

struct Session: Identifiable {
	let id = UUID()
	let workspace: Workspace
	let title: String
	let history: [SessionEvent]

	init(_ workspace: Workspace, _ title: String, history: [SessionEvent] = []) {
		self.workspace = workspace
		self.title = title
		self.history = history
	}
}

enum Route: Hashable {
	case chat(UUID)
	case workspace(Workspace)
}

@MainActor @Observable
final class DemoStore: Identifiable {
	let id = UUID()
	let owner: DemoAccount
	let computer: Computer
	private(set) var sessions: [Session] = []
	private(set) var events: [SessionEvent] = []
	var drafts: [UUID: String] = [:]
	var offline = false
	let main = Session(.main, "Pizza")

	init(owner: DemoAccount, computer: Computer, offline: Bool = false) {
		self.owner = owner
		self.computer = computer
		self.offline = offline
		sessions = [main]
		loadDemo()
	}

	var projects: [Workspace] {
		Workspace.allCases.filter { project in
			project != .main && sessions.contains { $0.workspace == project }
		}
	}

	func session(_ id: UUID) -> Session? {
		sessions.first { $0.id == id }
	}

	// A fork inherits a read-only prefix. Only its own events can require a decision.
	func localEvents(_ session: Session) -> [SessionEvent] {
		events.filter { $0.session == session.id }
	}

	func transcript(_ session: Session) -> [SessionEvent] {
		session.history + localEvents(session)
	}

	var recent: [Session] {
		var seen = Set<UUID>()
		return events.reversed().compactMap { event in
			guard event.session != main.id, seen.insert(event.session).inserted else { return nil }
			return session(event.session)
		}
	}

	var pending: [SessionEvent] {
		recent.compactMap { session in
			guard let event = localEvents(session).last, case .approval = event.body else { return nil }
			return event
		}
	}

	var running: [Session] {
		recent.filter { session in
			if case .running = localEvents(session).last?.body { return true }
			return false
		}
	}

	func changes(before event: SessionEvent) -> [FileChange] {
		guard let owner = session(event.session) else { return [] }
		for previous in localEvents(owner).prefix(while: { $0.id != event.id }).reversed() {
			switch previous.body {
			case .changes(let files): return files
			case .user: return []
			default: continue
			}
		}
		return []
	}

	func resolve(_ event: SessionEvent, allow: Bool) {
		guard !offline, pending.contains(where: { $0.id == event.id }),
			let owner = session(event.session) else { return }
		append(.decision(intent: event.id, allowed: allow), to: owner)
	}

	func stop(_ session: Session) {
		guard !offline, running.contains(where: { $0.id == session.id }) else { return }
		append(.stopped, to: session)
	}

	func fork(_ parent: Session, at event: SessionEvent) -> Session? {
		let messages = transcript(parent)
		guard let index = messages.firstIndex(where: { $0.id == event.id }) else { return nil }
		let session = Session(parent.workspace, "\(parent.title) · 分支", history: Array(messages[...index]))
		sessions.append(session)
		append(.fork(parent: parent.id, event: event.id), to: session)
		return session
	}

	func send(in session: Session) {
		let text = (drafts[session.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
		guard !offline, !text.isEmpty, !pending.contains(where: { $0.session == session.id }),
			!running.contains(where: { $0.id == session.id }) else { return }
		drafts[session.id] = ""
		append(.user(text), to: session)
		// A local projection is useful in the demo without pretending to call a model.
		if session.id == main.id && (text.contains("进度") || text.contains("任务") || text.contains("确认")) {
			let waiting = pending.compactMap { self.session($0.session) }
			let tasks = waiting.map { TaskLink(session: $0, needsApproval: true) }
				+ running.map { TaskLink(session: $0, needsApproval: false) }
			append(.report(tasks), to: session)
		} else {
			append(.assistant("消息已留在这段演示会话里。当前未连接真实的 Pizza，消息不会发送到电脑。"), to: session)
		}
	}

	private func append(_ body: EventBody, to session: Session, at time: Date = .now) {
		events.append(SessionEvent(session: session.id, time: time, body: body))
	}

	private func loadDemo() {
		let now = Date()
		func seed(_ session: Session, _ minutes: Int, _ body: EventBody) {
			append(body, to: session, at: now.addingTimeInterval(-Double(minutes * 60)))
		}

		seed(main, 240, .assistant("这里是 \(computer.rawValue) 上的 Pizza。我可以帮你汇总这台电脑上各个工作区的任务。"))
		switch computer {
		case .mini:
			let build = Session(.builds, "构建 macOS 安装包")
			let checks = Session(.runtime, "检查离线测试结果")
			sessions += [build, checks]
			seed(checks, 53, .user("检查昨晚的离线测试结果。"))
			seed(checks, 46, .assistant("测试已全部通过，报告保存在本机。"))
			seed(build, 16, .user("为桌面端生成一份测试安装包。"))
			seed(build, 12, .command("npm run build", result: "前端构建完成"))
			seed(build, 4, .running("正在打包桌面应用"))
			return
		case .office:
			let alerts = Session(.monitor, "整理告警周报")
			sessions.append(alerts)
			seed(alerts, 226, .user("按服务整理过去一周的告警记录。"))
			seed(alerts, 183, .assistant("已将告警按服务分组，周报已保存。"))
			return
		case .studio:
			let project = Session(.site, "检查文档链接")
			sessions.append(project)
			seed(project, 10, .user("检查文档中是否有失效链接。"))
			seed(project, 5, .assistant("已完成检查，所有内部链接均可访问。"))
			return
		case .laptop: break
		}
		let restore = Session(.runtime, "修复会话恢复问题")
		let loading = Session(.site, "优化官网首屏加载")
		let webhook = Session(.monitor, "排查告警重复推送")
		let notes = Session(.runtime, "整理版本更新日志")
		sessions += [restore, loading, webhook, notes]
		seed(notes, 61, .user("把最近的提交整理成更新日志。"))
		seed(notes, 58, .command("git log -10 --oneline", result: "已读取最近 10 条提交"))
		seed(notes, 42, .assistant("更新日志已整理好。这个版本支持并行会话，切换工作区时，之前的任务也能继续运行。"))
		seed(webhook, 23, .user("为什么同一条告警会推送两次？"))
		seed(webhook, 21, .assistant("两次推送的事件 ID 相同。我会检查重试时是否漏掉了去重。"))
		seed(restore, 18, .user("重启后会打开错误的会话。修好后跑一下测试，推到新分支。"))
		seed(restore, 16, .assistant("找到了。恢复时总是打开列表第一项，忽略了上次选中的会话。我会先按 ID 找回它，找不到时再打开第一项。"))
		seed(restore, 14, .command("_read src/restore.ts", result: "已读取恢复逻辑"))
		seed(loading, 12, .user("检查官网首屏，看看有哪些资源可以延迟加载。"))
		seed(restore, 11, .changes([
			FileChange(path: "src/restore.ts", start: 12, lines: [
				" const list = state.sessions",
				"-return list[0]",
				"+const id = state.lastSessionId",
				"+const last = list.find(",
				"+  item => item.id === id",
				"+)",
				"+return last ?? list[0]",
			]),
			FileChange(path: "test/restore.test.ts", start: 25, lines: [
				"+it('restores by id', () => {",
				"+  const s = savedState('b')",
				"+  expect(restore(s).id).toBe('b')",
				"+})",
			]),
		]))
		seed(loading, 10, .assistant("演示视频占了首屏大部分流量。我把它改为点击后加载，再对比两次构建的资源大小。"))
		seed(restore, 9, .command("npm test -- restore", result: "8 项测试全部通过"))
		seed(webhook, 8, .command("_read AlertDispatcher.java", result: "已定位重试入口"))
		seed(webhook, 6, .running("正在分析重试日志"))
		seed(restore, 5, .assistant("已修复并通过 8 项测试。改动已提交到本地分支 fix/restore，推送前需要你确认。"))
		seed(loading, 4, .command("npm run build", result: "构建成功"))
		seed(loading, 3, .running("正在对比构建产物"))
		seed(restore, 2, .approval("推送分支到 GitHub", command: "git push origin fix/restore",
			effect: "将本地的 1 个提交推送到 pizza-agent/pizza 的 fix/restore 分支。协作者将能看到这些改动。"))
	}
}

extension SessionEvent {
	var summary: String {
		switch body {
		case .user(let text), .assistant(let text), .running(let text): text
		case .report(let tasks):
			tasks.isEmpty ? "目前没有进行中或待确认的任务。" : "有 \(tasks.count) 个任务，点开就能接着处理。"
		case .command(_, let result): result
		case .changes(let files): "修改了 \(files.count) 个文件"
		case .approval(let title, _, _): title
		case .decision(_, let allowed): allowed ? "已批准本次推送" : "已拒绝推送，保留本地提交"
		case .stopped: "已停止任务"
		case .fork: "已从历史消息创建分支"
		}
	}
}
