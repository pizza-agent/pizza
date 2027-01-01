import Foundation

enum DemoAccount: String, CaseIterable, Identifiable {
	case tom = "Tom"
	case lin = "Lin"

	var id: Self { self }
	var email: String { "\(rawValue.lowercased())@example.com" }
}

enum Computer: String, CaseIterable, Identifiable {
	case laptop = "MacBook Pro"
	case mini = "Mac mini"
	case office = "Studio PC"
	case studio = "Mac Studio"

	var id: Self { self }
	var system: String { self == .office ? "Windows" : "macOS" }
}

// The simulator supplies the same directory, snapshot and actions as a desktop.
// No login, model credentials, notification permissions or real commands.
@MainActor
final class DemoRelay {
	private var stores: [DemoStore]
	private(set) var current: DemoStore?
	private var selections: [String: UUID] = [:]

	init(_ owner: DemoAccount) {
		stores = owner == .tom ? [
			DemoStore(computer: .laptop),
			DemoStore(computer: .mini),
			DemoStore(computer: .office, offline: true)
		] : []
	}

	static func sampleUsage() -> UsageReport? {
		let date = DateFormatter()
		date.locale = Locale(identifier: "en_US_POSIX")
		date.dateFormat = "yyyy-MM-dd"
		let calls = [12, 21, 8, 0, 14, 32, 19, 28, 13, 35, 22, 47, 31, 39]
		var rows: [CloudProfile.Usage.Row] = []
		for (offset, count) in calls.reversed().enumerated() where count > 0 {
			guard let day = Calendar.current.date(byAdding: .day, value: -offset, to: .now) else { continue }
			for (provider, model, n) in [("OpenAI", "gpt-5.2", count * 2 / 3), ("Anthropic", "claude-sonnet-4-5", count - count * 2 / 3)] {
				rows.append(.init(day: date.string(from: day), slot: nil, provider: provider, model: model,
					calls: n, input: n * 1843, output: n * 478, cacheRead: n * 2615, cacheWrite: 0, cost: Double(n) * 0.013))
			}
		}
		return UsageReport(rows: rows)
	}

	var computers: [CloudComputer] {
		stores.map { .init(id: $0.id.uuidString, name: $0.computer.rawValue,
						   system: $0.computer.system, source: $0.id.uuidString) }
	}

	func addComputer() {
		if stores.isEmpty { stores.append(DemoStore(computer: .studio)) }
	}

	func offline(_ device: CloudComputer) -> Bool { stores.first { $0.id.uuidString == device.id }?.offline == true }

	func choose(_ device: CloudComputer) { current = stores.first { $0.id.uuidString == device.id } }
	func leave() { current = nil }

	var projects: [CloudWorkspace] {
		guard let store = current else { return [] }
		return store.projects.map { project in
			CloudWorkspace(id: project.rawValue, name: project.rawValue,
				pending: store.pending.filter { store.session($0.session)?.workspace == project }.count,
				running: store.running.filter { $0.workspace == project }.count)
		}
	}

	private func rows(_ session: Session) -> [CloudActivity] {
		guard let store = current else { return [] }
		return store.localEvents(session).flatMap { event -> [CloudActivity] in
			func row(_ kind: String) -> CloudActivity {
				CloudActivity(id: event.id.uuidString, sessionId: session.id.uuidString,
					at: Int64(event.time.timeIntervalSince1970 * 1000), kind: kind,
					workspaceId: session.workspace == .main ? nil : session.workspace.rawValue, title: session.title)
			}
			switch event.body {
			case .user: return [row("started")]
			case .decision(let allowed): return [row(allowed ? "approved" : "denied")]
			case .command: return [row("tool")]
			case .stopped: return [row("stopped")]
			case .fork: return [row("branch")]
			case .changes(let files):
				return files.enumerated().map { offset, file in
					var value = row("file")
					value.id += "-\(offset)"
					value.file = file.name
					value.added = file.added
					value.removed = file.removed
					return value
				}
			case .assistant where event.id == store.localEvents(session).last?.id: return [row("finished")]
			default: return []
			}
		}
	}

	var overview: [CloudActivity] { current?.sessions.flatMap(rows) ?? [] }

	func snapshot(_ project: String?) -> CloudChat {
		guard let store = current else { preconditionFailure("Select a demo computer first") }
		let workspace = project.flatMap(Workspace.init(rawValue:)) ?? .main
		let sessions = store.sessions.filter { $0.workspace == workspace }
		let key = store.id.uuidString + workspace.rawValue
		let selected = sessions.first { $0.id == selections[key] } ?? sessions.first ?? store.main
		selections[key] = selected.id
		let threads = sessions.map { session in
			let waiting = store.pending.contains { $0.session == session.id }
			return CloudThread(id: session.id.uuidString, title: session.title,
				running: waiting || store.running.contains { $0.id == session.id }, pending: waiting ? 1 : 0)
		}
		let running = threads.contains { $0.id == selected.id.uuidString && $0.running }
		let approvals = store.pending.compactMap { event -> CloudApproval? in
			guard event.session == selected.id, case .approval(let command) = event.body else { return nil }
			return CloudApproval(id: event.id.uuidString, tool: "cli", risk: "moderate",
				category: "shell_moderate", detail: command, desktopOnly: false)
		}
		let messages = store.localEvents(selected).compactMap { event -> CloudChat.Message? in
			let role: String
			let text: String
			switch event.body {
			case .user(let value): (role, text) = ("user", value)
			case .assistant(let value): (role, text) = ("assistant", value)
			default: return nil
			}
			return .init(role: role, text: text, id: event.id.uuidString,
				at: Int64(event.time.timeIntervalSince1970 * 1000))
		}
		return CloudChat(sessions: threads, approvals: approvals, messages: messages, sessionId: selected.id.uuidString,
			running: running, turnId: running ? store.localEvents(selected).last?.id.uuidString : nil,
			activity: sessions.flatMap(rows).sorted { $0.at > $1.at })
	}

	func perform(_ fields: [String: String], in chat: CloudChat) -> Bool {
		guard let store = current, !store.offline,
			let session = store.sessions.first(where: { $0.id.uuidString == chat.sessionId }) else { return false }
		let key = store.id.uuidString + session.workspace.rawValue
		guard selections[key] == session.id else { return false }
		switch fields["type"] {
		case "prompt":
			guard let text = fields["text"] else { return false }
			return store.send(text, in: session)
		case "stop": store.stop(session)
		case "decision":
			guard let event = store.pending.first(where: { $0.session == session.id && $0.id.uuidString == fields["intentId"] }) else { return false }
			store.resolve(event, allow: fields["decision"] == "allow")
		case "activate":
			guard let target = store.sessions.first(where: { $0.id.uuidString == fields["targetId"] && $0.workspace == session.workspace }) else { return false }
			selections[key] = target.id
		case "create": selections[key] = store.create(in: session.workspace).id
		case "fork":
			guard let event = store.localEvents(session).first(where: { $0.id.uuidString == fields["eventId"] }),
				  let fork = store.fork(session, at: event) else { return false }
			selections[key] = fork.id
		default: return false
		}
		return true
	}
}
