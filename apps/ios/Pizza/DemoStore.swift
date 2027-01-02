import Foundation

enum Workspace: String, CaseIterable, Identifiable {
	case main = "Pizza"
	case runtime = "pizza"
	case site = "pizza-web"
	case monitor = "hertzbeat"
	case builds = "pizza-desktop"

	var id: Self { self }
}

struct FileChange {
	let name: String
	let added: Int
	let removed: Int
}

enum EventBody {
	case user(String)
	case assistant(String)
	case command
	case changes([FileChange])
	case running
	case approval(command: String)
	case decision(allowed: Bool)
	case stopped
	case fork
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

@MainActor
final class DemoStore: Identifiable {
	let id = UUID()
	let computer: Computer
	private(set) var sessions: [Session] = []
	private(set) var events: [SessionEvent] = []
	var offline = false
	let main = Session(.main, "Pizza")

	init(computer: Computer, offline: Bool = false) {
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

	var pending: [SessionEvent] {
		sessions.compactMap { session in
			guard let event = localEvents(session).last, case .approval = event.body else { return nil }
			return event
		}
	}

	var running: [Session] {
		sessions.filter { session in
			if case .running = localEvents(session).last?.body { return true }
			return false
		}
	}

	func create(in workspace: Workspace) -> Session {
		let session = Session(workspace, String(localized: "New Conversation"))
		sessions.append(session)
		return session
	}

	func resolve(_ event: SessionEvent, allow: Bool) {
		guard !offline, pending.contains(where: { $0.id == event.id }),
			let owner = session(event.session) else { return }
		append(.decision(allowed: allow), to: owner)
	}

	func stop(_ session: Session) {
		guard !offline, running.contains(where: { $0.id == session.id }) || pending.contains(where: { $0.session == session.id }) else { return }
		append(.stopped, to: session)
	}

	func fork(_ parent: Session, at event: SessionEvent) -> Session? {
		let messages = transcript(parent)
		guard let index = messages.firstIndex(where: { $0.id == event.id }) else { return nil }
		let session = Session(parent.workspace, String(localized: "\(parent.title) · Branch"), history: Array(messages[...index]))
		sessions.append(session)
		append(.fork, to: session)
		return session
	}

	func send(_ text: String, in session: Session) -> Bool {
		guard !offline, !text.isEmpty, !pending.contains(where: { $0.session == session.id }),
			!running.contains(where: { $0.id == session.id }) else { return false }
		append(.user(text), to: session)
		if session.workspace == .main && text == taskSummaryPrompt {
			let count = pending.count + running.count
			append(.assistant(count == 0 ? String(localized: "No tasks are running or waiting for approval.") :
				String(localized: "You have \(count) tasks. Tap one to continue.")), to: session)
		} else {
			append(.assistant(String(localized: "Your message stayed on this iPhone. Connect a computer to run this task.")), to: session)
		}
		return true
	}

	private func append(_ body: EventBody, to session: Session, at time: Date = .now) {
		events.append(SessionEvent(session: session.id, time: time, body: body))
	}

	private func loadDemo() {
		let now = Date()
		func seed(_ session: Session, _ minutes: Int, _ body: EventBody) {
			append(body, to: session, at: now.addingTimeInterval(-Double(minutes * 60)))
		}

		switch computer {
		case .mini:
			let build = Session(.builds, String(localized: "Build the macOS installer"))
			let checks = Session(.runtime, String(localized: "Review offline test results"))
			sessions += [build, checks]
			seed(checks, 53, .user(String(localized: "Check last night’s offline test results.")))
			seed(checks, 46, .assistant(String(localized: "All tests passed. I saved the report on this computer.")))
			seed(build, 16, .user(String(localized: "Build a test installer for the desktop app.")))
			seed(build, 12, .command)
			seed(build, 4, .running)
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
		case .laptop:
			seed(main, 45, .user(String(localized: "Move Friday’s tasting to 7:30 pm. Update the schedule, but don’t send the invitations yet.")))
			seed(main, 44, .assistant(String(localized: "Done. I moved the oven preheat back half an hour to 6 pm too. The invitations haven’t gone out.")))
			seed(main, 43, .changes([FileChange(name: String(localized: "Tasting schedule.md"), added: 2, removed: 2)]))
			seed(main, 34, .user(String(localized: "Write a quick note for the group chat. Keep it casual.")))
			seed(main, 33, .assistant(String(localized: "We’re firing up the oven half an hour later on Friday. See you at 7:30! Come hungry, we have two new flavors to try.")))
		}
		let restore = Session(.runtime, String(localized: "Fix conversation restore"))
		let loading = Session(.site, String(localized: "Speed up the website"))
		let webhook = Session(.monitor, String(localized: "Investigate duplicate alerts"))
		let notes = Session(.runtime, String(localized: "Draft release notes"))
		sessions += [restore, loading, webhook, notes]
		seed(notes, 61, .user(String(localized: "Turn the latest commits into release notes.")))
		seed(notes, 58, .command)
		seed(notes, 42, .assistant(String(localized: "The release notes are ready. This version supports parallel conversations. Tasks keep running when you switch workspaces.")))
		seed(webhook, 23, .user(String(localized: "Why did the same alert arrive twice?")))
		seed(webhook, 21, .assistant(String(localized: "Both notifications have the same event ID. I’ll check how retries handle duplicates.")))
		seed(restore, 18, .user(String(localized: "After a restart, the wrong conversation opens. Fix it, run the tests and push to a new branch.")))
		seed(restore, 16, .assistant(String(localized: "Found it. Pizza always opens the first conversation when it starts. I’ll look up the last one by ID and use the first only if it’s missing.")))
		seed(restore, 14, .command)
		seed(loading, 12, .user(String(localized: "Check which resources can load later on the home page.")))
		seed(restore, 11, .changes([
			FileChange(name: "restore.ts", added: 5, removed: 1),
			FileChange(name: "restore.test.ts", added: 4, removed: 0),
		]))
		seed(loading, 10, .assistant(String(localized: "The demo video accounted for most of the initial download. I changed it to load on click. I’ll compare the two builds.")))
		seed(restore, 9, .command)
		seed(webhook, 8, .command)
		seed(webhook, 6, .running)
		seed(restore, 5, .assistant(String(localized: "Fixed. All 8 tests passed. I committed the change locally on fix/restore. I need your approval to push it.")))
		seed(loading, 4, .command)
		seed(loading, 3, .running)
		seed(restore, 2, .approval(command: "git push origin fix/restore"))
	}
}
