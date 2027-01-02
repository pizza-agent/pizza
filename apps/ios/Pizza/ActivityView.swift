import SwiftUI

private struct ActivityEntry: Identifiable {
	let event: CloudActivity
	let workspace: String
	var files: [CloudActivity]
	var id: String { event.id }

	static func entries(_ events: [CloudActivity], workspaces: [CloudWorkspace], query: String) -> [Self] {
		let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
		var result: [Self] = []
		for event in events where event.kind != "started" && event.kind != "tool" {
			let name = workspaces.first { $0.id == event.workspaceId }?.name ?? String(localized: "Main Assistant")
			guard term.isEmpty || [name, event.title ?? "", event.label].contains(where: { $0.localizedCaseInsensitiveContains(term) }) else { continue }
			// Keep separate workspaces and turns distinct even when file names coincide.
			if event.kind == "file", let last = result.last?.event, last.kind == "file",
				event.workspaceId == last.workspaceId, event.sessionId == last.sessionId,
				event.at == last.at {
				result[result.count - 1].files.append(event)
			} else {
				result.append(Self(event: event, workspace: name, files: event.kind == "file" ? [event] : []))
			}
		}
		return result
	}
}

struct ActivityView: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	@State private var query = ""

	var body: some View {
		let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
		let entries = ActivityEntry.entries(cloud.activity, workspaces: cloud.workspaces, query: term)
		let days = Dictionary(grouping: entries) { Calendar.current.startOfDay(for: $0.event.date) }
		VStack(spacing: 0) {
			BrowserSearch(prompt: "Search activity", query: $query).padding(.horizontal, 18).padding(.bottom, 16)
			ScrollView {
				LazyVStack(alignment: .leading, spacing: 22) {
					if entries.isEmpty {
						if term.isEmpty {
							ContentUnavailableView("No activity yet", systemImage: "clock",
								description: Text("Task results and file changes on this computer will appear here."))
						} else {
							ContentUnavailableView.search(text: term)
						}
					}
					ForEach(days.keys.sorted(by: >), id: \.self) { date in
						let group = days[date] ?? []
						VStack(alignment: .leading, spacing: 0) {
							Text(dayLabel(date)).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
								.padding(.bottom, 16).accessibilityAddTraits(.isHeader)
							ForEach(group) { entry in
								let event = entry.event
								Button {
									let project = cloud.workspaces.first { $0.id == event.workspaceId }
									guard project?.id == event.workspaceId else { return }
									dismiss()
									cloud.visit(project, session: event.sessionId)
								} label: {
									ActivityRow(entry: entry, last: entry.id == group.last?.id)
								}
								.buttonStyle(.plain).disabled(!cloud.connected || cloud.waiting)
							}
						}
					}
				}.padding(.horizontal, 21).padding(.bottom, 22)
			}
			.scrollDismissesKeyboard(.interactively)
			.refreshable { await cloud.refresh() }
		}.background(Color.desk)
		.navigationTitle("Activity").navigationBarTitleDisplayMode(.inline)
		.toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
	}

	private func dayLabel(_ date: Date) -> String {
		if Calendar.current.isDateInToday(date) { return String(localized: "Today") }
		if Calendar.current.isDateInYesterday(date) { return String(localized: "Yesterday") }
		return date.formatted(date: .abbreviated, time: .omitted)
	}
}

private struct ActivityRow: View {
	let entry: ActivityEntry
	let last: Bool

	var body: some View {
		let event = entry.event
		HStack(alignment: .top, spacing: 14) {
			Image(systemName: event.icon).font(.body.weight(.medium))
				.foregroundStyle(event.tint)
				.frame(width: 22, height: 22).accessibilityHidden(true)
			VStack(alignment: .leading, spacing: 6) {
				HStack(alignment: .firstTextBaseline, spacing: 10) {
					Text(verbatim: event.title.flatMap { $0.isEmpty ? nil : $0 } ?? entry.workspace)
						.font(.body.weight(.semibold)).lineLimit(2)
					Spacer(minLength: 0)
					Text(event.date, style: .time).font(.footnote.monospacedDigit()).foregroundStyle(.secondary)
				}
				HStack(spacing: 6) {
					if let title = event.title, !title.isEmpty && title != entry.workspace {
						Text(verbatim: entry.workspace).lineLimit(1).truncationMode(.middle)
						Text(verbatim: "·")
					}
					if entry.files.isEmpty { Text(verbatim: event.label) }
					else { Text("File changes") }
				}.font(.subheadline).foregroundStyle(.secondary)
				if !entry.files.isEmpty {
					VStack(spacing: 10) {
						ForEach(entry.files) { file in
							HStack {
								Text(verbatim: file.label).font(.footnote.monospaced()).lineLimit(1).truncationMode(.middle)
								Spacer()
								ChangeCount(event: file)
							}
						}
					}.padding(12).background(Color.paper, in: RoundedRectangle(cornerRadius: 12)).padding(.top, 4)
				}
			}
		}
		.padding(.bottom, 26)
		.background(alignment: .leading) {
			if !last {
				Rectangle().fill(.secondary.opacity(0.23))
					.frame(width: 1).padding(.leading, 10.5).padding(.top, 27).padding(.bottom, 5)
			}
		}
		.contentShape(Rectangle())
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
