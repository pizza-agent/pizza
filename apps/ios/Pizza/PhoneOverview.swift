import Foundation

enum PhonePage: Hashable { case threads, chat }

struct CloudActivity: Decodable, Identifiable {
	var id: String
	let sessionId: String
	let at: Int64
	let kind: String
	var workspaceId: String?
	var title: String?
	var file: String?
	var added: Int?
	var removed: Int?

	var date: Date { Date(timeIntervalSince1970: Double(at) / 1000) }

	var label: String {
		switch kind {
		case "approved": String(localized: "Action approved")
		case "denied": String(localized: "Action denied")
		case "stopped": String(localized: "Task stopped")
		case "failed": String(localized: "Task failed")
		case "finished": String(localized: "Task completed")
		case "started": String(localized: "Task started")
		case "file": file ?? String(localized: "File changed")
		case "branch": String(localized: "Branched from an earlier message")
		case "toolFailed": String(localized: "Tool failed")
		default: String(localized: "Tool completed")
		}
	}

	var icon: String {
		switch kind {
		case "approved": "checkmark.shield"
		case "denied": "xmark.shield"
		case "failed", "toolFailed": "exclamationmark.circle"
		case "stopped": "stop.circle"
		case "started": "play.circle"
		case "file": "doc.text"
		case "branch": "arrow.triangle.branch"
		case "finished": "checkmark.circle"
		default: "terminal"
		}
	}
}

struct DeskItem: Identifiable {
	let project: CloudWorkspace?
	let threadID: String?
	let title: String
	let running: Bool
	let pending: Int
	let event: CloudActivity?
	var id: String { (project?.id ?? "main") + "/" + (threadID ?? "") }
	var workspaceName: String { project?.name ?? String(localized: "Main Assistant") }
}

extension CloudClient {
	// Project each workspace independently. Titles are not globally unique.
	// The selected snapshot wins over the compact, possibly older directory.
	var activity: [CloudActivity] {
		var seen = Set<String>()
		var result: [CloudActivity] = []
		let known = Set(workspaces.map(\.id))
		func insert(_ event: CloudActivity, scope: String?) {
			let key = scope ?? "main"
			guard scope == nil || known.contains(key), seen.insert(key + "/" + event.id).inserted else { return }
			var row = event
			row.id = key + "/" + event.id
			row.workspaceId = scope
			if let label = recentChats[key]?.sessions?.first(where: { $0.id == row.sessionId })?.label {
				row.title = label
			}
			result.append(row)
		}
		for (key, summary) in recentChats {
			for event in summary.activity ?? [] { insert(event, scope: key == "main" ? nil : key) }
		}
		for event in overview { insert(event, scope: event.workspaceId) }
		return result.sorted { $0.at == $1.at ? $0.id < $1.id : $0.at > $1.at }
	}

	var tasks: [DeskItem] {
		let history = Dictionary(grouping: activity, by: \.workspaceId)
		var tasks: [DeskItem] = []
		for project in [nil] + workspaces.map(Optional.some) {
			let scope = project?.id ?? "main"
			let focused = project?.id == workspace?.id
			let summary = recentChats[scope]
			let events = history[project?.id] ?? []
			var sessions = summary?.sessions ?? []
			if let summary, !sessions.contains(where: { $0.id == summary.sessionId }) {
				sessions.insert(CloudThread(id: summary.sessionId, title: project?.name ?? String(localized: "Main Assistant"),
					running: summary.running, pending: focused ? approvals.count : 0), at: 0)
			}
			var seen = Set<String>()
			var waiting = 0
			var activeCount = 0
			// Use current status from the gateway for projects we aren't watching.
			// Older desktops expose counts only. Never treat a cached turn as live.
			let watching = (focused && summary != nil) || isDemo
			let active = watching ? sessions.filter { $0.running || $0.pending > 0 } :
				(live ?? []).filter { $0.workspaceId == project?.id }
			for thread in active where seen.insert(thread.id).inserted {
				let event = events.first { $0.sessionId == thread.id }
				let cached = sessions.first { $0.id == thread.id }?.label
				let label = thread.title.isEmpty ? cached ?? thread.label : thread.title
				waiting += thread.pending
				activeCount += 1
				tasks.append(.init(project: project, threadID: thread.id, title: label,
					running: thread.pending == 0, pending: thread.pending, event: event))
			}
			for thread in sessions where seen.insert(thread.id).inserted {
				let event = events.first { $0.sessionId == thread.id }
				tasks.append(.init(project: project, threadID: thread.id, title: thread.label,
					running: false, pending: 0, event: event))
			}
			for event in events where seen.insert(event.sessionId).inserted {
				let title = event.title.flatMap { $0.isEmpty ? nil : $0 } ?? String(localized: "Conversation · \(String(event.sessionId.suffix(6)))")
				tasks.append(.init(project: project, threadID: event.sessionId, title: title,
					running: false, pending: 0, event: event))
			}
			let pending = watching ? waiting : (project == nil ? mainPending : project?.pending ?? 0)
			let remaining = max(0, pending - waiting)
			let otherRunning = watching ? 0 : max(0, (project?.running ?? 0) - activeCount)
			if remaining > 0 || otherRunning > 0 {
				tasks.append(.init(project: project, threadID: nil, title: project?.name ?? String(localized: "Main Assistant"),
					running: otherRunning > 0, pending: remaining, event: nil))
			}
		}
		return tasks.sorted { ($0.event?.at ?? 0) > ($1.event?.at ?? 0) }
	}
}
