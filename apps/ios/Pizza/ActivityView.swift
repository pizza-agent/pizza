import SwiftUI

struct ActivityView: View {
	@Environment(CloudClient.self) private var cloud

	var body: some View {
		let events = cloud.activity.filter { !["tool", "started"].contains($0.kind) }
		ScrollView {
			VStack(alignment: .leading, spacing: 0) {
				Text("Activity").font(.largeTitle.bold()).padding(.bottom, 14)
				if events.isEmpty {
					ContentUnavailableView("No activity yet", systemImage: "clock",
						description: Text("Task results and file changes on this computer will appear here."))
				}
				ForEach(Array(events.enumerated()), id: \.element.id) { index, event in
					if index == 0 || !Calendar.current.isDate(events[index - 1].date, inSameDayAs: event.date) {
						Text(event.date.formatted(date: .abbreviated, time: .omitted))
							.font(.subheadline.bold()).foregroundStyle(.secondary).padding(.vertical, 10)
					}
					let project = cloud.workspaces.first { $0.id == event.workspaceId }
					Button { cloud.visit(project, session: event.sessionId) } label: {
						HStack(alignment: .top, spacing: 14) {
							Image(systemName: event.icon)
								.foregroundStyle(event.tint).font(.title3).frame(width: 26)
							VStack(alignment: .leading, spacing: 5) {
								HStack {
									Text(event.label).font(.body.weight(.medium)).lineLimit(2)
									ChangeCount(event: event)
									Spacer(minLength: 2)
									Text(event.date, style: .time).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
								}
								let title = event.title.flatMap { $0.isEmpty ? nil : $0 }
								Text([project?.name ?? String(localized: "Main Assistant"), title].compactMap { $0 }.joined(separator: " · "))
									.font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
							}
						}.padding(.vertical, 12).contentShape(Rectangle())
					}.buttonStyle(.plain).disabled(!cloud.connected || cloud.waiting)
					Divider().padding(.leading, 40)
				}
			}.padding(.horizontal, 22).padding(.bottom, 30).frame(maxWidth: .infinity, alignment: .leading)
		}
		.refreshable { await cloud.refresh() }
	}
}

extension CloudActivity {
	var tint: Color {
		switch kind {
		case "approved", "finished": .success
		case "failed", "toolFailed": .red
		case "denied", "stopped": .brand
		default: .secondary
		}
	}
}

struct ChangeCount: View {
	let event: CloudActivity
	var body: some View {
		if let added = event.added, let removed = event.removed {
			HStack(spacing: 5) {
				Text(verbatim: "+\(added)").foregroundStyle(Color.success)
				Text(verbatim: "−\(removed)").foregroundStyle(.red)
			}.font(.caption.monospacedDigit()).fixedSize()
		}
	}
}
