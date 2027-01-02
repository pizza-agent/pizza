import SwiftUI

var taskSummaryPrompt: String {
	String(localized: "Summarize the tasks running or waiting for me on this computer.")
}

struct Transcript: View {
	@Environment(CloudClient.self) private var cloud
	let chat: CloudChat
	@Binding var composing: Bool

	private enum Entry {
		case message(CloudChat.Message)
		case activity(CloudActivity)

		var at: Int64 {
			switch self {
			case .message(let item): item.at ?? 0
			case .activity(let item): item.at
			}
		}
	}

	private var entries: [Entry] {
		let messages = chat.messages.map(Entry.message)
		let changes = (chat.activity ?? []).reversed().filter {
			$0.sessionId == chat.sessionId && !["started", "finished"].contains($0.kind)
				&& $0.at >= (chat.messages.first?.at ?? 0)
		}.map(Entry.activity)
		return (messages + changes).sorted { $0.at < $1.at }
	}

	var body: some View {
		let lines = entries
		MessageTimeline(revision: "\(lines.count)/\(chat.messages.last?.id ?? chat.messages.last?.text ?? "")", composing: $composing) {
			if lines.isEmpty {
				VStack(spacing: 14) {
					PizzaPet().frame(width: 68, height: 68)
					Text("What can I help you with?").foregroundStyle(.secondary)
				}.frame(maxWidth: .infinity).padding(.top, 60)
			}
			ForEach(Array(lines.enumerated()), id: \.offset) { index, entry in
				if entry.at > 0 && (index == 0 || entry.at - lines[index - 1].at > 30 * 60 * 1000) {
					let date = Date(timeIntervalSince1970: Double(entry.at) / 1000)
					Text(date.formatted(date: Calendar.current.isDateInToday(date) ? .omitted : .abbreviated, time: .shortened))
						.font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity)
				}
				switch entry {
				case .message(let item):
					if item.role == "user" {
						HStack {
							Spacer(minLength: 34)
							Text(verbatim: item.text).textSelection(.enabled).lineSpacing(4).padding(.horizontal, 15).padding(.vertical, 11)
								.background(Color.primary.opacity(0.065), in: RoundedRectangle(cornerRadius: 18))
						}
					} else {
						Text(verbatim: item.text).textSelection(.enabled).lineSpacing(6)
							.frame(maxWidth: .infinity, alignment: .leading)
					}
				case .activity(let event):
					HStack(spacing: 9) {
						Image(systemName: event.icon).foregroundStyle(event.tint)
						Text(event.label).lineLimit(2)
						ChangeCount(event: event)
					}.font(.subheadline).foregroundStyle(.secondary)
				}
			}
			if cloud.workspace == nil, !chat.running {
				if chat.messages.last(where: { $0.role == "user" })?.text == taskSummaryPrompt {
					ForEach(cloud.tasks.filter { $0.project != nil && ($0.running || $0.pending > 0) }) { item in
						Button {
							cloud.visit(item.project, session: item.threadID, reviewPending: item.pending > 0)
						} label: { TaskRow(item: item) }
						.buttonStyle(.plain).disabled(cloud.waiting || !cloud.connected)
						.accessibilityIdentifier("summary." + item.title)
					}
				}
			}
		}
		.id(chat.sessionId)
	}
}

struct BranchPicker: View {
	@Environment(CloudClient.self) private var cloud
	let chat: CloudChat
	let close: () -> Void

	var body: some View {
		List {
			Section {
				ForEach(chat.messages.filter { $0.role == "user" && $0.id != nil }, id: \.id) { message in
					Button {
						guard let id = message.id, cloud.chat?.sessionId == chat.sessionId else { return }
						cloud.fork(id)
						close()
					} label: {
						Text(verbatim: message.text).foregroundStyle(.primary).lineLimit(4).padding(.vertical, 6)
					}.accessibilityIdentifier("branch.message")
				}
			} footer: {
				Text("Choose a message to start a separate conversation on your computer. The original stays intact.")
			}
		}
		.disabled(!cloud.connected || cloud.waiting || cloud.chat?.sessionId != chat.sessionId || cloud.chat?.running != false)
		.navigationTitle("Branch").navigationBarTitleDisplayMode(.inline)
	}
}
