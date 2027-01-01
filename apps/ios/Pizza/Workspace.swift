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
		let session = Session(parent.workspace, String(localized: "\(parent.title) · Branch"), history: Array(messages[...index]))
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
		// The demo projects real local state and never contacts an AI provider.
		let topics = ["进度", "任务", "确认", "task", "progress", "approval", "status"]
		if session.id != main.id || !topics.contains(where: text.localizedCaseInsensitiveContains) {
			append(.assistant(String(localized: "Demo reply · Your message stayed on this iPhone. Here’s what’s happening on the sample computer.")), to: session)
		}
		let waiting = pending.compactMap { self.session($0.session) }
		let tasks = waiting.map { TaskLink(session: $0, needsApproval: true) }
			+ running.map { TaskLink(session: $0, needsApproval: false) }
		append(.report(tasks), to: session)
	}

	private func append(_ body: EventBody, to session: Session, at time: Date = .now) {
		events.append(SessionEvent(session: session.id, time: time, body: body))
	}

	private func loadDemo() {
		let now = Date()
		func seed(_ session: Session, _ minutes: Int, _ body: EventBody) {
			append(body, to: session, at: now.addingTimeInterval(-Double(minutes * 60)))
		}

		seed(main, 240, .assistant(String(localized: "This is Pizza on \(computer.rawValue). I can summarize tasks across workspaces on this computer.")))
		switch computer {
		case .mini:
			let build = Session(.builds, String(localized: "Build the macOS installer"))
			let checks = Session(.runtime, String(localized: "Review offline test results"))
			sessions += [build, checks]
			seed(checks, 53, .user(String(localized: "Check last night’s offline test results.")))
			seed(checks, 46, .assistant(String(localized: "All tests passed. I saved the report on this computer.")))
			seed(build, 16, .user(String(localized: "Build a test installer for the desktop app.")))
			seed(build, 12, .command("npm run build", result: String(localized: "Frontend build complete")))
			seed(build, 4, .running(String(localized: "Packaging the desktop app")))
			return
		case .office:
			let alerts = Session(.monitor, String(localized: "Prepare a weekly alert report"))
			sessions.append(alerts)
			seed(alerts, 226, .user(String(localized: "Group last week’s alerts by service.")))
			seed(alerts, 183, .assistant(String(localized: "I grouped the alerts by service and saved the weekly report.")))
			return
		case .studio:
			let project = Session(.site, String(localized: "Check documentation links"))
			sessions.append(project)
			seed(project, 10, .user(String(localized: "Check for broken links in the docs.")))
			seed(project, 5, .assistant(String(localized: "All internal links are working.")))
			return
		case .laptop: break
		}
		let restore = Session(.runtime, String(localized: "Fix conversation restore"))
		let loading = Session(.site, String(localized: "Speed up the website"))
		let webhook = Session(.monitor, String(localized: "Investigate duplicate alerts"))
		let notes = Session(.runtime, String(localized: "Draft release notes"))
		sessions += [restore, loading, webhook, notes]
		seed(notes, 61, .user(String(localized: "Turn the latest commits into release notes.")))
		seed(notes, 58, .command("git log -10 --oneline", result: String(localized: "Read the last 10 commits")))
		seed(notes, 42, .assistant(String(localized: "The release notes are ready. This version supports parallel conversations. Tasks keep running when you switch workspaces.")))
		seed(webhook, 23, .user(String(localized: "Why did the same alert arrive twice?")))
		seed(webhook, 21, .assistant(String(localized: "Both notifications have the same event ID. I’ll check how retries handle duplicates.")))
		seed(restore, 18, .user(String(localized: "After a restart, the wrong conversation opens. Fix it, run the tests and push to a new branch.")))
		seed(restore, 16, .assistant(String(localized: "Found it. Pizza always opens the first conversation when it starts. I’ll look up the last one by ID and use the first only if it’s missing.")))
		seed(restore, 14, .command("_read src/restore.ts", result: String(localized: "Read the restore logic")))
		seed(loading, 12, .user(String(localized: "Check which resources can load later on the home page.")))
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
		seed(loading, 10, .assistant(String(localized: "The demo video accounted for most of the initial download. I changed it to load on click. I’ll compare the two builds.")))
		seed(restore, 9, .command("npm test -- restore", result: String(localized: "All 8 tests passed")))
		seed(webhook, 8, .command("_read AlertDispatcher.java", result: String(localized: "Found the retry logic")))
		seed(webhook, 6, .running(String(localized: "Analyzing retry logs")))
		seed(restore, 5, .assistant(String(localized: "Fixed. All 8 tests passed. I committed the change locally on fix/restore. I need your approval to push it.")))
		seed(loading, 4, .command("npm run build", result: String(localized: "Build succeeded")))
		seed(loading, 3, .running(String(localized: "Comparing build output")))
		seed(restore, 2, .approval(String(localized: "Push branch to GitHub"), command: "git push origin fix/restore",
			effect: String(localized: "This will push one local commit to the fix/restore branch of pizza-agent/pizza. Collaborators will be able to see the changes.")))
	}
}

extension SessionEvent {
	var summary: String {
		switch body {
		case .user(let text), .assistant(let text), .running(let text): text
		case .report(let tasks):
			tasks.isEmpty ? String(localized: "No tasks are running or waiting for approval.") : String(localized: "You have \(tasks.count) tasks. Tap one to continue.")
		case .command(_, let result): result
		case .changes(let files): String(localized: "Changed \(files.count) files")
		case .approval(let title, _, _): title
		case .decision(_, let allowed): allowed ? String(localized: "Push approved") : String(localized: "Push denied. The commit is still on your computer.")
		case .stopped: String(localized: "Task stopped")
		case .fork: String(localized: "Branched from an earlier message")
		}
	}
}
