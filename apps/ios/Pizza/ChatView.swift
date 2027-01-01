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
					Text("Send a task to Pizza on this computer.").foregroundStyle(.secondary)
				}.frame(maxWidth: .infinity).padding(.top, 60)
			}
			ForEach(Array(lines.enumerated()), id: \.offset) { _, entry in
				switch entry {
				case .message(let item):
					if item.role == "user" {
						HStack {
							Spacer(minLength: 34)
							Text(verbatim: item.text).textSelection(.enabled).lineSpacing(4).padding(14)
								.background(headerColor, in: RoundedRectangle(cornerRadius: 18))
						}
					} else {
						HStack(alignment: .top, spacing: 7) {
							PizzaPet().frame(width: 33, height: 33)
							Text(verbatim: item.text).textSelection(.enabled).lineSpacing(5).padding(.top, 4)
						}
					}
				case .activity(let event):
					HStack(spacing: 9) {
						Image(systemName: event.icon).foregroundStyle(event.tint)
						Text(event.label).lineLimit(2)
						ChangeCount(event: event)
					}.font(.subheadline).foregroundStyle(.secondary).padding(.leading, 40)
				}
			}
			if chat.running && cloud.approvals.isEmpty {
				HStack {
					ProgressView().controlSize(.small)
					Text("In progress").font(.subheadline).foregroundStyle(.secondary)
				}.padding(.leading, 40)
			}
			if cloud.workspace == nil, !chat.running {
				if chat.messages.last(where: { $0.role == "user" })?.text == taskSummaryPrompt {
					ForEach(cloud.tasks.filter { $0.project != nil && ($0.running || $0.pending > 0) }) { item in
						Button {
							cloud.visit(item.project, session: item.threadID, reviewPending: item.pending > 0,
								list: item.threadID == nil && item.pending == 0)
						} label: { TaskRow(item: item) }
						.buttonStyle(.plain).disabled(cloud.waiting || !cloud.connected)
						.accessibilityIdentifier("summary." + item.title)
					}
				}
				Button {
					if let key = cloud.draftKey, cloud.draft(for: key).isEmpty {
						cloud.editDraft(taskSummaryPrompt, for: key)
					}
					composing = true
				} label: {
					Label("Summarize tasks", systemImage: "list.bullet").font(.subheadline.weight(.medium))
				}
				.disabled(cloud.draftKey.map { !cloud.draft(for: $0).isEmpty } ?? true)
			}
		}
		.id(chat.sessionId)
	}
}

struct BranchPicker: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	let chat: CloudChat
	var body: some View {
		NavigationStack {
			List {
				Section {
					ForEach(chat.messages.filter { $0.role == "user" && $0.id != nil }, id: \.id) { message in
						Button {
							guard let id = message.id, cloud.chat?.sessionId == chat.sessionId else { return }
							cloud.fork(id)
							dismiss()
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
			.toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
		}
	}
}
